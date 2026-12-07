// Regression tests for release fixes: guard catches a swapped keep, and an old Node.js stops with a message. Each audit test builds a small sample app in a
// temp folder and runs the real audit on it.
// Run: node --test test/*.test.mjs in the package, or node --test release-fixes.test.mjs in shared/scripts   (Node 22+, bash, python3 and git on PATH; about 40 s, one static audit per step)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// the engine beside this file (shared/scripts in the source) or under engine/ (the package's test/ folder)
const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE = existsSync(join(HERE, 'audit.mjs')) ? HERE : join(HERE, '..', 'engine', 'sb-inventory', 'scripts')
const AUDIT = join(ENGINE, 'audit.mjs')

const run = (cwd, ...args) => {
  const r = spawnSync(process.execPath, [AUDIT, ...args], { cwd, encoding: 'utf8', timeout: 300_000 })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}
const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' })
const write = (root, file, lines) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), `${lines.join('\n')}\n`) }
const newestReport = (root) => join(root, '.ui-audit', readdirSync(join(root, '.ui-audit')).filter((d) => /^\d{4}-/.test(d)).sort().at(-1), 'report')
// the handle tasks.md shows for the finding of one colour
const handleOf = (report, colour) => new RegExp(`${colour}.*handle \`([^\`]+)\``).exec(readFileSync(join(report, 'tasks.md'), 'utf8'))?.[1]

function sampleApp() {
  const root = mkdtempSync(join(tmpdir(), 'dsa-guard-'))
  write(root, 'package.json', ['{ "name": "sample-app", "private": true, "dependencies": { "react": "18.3.1" } }'])
  write(root, 'src/styles/tokens.css', [':root {', '  --color-primary: #2563eb;', '}'])
  write(root, 'src/components/Button.tsx', ['export function Button({ label }: { label: string }) {', "  return <button style={{ color: '#3b82f6' }}>{label}</button>", '}'])
  write(root, 'src/components/Card.tsx', ['export function Card({ title }: { title: string }) {', "  return <div style={{ borderColor: '#e11d48' }}>{title}</div>", '}'])
  write(root, 'src/App.tsx', ["import { Button } from './components/Button'", "import { Card } from './components/Card'", 'export default function App() { return <Card title="x"><Button label="go" /></Card> }'])
  git(root, 'init', '-q')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'chore: sample app')
  return root
}

function keep(root, colour, reason) {
  assert.equal(run(root, '.').code, 0, 'the audit runs')
  const report = newestReport(root), handle = handleOf(report, colour)
  assert.ok(handle, `tasks.md lists ${colour} with a handle`)
  const r = run(root, 'keep', 'add', report, handle, '--reason', reason, '--by', 'test')
  assert.equal(r.code, 0, r.out)
}

test('guard fails on a keep swapped for a keep on a new finding', () => {
  const root = sampleApp()
  keep(root, '#3b82f6', 'brand blue stays')
  let r = run(root, 'guard', '.', '--baseline', 'write')
  assert.equal(r.code, 0, r.out)
  r = run(root, 'guard', '.')
  assert.equal(r.code, 0, `no change passes: ${r.out}`)

  // fix the kept colour (its keep goes stale), add a new hard-coded colour, and keep that one
  write(root, 'src/components/Button.tsx', ['export function Button({ label }: { label: string }) {', "  return <button style={{ color: 'var(--color-primary)' }}>{label}</button>", '}'])
  write(root, 'src/components/Card.tsx', ['export function Card({ title }: { title: string }) {', "  return <div style={{ borderColor: '#e11d48', outlineColor: '#123456' }}>{title}</div>", '}'])
  keep(root, '#123456', 'focus ring colour')

  r = run(root, 'guard', '.')
  assert.equal(r.code, 1, `a swapped keep fails: ${r.out}`)
  assert.match(r.out, /guard: new keep: values \S+ #123456 in src\/components\/Card\.tsx/)

  // (O1988) the fixed colour lowered a count: a reviewed keep passes only once the lower baseline is committed
  r = run(root, 'guard', '.', '--allow-new-keeps')
  assert.equal(r.code, 1, `a fall fails until tightened: ${r.out}`)
  assert.match(r.out, /fell below the baseline: run `\S+ guard <project> --baseline tighten`/)
  assert.doesNotMatch(r.out, /\d+ new keep/, 'the reviewed keep is not what fails')
  r = run(root, 'guard', '.', '--baseline', 'tighten', '--allow-new-keeps')
  assert.equal(r.code, 0, `tighten with the reviewed keep writes the baseline: ${r.out}`)
  r = run(root, 'guard', '.')
  assert.equal(r.code, 0, `the tightened baseline holds the keep and the lower count: ${r.out}`)
})

test('guard asks for a new baseline when the baseline has no kept_keys', () => {
  const root = sampleApp()
  assert.equal(run(root, 'guard', '.', '--baseline', 'write').code, 0)
  const file = join(root, '.design-audit-baseline.json'), b = JSON.parse(readFileSync(file, 'utf8'))
  delete b.kept_keys
  writeFileSync(file, JSON.stringify(b))
  const r = run(root, 'guard', '.')
  assert.equal(r.code, 2, r.out)
  assert.match(r.out, /holds no kept findings by identity/)
})

test('an entry point stops on a Node.js older than the floor', () => {
  const floor = pathToFileURL(join(ENGINE, 'node-floor.mjs')).href
  const old = `Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '20.11.0' } }); await import(${JSON.stringify(floor)}); console.log('ran')`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', old], { encoding: 'utf8' })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /needs Node\.js 22 or newer, and this is Node\.js 20\.11\.0/)
  assert.doesNotMatch(r.stdout, /ran/)
  const now = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(floor)}); console.log('ran')`], { encoding: 'utf8' })
  assert.equal(now.status, 0, now.stderr)
})

test('guard does not report a new finding nobody kept as a new keep', () => {
  const root = sampleApp()
  keep(root, '#3b82f6', 'brand blue, reviewed')
  assert.equal(run(root, 'guard', '.', '--baseline', 'write').code, 0)
  write(root, 'src/components/Card.tsx', ['export function Card({ title }: { title: string }) {', "  return <div style={{ borderColor: '#e11d48', outlineColor: '#123456' }}>{title}</div>", '}'])
  const r = run(root, 'guard', '.')
  assert.equal(r.code, 1, `a new finding raises its task's count: ${r.out}`)
  assert.doesNotMatch(r.out, /guard: new keep:/)
})

test('doctor runs on a project with no git', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsa-nogit-'))
  write(root, 'package.json', ['{ "name": "no-git", "private": true, "dependencies": { "react": "18.3.1" } }'])
  write(root, 'src/Widget.vue', ['<template><div>widget</div></template>'])
  const d = run(root, 'doctor', '.', '--json')
  assert.equal(d.code, 0, d.out)
  assert.ok(!JSON.parse(d.out).rows.some((r) => /does not read \.(vue|svelte)/.test(r.why)), 'with no git, the files are not listed')
})

