import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { STEPS, stepsFrom } from './gate.mjs'

const GATE = join(import.meta.dirname, 'gate.mjs')

/**
 * Runs the gate script with `args`. A program with the name pnpm takes the place of each step. It
 * writes the name of the step to a log. The step
 * `fails` fails.
 */
function runGate(args, fails = '') {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'))
  const log = join(dir, 'log')
  writeFileSync(log, '')
  writeFileSync(join(dir, 'pnpm'), `#!/bin/sh\necho "$1" >>"${log}"\n[ "$1" != "${fails}" ]\n`, {
    mode: 0o755,
  })
  const { status, stdout } = spawnSync(process.execPath, [GATE, ...args], {
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
    encoding: 'utf8',
  })
  return { status, stdout, ran: readFileSync(log, 'utf8').trim().split('\n') }
}
const COMMANDS = STEPS.map(([, command]) => command.replace('pnpm ', ''))

test('the gate runs each check of CI, format first and the site build last', () => {
  assert.deepEqual(
    STEPS.map(([name]) => name),
    ['format', 'build', 'lint', 'typecheck', 'unit', 'guide', 'site'],
  )
})

test('the site step builds what pages.yml builds, so a PR proves the docs site', () => {
  const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).scripts
  const pages = readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8')
  assert.match(pages, /build: pnpm build:pages/)
  const site = scripts['site:gate']
  for (const command of ['pnpm guide:build', 'pnpm site:build', 'pnpm site:check']) {
    assert.ok(scripts['build:pages'].split(' && ').includes(command), `build:pages runs ${command}`)
    assert.ok(site?.includes(command), `site:gate runs ${command}`)
  }
})

test('each step is a script of the root package.json', () => {
  const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).scripts
  for (const [, command] of STEPS) assert.ok(scripts[command.replace('pnpm ', '')], command)
})

test('CI runs the gate and no other check', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const runs = [...ci.matchAll(/^\s+(?:- )?run: (.+)$/gm)].map(match => match[1])
  assert.equal(runs.filter(run => run.startsWith('pnpm ')).at(-1), 'pnpm gate')
  assert.deepEqual(
    runs.filter(run => /^pnpm (?!install|gate)/.test(run)),
    [],
    'CI runs a pnpm check that the gate does not run',
  )
})

test('stepsFrom starts at a step, and refuses a step that does not exist', () => {
  assert.deepEqual(
    stepsFrom('guide').map(([name]) => name),
    ['guide', 'site'],
  )
  assert.throws(() => stepsFrom('nope'), /no step nope/)
})

test('the gate passes when each step passes', () => {
  const { status, stdout, ran } = runGate([])
  assert.equal(status, 0)
  assert.deepEqual(ran, COMMANDS)
  assert.match(stdout, /gate: all steps pass/)
})

test('the gate fails at the first step that fails, and runs no step after it', () => {
  const { status, stdout, ran } = runGate([], 'lint')
  assert.equal(status, 1)
  assert.deepEqual(ran, COMMANDS.slice(0, COMMANDS.indexOf('lint') + 1))
  assert.match(stdout, /^FAIL {2}lint /m)
  assert.doesNotMatch(stdout, /all steps pass/)
})

test('the gate starts at the step of --from', () => {
  assert.deepEqual(runGate(['--from', 'guide']).ran, COMMANDS.slice(-2))
})
