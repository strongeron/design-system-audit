// Promise tests: each test checks one thing the README promises a person, on a small sample app in a temp folder, with
// the real audit. Unit tests stay in the source; these ship as test/ beside release-fixes.test.mjs.
// Run: node --test test/*.test.mjs in the package, or node --test promises.test.mjs in shared/scripts   (Node 22+, bash, python3 and git on PATH; a few seconds per audit)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
const fact = (report, name) => JSON.parse(readFileSync(join(report, 'facts', `${name}.json`), 'utf8'))

function audited(files) {
  const root = mkdtempSync(join(tmpdir(), 'dsa-promise-'))
  for (const [file, lines] of Object.entries(files)) write(root, file, lines)
  git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'chore: sample app')
  const r = run(root, '.')
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /check: PASS/, r.out)
  return newestReport(root)
}

// one app with React routes, a Vue part and a Svelte part, audited once for the tests that read it
let app
const sample = () => (app ??= audited({
  'package.json': ['{ "name": "sample-app", "private": true, "dependencies": { "react": "18.3.1", "react-router-dom": "6.26.0", "vue": "3.4.0", "svelte": "5.0.0" } }'],
  'src/tokens.css': [':root {', '  --color-primary: #2563eb;', '}'],
  'src/components/Button.tsx': ['export function Button({ label }: { label: string }) {', "  return <button style={{ color: '#3b82f6' }}>{label}</button>", '}'],
  'src/components/Badge.vue': ['<script setup lang="ts">', 'defineProps<{ title: string }>()', '</script>', '<template><div style="color: #e11d48">{{ title }}</div></template>'],
  'src/components/Tag.svelte': ['<script lang="ts">', 'let { name } = $props()', '</script>', '<span style="color: #16a34a">{name}</span>'],
  'src/App.tsx': ["import { Routes, Route } from 'react-router-dom'", "import { Button } from './components/Button'",
    'export default function App() { return <Routes><Route path="/home/recent" element={<Button label="go" />} /><Route path="/" element={<Button label="x" />} /></Routes> }'],
}))

test('a route under /home is a route, and check passes (a real machine path still fails: a unit test in the source)', () => {
  const pages = fact(sample(), 'pages')
  assert.ok(pages.records.some((r) => r.path === '/home/recent'), JSON.stringify(pages.records))
})

test('.vue and .svelte components are counted', () => {
  const files = fact(sample(), 'components').records.map((r) => r.file)
  assert.ok(files.includes('src/components/Badge.vue'), files.join(', '))
  assert.ok(files.includes('src/components/Tag.svelte'), files.join(', '))
})

test('every Copy task text on index.html is in tasks.md, byte for byte', () => {
  const report = sample()
  const page = readFileSync(join(report, 'index.html'), 'utf8'), md = readFileSync(join(report, 'tasks.md'), 'utf8')
  const unesc = (s) => s.replace(/<[^>]+>/g, '').replace(/&#(x?)([0-9a-f]+);/gi, (_, x, n) => String.fromCodePoint(parseInt(n, x ? 16 : 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  // a group block (every part of a split task at once) joins several task texts, so only the single tasks are compared
  const blocks = [...page.matchAll(/<pre class="prompt" id="(c-[^"]+)"[^>]*>([\s\S]*?)<\/pre>/g)].filter((m) => !/^c-task-(semantic-all|scale-all)/.test(m[1])).map((m) => unesc(m[2]))
  assert.ok(blocks.length > 0, 'the page has Copy tasks')
  for (const b of blocks) assert.ok(md.includes(b), `not in tasks.md: ${b.split('\n')[0]}`)
})

test('no UI folder is left out without a word: each one is scanned or named in not_looked_at', () => {
  // a monorepo whose root src/ holds server code only: the UI lives in apps/web and packages/ui (O1939)
  const report = audited({
    'src/server.ts': ["export const port = 3000"],
    'package.json': ['{ "name": "mono", "private": true, "workspaces": ["apps/*", "packages/*"], "dependencies": { "react": "18.3.1" } }'],
    'apps/web/src/App.tsx': ["import { Card } from '../../../packages/ui/Card'", 'export default function App() { return <Card title="x" /> }'],
    'apps/web/src/Home.tsx': ['export function Home() { return <main style={{ color: "#111111" }}>home</main> }'],
    'packages/ui/Card.tsx': ['export function Card({ title }: { title: string }) {', "  return <div style={{ borderColor: '#e11d48' }}>{title}</div>", '}'],
    'packages/ui/Button.tsx': ['export function Button() { return <button>go</button> }'],
  })
  const roots = fact(report, 'detection').records[0].profile.scanRoots ?? []
  const said = JSON.parse(readFileSync(join(report, 'summary.json'), 'utf8')).not_looked_at.join('\n')
  for (const top of ['apps', 'packages']) {
    const scanned = roots.some((r) => r === '.' || r === top || r.startsWith(`${top}/`))
    assert.ok(scanned || said.includes(top), `${top}: not in scanRoots ${JSON.stringify(roots)} and not named in not_looked_at`)
  }
})
