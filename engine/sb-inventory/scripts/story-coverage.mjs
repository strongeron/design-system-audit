#!/usr/bin/env node
// story-coverage.mjs — the ONE source of story coverage: writes .storybook/coverage.json.
//
// Every surface that says "has a story", "needs a story" or "N of M covered" reads this file: the
// inventory's storyCoverage, ProjectInventory, ComponentUsage, UsageExplorer, the usage chips and the
// Design Panel's Index. Agents answer coverage questions from it and from nothing else. Before this,
// A Rails + Inertia client app had two answers on one commit: its own guard said 212 of 212, the inventory said 211 of 216.
//
// The rule (adopted from that app's guard.mjs `coverage()`, which this replaces):
//   covered      a production story file imports the file directly. A production story is not titled
//                `Archive/…`, is not tagged `deprecated`, and is not an explore story. A file with explore
//                stories still covers when its meta has no explore tag and it exports more stories than
//                it tags explore.
//   exploration  only exploration code imports the file (explore story files, then a fixed point over
//                the app files that only exploration imports).
//   unused       a component that no app file imports (only stories do).
//   allowlisted  listed in .storybook/guardrails/coverage-allow.json with a reason.
//   missing      everything else.
// Each file also gets an `area` (the part of the app it serves): a page's from its route — read from
// component-pages.json `pageFiles` (build-component-pages.py: Rails routes, workbench.json `areas`), else
// its first folder under pages/ — and a component's or layout's from the areas of the pages it renders on:
// one area, `shared` for several, `none` for no page. `byArea` counts them; run after build-component-pages.
// The rows are the .tsx, .jsx and .astro files of scope app or mounted (file_scope.py) under each app root. The kind
// is the first folder under the root (components, pages, layouts), or the root's own name when it is one of them
// (a root-layout app: next16's `components/`); any other file that exports something is `other` (src/App.tsx, a
// Next route folder's ExportPage.tsx), which --strict, byArea and the inventory's component counts leave out.
// A story file is a file of scope story anywhere in the project (profile.storyFiles: grafana's *.story.tsx,
// adonis's storybook/, next16's .storybook/stories when main.* names it), or an .mdx under a root or a story root.
//
// Usage:
//   story-coverage.mjs [ROOT]                 write ROOT/.storybook/coverage.json (ROOT defaults to .)
//   story-coverage.mjs --check [ROOT]         write nothing; exit 1 when the file differs from the code
//   story-coverage.mjs --strict [ROOT]        write, then exit 1 on a missing file or a stale allowlist entry
//   --app <dir>       an app root (repeatable: the inventory passes every scan path; default: app/frontend, else src)
//   --stories <dir>   a folder whose .mdx files are stories too (repeatable; default: stories, .storybook/stories)
// Exit: 0 ok · 1 stale (--check) or a failure (--strict) · 2 usage / no app root.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readSafe, within, writeSafe } from './safe-write.mjs'

export const RULE = 'A file is covered when a production story file imports it directly. Archived, deprecated and explore stories do not count. Exploration-tier files (only exploration imports them) and unused components (no app importer) are listed, not required.'
export const GENERATED_BY = 'storybook-workbench story-coverage.mjs'
export const ALLOW = '.storybook/guardrails/coverage-allow.json'
export const STATUSES = ['covered', 'missing', 'allowlisted', 'exploration', 'unused']
const SKIP = new Set(['node_modules', 'dist', 'build', 'storybook-static', '.git', 'coverage', '.next', '.turbo'])

// The scanned repo is untrusted (SECURITY.md). A folder of the project: not a link, and its real path is under root
// (a committed `src -> ..` or `app/frontend -> /` is not an app root or a story root).
const dirIn = (root, dir) => { try { return lstatSync(join(root, dir)).isDirectory() && within(join(root, dir), root) } catch { return false } }
// a repo JSON file (tsconfig, the allowlist): a link (to /dev/zero), a device or a file outside root is not read
const readJson = (root, f) => readSafe(join(root, f), { inside: root })

function walk(root, dir, out = []) {
  const abs = join(root, dir)
  if (!existsSync(abs)) return out
  // the entry's own type, not its target's: a symlink (a dangling one, a linked folder) is not walked
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    const name = e.name
    if (SKIP.has(name)) continue
    const rel = join(dir, name)
    if (e.isDirectory()) walk(root, rel, out)
    else if (e.isFile() && /\.([jt]sx?|mdx|astro)$/.test(name)) out.push(rel)
  }
  return out
}

// Each file's scope from the one rule (file_scope.py, vendored beside this script); null when python cannot say,
// and the name rules stand in. limit: the same three lines as parse.mjs scopesOf, which sb-audit does not vendor.
function scopes(root, paths) {
  const run = spawnSync('python3', ['-I', join(dirname(fileURLToPath(import.meta.url)), 'file_scope.py'), 'scope', root], { input: paths.join('\n'), encoding: 'utf8', maxBuffer: 1 << 28 })
  return run.status === 0 ? new Map(run.stdout.split('\n').filter(Boolean).map((l) => l.split('\t').slice(0, 2))) : null
}

// tsconfig `paths` (`"@/*": ["./app/frontend/*"]`), from tsconfig.json and the files it references.
// JSON with comments is common here, so comments and trailing commas are stripped before parsing.
function aliases(root, apps) {
  const out = []
  const read = (f, seen = new Set()) => {
    // a `references` path that leaves the project (../x, /etc) is not read
    if (seen.has(f) || f.startsWith('..') || isAbsolute(f)) return
    seen.add(f)
    let j
    // a string is kept whole: `"include": ["**/*.ts"]` read as the start of a comment cost next16 its `@/*` path
    try {
      j = JSON.parse(readJson(root, f)
        .replace(/("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/.*$/gm, '$1').replace(/,\s*([}\]])/g, '$1'))
    } catch { return }
    if (!j) return
    const base = j.compilerOptions?.baseUrl ?? '.'
    for (const [k, v] of Object.entries(j.compilerOptions?.paths ?? {})) {
      if (k.endsWith('/*') && v?.[0]?.endsWith('/*')) out.push([k.slice(0, -1), normalize(join(dirname(f), base, v[0].slice(0, -1)))])
    }
    for (const r of j.references ?? []) if (r?.path) read(normalize(join(dirname(f), r.path.endsWith('.json') ? r.path : join(r.path, 'tsconfig.json'))), seen)
  }
  // the root's, then each app root's own (adonis: inertia/tsconfig.json holds `~/*`)
  for (const f of ['tsconfig.json', ...apps.map((a) => join(a, 'tsconfig.json'))]) read(f)
  // the convention every Workbench fixture and that app follow, when no tsconfig says otherwise
  if (!out.some(([k]) => k === '@/')) out.push(['@/', apps[0]])
  return out
}

// The component names a file exports (capitalised), so a surface that knows a part by name — `TableCell`,
// declared in ui/table.tsx — finds the file's row. One addition to that app's schema: `files[path].exports`.
const exportsOf = (src) => [...new Set([
  ...[...src.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:function|const|class)\s+([A-Z]\w*)/g)].map((m) => m[1]),
  ...[...src.matchAll(/export\s*\{([^}]*)\}/g)].flatMap((m) => m[1].split(',').map((x) => x.trim().split(/\s+as\s+/).pop()).filter((n) => /^[A-Z]/.test(n ?? ''))),
])].sort()
const IMPORT = /(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g
const exploreTags = (src) => [...src.matchAll(/tags:\s*\[[^\]]*["']explore["'][^\]]*\]/g)].length
const archived = (src) => /title:\s*["']Archive\//.test(src) || /tags:\s*\[[^\]]*["']deprecated["']/.test(src)
// A mixed file (explore stories beside production ones) still covers: its meta carries no explore tag
// and it exports more stories than it tags explore.
const hasProductionStory = (src) => {
  const metaEnd = src.search(/export default/)
  const metaExplore = exploreTags(metaEnd < 0 ? '' : src.slice(0, metaEnd)) > 0
  const exported = [...src.matchAll(/^export const \w+/gm)].length
  return !metaExplore && exported > exploreTags(src)
}

/** Compute the coverage document for a project. Pure over the files on disk; writes nothing. */
export function storyCoverage(root = '.', { app = null, stories = null } = {}) {
  // `.` is a scan path, not an app root (the inventory passes its scan paths): detect instead
  let apps = [app ?? []].flat().map((d) => normalize(d).replace(/\/$/, '')).filter((d) => d !== '.')
  if (!apps.length) apps = ['app/frontend', 'src'].filter((d) => dirIn(root, d)).slice(0, 1)
  if (!apps.length) throw Object.assign(new Error('no app root: pass --app <dir> (tried app/frontend, src)'), { code: 2 })
  const storyRoots = (stories ?? ['stories', '.storybook/stories']).map((d) => normalize(d).replace(/\/$/, '')).filter((d) => dirIn(root, d))
  // story side: a file of scope story anywhere in the project, and the .mdx files under a root or a story root. A
  // helper beside the stories (stories/simulation/routes.tsx, _fixtures.tsx: scope scaffold) is not a story and
  // imports nothing on a story's behalf: on that app 3 such helpers made student-dashboard.tsx "covered" while no
  // story or app file used it. limit: a main.* glob that leaves the project root (../grafana-alerting) is not walked.
  const everyFile = walk(root, '.')
  const appAll = [...new Set(apps.flatMap((d) => (dirIn(root, d) ? walk(root, d) : [])))]
  const scope = scopes(root, everyFile)
  const isStory = (f) => (scope ? scope.get(f) === 'story' : /\.(stories|story)\.[jt]sx?$/.test(f))
    || (/\.mdx$/.test(f) && [...apps, ...storyRoots].some((d) => f.startsWith(d + '/')))
  const storyFiles = everyFile.filter(isStory)
  const storySet = new Set(storyFiles)
  const appFiles = appAll.filter((f) => !storySet.has(f))
  const sources = new Map([...storyFiles, ...appFiles].map((f) => [f, readFileSync(join(root, f), 'utf8')]))
  const alias = aliases(root, apps)
  const KINDS = ['components', 'pages', 'layouts']
  const kindOf = (f) => {
    const top = apps.find((d) => f.startsWith(d + '/'))
    const first = f.slice(top.length + 1).split('/')[0]
    return f.slice(top.length + 1).includes('/') && KINDS.includes(first) ? first : KINDS.includes(top.split('/').pop()) ? top.split('/').pop() : 'other'
  }

  const resolve = (from, spec) => {
    let base = null
    const a = alias.find(([k]) => spec.startsWith(k))
    if (a) base = join(a[1], spec.slice(a[0].length))
    else if (spec.startsWith('.')) base = normalize(join(dirname(from), spec))
    else return null
    for (const ext of ['', '.tsx', '.ts', '.jsx', '.js', '/index.tsx', '/index.ts']) if (sources.has(base + ext)) return base + ext
    return null
  }
  const importers = new Map()
  for (const [file, src] of sources) {
    for (const m of src.matchAll(IMPORT)) {
      const dep = resolve(file, m[1] ?? m[2])
      if (dep) importers.set(dep, new Set([...(importers.get(dep) ?? []), file]))
    }
  }

  // exploration tier: explore story files, then every app file only exploration imports (a fixed point)
  // limit: a file with any explore tag is exploration tier as a whole; a per-story tier needs a CSF parser.
  const exploration = new Set(storyFiles.filter((f) => exploreTags(sources.get(f)) > 0))
  for (let grew = true; grew;) {
    grew = false
    for (const f of appFiles) {
      if (exploration.has(f)) continue
      const by = importers.get(f)
      if (by?.size && [...by].every((i) => exploration.has(i))) { exploration.add(f); grew = true }
    }
  }
  const productionStory = (f) => storySet.has(f) && !archived(sources.get(f)) && (!exploration.has(f) || hasProductionStory(sources.get(f)))
  const usedByApp = (f) => kindOf(f) !== 'components' || [...(importers.get(f) ?? [])].some((i) => !storySet.has(i) && !exploration.has(i))

  let allow = {}
  try { allow = JSON.parse(readJson(root, ALLOW)) ?? {} } catch { /* no allowlist */ }
  const isRow = (f) => /\.(tsx|jsx|astro)$/.test(f) && (scope ? ['app', 'mounted'].includes(scope.get(f)) : !/[._](test|spec)\./.test(f))
    && (kindOf(f) !== 'other' || /^\s*export\s/m.test(sources.get(f)))
  const files = {}
  const summary = {}
  const failures = []
  for (const f of appFiles.filter(isRow).sort()) {
    const kind = kindOf(f)
    const by = [...(importers.get(f) ?? [])].filter((i) => storySet.has(i))
    const stories = by.filter(productionStory).sort()
    const status = exploration.has(f) ? 'exploration'
      : stories.length ? 'covered'
        : !usedByApp(f) ? 'unused'
          : allow[f] ? 'allowlisted'
            : 'missing'
    files[f] = { kind, status, stories, otherStories: by.filter((i) => !productionStory(i)).sort(), exports: exportsOf(sources.get(f)), ...(allow[f] ? { reason: allow[f] } : {}) }
    const s = (summary[kind] ??= { files: 0, covered: 0, missing: 0, allowlisted: 0, exploration: 0, unused: 0 })
    s.files++
    s[status]++
    if (status === 'covered' && allow[f]) failures.push(`${f} now has a production story; remove it from ${ALLOW}.`)
    if (status === 'missing' && kind !== 'other') failures.push(`${f} has no production story (archived and explore stories do not count). Add one (see the sb-stories skill), or allowlist it in ${ALLOW} with a reason.`)
  }
  for (const f of Object.keys(allow)) if (!sources.has(f)) failures.push(`${f} is allowlisted but does not exist.`)

  // areas, from the usage graph when it exists (component-pages.json); without it there is no area at all
  let graph = null
  try { graph = JSON.parse(readFileSync(join(reports(root), 'component-pages.json'), 'utf8')) } catch { /* no graph yet */ }
  const byArea = {}
  if (graph) {
    const pageArea = (f) => graph.pageFiles?.[f]?.area
      ?? (() => { const rest = f.replace(/^(.*?\/)?pages\//, '').split('/'); return rest.length > 1 ? rest[0] : 'root' })()
    for (const [f, e] of Object.entries(files)) {
      if (e.kind === 'other') continue
      if (e.kind === 'pages') e.area = pageArea(f)
      else {
        // (O1980) a fileIndex page is its page file, a key of pageFiles; an older report has the object
        const areas = [...new Set((graph.fileIndex?.[f]?.pages ?? []).map((p) => typeof p === 'string' ? graph.pageFiles?.[p]?.area : p.area).filter(Boolean))]
        e.area = areas.length === 0 ? 'none' : areas.length === 1 ? areas[0] : 'shared'
      }
      const bucket = e.kind === 'pages' ? 'pages' : 'components'
      const a = ((byArea[e.area] ??= {})[bucket] ??= { files: 0, required: 0, covered: 0 })
      a.files++
      if (!['exploration', 'unused', 'allowlisted'].includes(e.status)) a.required++
      if (e.status === 'covered') a.covered++
    }
  }
  // storyFiles: how many story files the project has; 0 means a missing story says nothing about one file
  return { doc: { rule: RULE, generatedBy: GENERATED_BY, storyFiles: storyFiles.length, summary, ...(graph ? { byArea } : {}), files }, failures }
}

/** Covered over required, per kind: the number every surface prints ("components 212/212"). */
export function required(s) { return s.files - s.exploration - s.unused - s.allowlisted }

const sortKeys = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v)
export const serialize = (doc) => JSON.stringify(sortKeys(doc), null, 2) + '\n'

// SBW_REPORTS: the stage reports' folder (default .storybook); the audit points it at its run folder
const reports = (root) => (process.env.SBW_REPORTS ? resolve(process.env.SBW_REPORTS) : join(root, '.storybook'))

function main(argv) {
  let root = '.', check = false, strict = false
  const stories = [], app = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--check') check = true
    else if (a === '--strict') strict = true
    else if (a === '--app') app.push(argv[++i])
    else if (a === '--stories') stories.push(argv[++i])
    else if (a === '-h' || a === '--help') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\nimport')[0].split('\n').slice(1).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'))
      return 0
    } else if (a.startsWith('-')) { console.error(`story-coverage: unknown flag ${a}`); return 2 }
    else root = a
  }
  let result
  try { result = storyCoverage(root, { app, stories: stories.length ? stories : null }) } catch (e) { console.error(`story-coverage: ${e.message}`); return typeof e.code === 'number' ? e.code : 2 }
  const { doc, failures } = result
  const out = join(reports(root), 'coverage.json')
  const text = serialize(doc)
  const line = 'coverage: ' + Object.entries(doc.summary).map(([k, v]) => `${k} ${v.covered}/${required(v)}`).join(', ') + ' have a production story'
  if (check) {
    const now = existsSync(out) ? readFileSync(out, 'utf8') : null
    if (now === null) { console.log(`✗ ${relative('.', out)} does not exist — run story-coverage.mjs`); return 1 }
    let same = false
    try { same = serialize(JSON.parse(now)) === text } catch { /* unparsable is stale */ }
    console.log(same ? `✓ ${relative('.', out)} is current (${line})` : `✗ ${relative('.', out)} differs from the code — run story-coverage.mjs`)
    return same ? 0 : 1
  }
  if (!existsSync(join(root, '.storybook'))) { console.error(`story-coverage: ${join(root, '.storybook')} does not exist`); return 2 }
  writeSafe(out, text, { within: root })
  console.log(`${line} → ${relative('.', out) || out}`)
  if (strict && failures.length) { for (const f of failures) console.log(`  [coverage] ${f}`); return 1 }
  return 0
}

// realpath on both sides: run through a symlink (/var → /private/var, an installed skill) the two paths
// differ, and a plain compare skipped main() and exited 0 having written nothing
const isMain = () => { try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]) } catch { return false } }
if (process.argv[1] && isMain()) process.exitCode = main(process.argv.slice(2))
