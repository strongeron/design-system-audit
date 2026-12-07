#!/usr/bin/env node
// flows-to-app-graph.mjs — turn .storybook/flows.json into the AppGraph that <AppFlowGraph> draws.
//
//   node flows-to-app-graph.mjs <project> [--index <file|url>] [--out <file>] [--json]
//
// flows.json says where a link is WRITTEN (a file and a line) and where it GOES. A graph needs the
// screen it starts FROM. This script finds that screen: it maps each route to its page file, then walks
// the import graph up from the file that holds the link to the pages that render it.
//
// Nothing is modeled. Every edge keeps its file:line in `via`, and an edge with no provable source goes
// to `unresolvedEdges` with a reason. It is never given a guessed source.
//
// The output carries `commit`, `dirty` and `limits`: flows.json's
// limits, plus "not measured" when flows.json measured no routes or no route has a page file.
//
// Limits: routes resolve for Inertia page names, for the Rails and AdonisJS listers' page files, and for file-based
// routers. Any other router gives nodes
// with no page, and their edges land in `unresolvedEdges`. Then adapt templates/extract-app-graph.mjs.
// Imports are matched by file, so a barrel can overstate how many pages render a component.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readSafe, writeSafe } from './safe-write.mjs'

const USAGE = `sb-flows flows-to-app-graph — the AppGraph that AppFlowGraph draws, from flows.json

  node flows-to-app-graph.mjs <project> [--index <file|url>] [--out <file>] [--json]

  --index  Storybook index.json, to link nodes to stories (default: <project>/.storybook/index.json)
  --out    output file (default: <project>/.storybook/app-graph.json)
  --json   print the graph to stdout instead of a summary

Reads .storybook/flows.json. Run sb-flows' extract-flows.sh first.`

const ROUTE_DEF_RE = /[Rr]outer\.(get|post|put|patch|delete)\s*\(\s*["'`][^"'`]+["'`]\s*,\s*(?:async\s+)?(?:\(|function\b|\w+\s*=>)/
const INERTIA_PAGE_RE = /\binertia\(\s*["'`]([^"'`]+)["'`]/g
const RETURN_WORD_RE = /^(back|cancel|close|return|go back|done)\b/i
// A component that this share of all screens renders is chrome: draw it once per lane, not once per screen.
const CHROME_SHARE = 0.2
const CHROME_MIN_PAGES = 5
const AREA_SHARE = 0.15
// A page that displays the app's components for reference imports nearly all of them, but a person
// cannot navigate from it the way the components do in the app.
const SHOWCASE_RE = /^\/(gallery|design-system|styleguide|storybook|kitchen-sink)(\/|$)/

// SBW_REPORTS: the stage reports' folder (default .storybook); the audit points it at its run folder
const reports = (root) => (process.env.SBW_REPORTS ? resolve(process.env.SBW_REPORTS) : join(root, '.storybook'))

/** `/skillsets/${id}?x=1#y` and `/skillsets/:id/` → `/skillsets/:id`. */
export function normalizePath(p) {
  if (typeof p !== 'string' || !p.startsWith('/')) return null
  const bare = p.replace(/\$\{[^}]*\}/g, ':param').split(/[?#]/)[0].replace(/\/+$/, '')
  return bare || '/'
}

const isParam = (seg) => seg.startsWith(':') || seg.startsWith('[')

/** The route a target points at. A literal segment wins over a param, so /a/new is not /a/:id. */
export function matchRoute(target, routePaths) {
  if (routePaths.includes(target)) return target
  const segs = target.split('/')
  const fits = routePaths.filter((r) => {
    const rs = r.split('/')
    return rs.length === segs.length && rs.every((s, i) => s === segs[i] || isParam(s) || isParam(segs[i]))
  })
  const literals = (r) => r.split('/').filter((s) => !isParam(s)).length
  return fits.sort((a, b) => literals(b) - literals(a))[0] ?? null
}

/** `to` is an ancestor of `from`: the link goes up. */
const isAncestor = (to, from) => to !== from && (to === '/' ? false : from.startsWith(`${to}/`))

export function labelOf(path) {
  if (path === '/') return 'Home'
  const words = path.split('/').filter((s) => s && !isParam(s))
  const text = words.slice(-2).join(' · ').replace(/[-_]/g, ' ')
  return text.charAt(0).toUpperCase() + text.slice(1) || path
}

/** Page name → file. `platform/pages/x` and `x` under a pages folder are both Inertia conventions. */
function resolvePageFile(root, name) {
  for (const base of ['src', 'app/frontend', 'app', '.']) {
    for (const prefix of ['', 'pages/', 'Pages/']) {
      for (const ext of ['.tsx', '.jsx', '.ts', '.js', '/index.tsx', '/index.jsx']) {
        const rel = join(base, prefix, name + ext)
        if (existsSync(join(root, rel))) return rel
      }
    }
  }
  return null
}

// The scanned repo is untrusted (SECURITY.md): a linked folder (src/loop -> .., src -> /) is not walked and a linked
// file (src/a.ts -> /dev/zero) is not listed. Dirent types do not follow links.
// A source file over this cap is not read.
const MAX_SOURCE = 4 << 20
const isDir = (p) => { try { return lstatSync(p).isDirectory() } catch { return false } }

export function sourceFiles(root) {
  const out = []
  const walk = (dir) => {
    for (const d of readdirSync(join(root, dir), { withFileTypes: true })) {
      const name = d.name
      if (name.startsWith('.') || ['node_modules', 'dist', 'build', 'storybook-static'].includes(name)) continue
      const rel = join(dir, name)
      if (d.isDirectory()) walk(rel)
      else if (d.isFile() && /\.(tsx?|jsx?|astro)$/.test(name) && !name.endsWith(".d.ts")) out.push(rel)
    }
  }
  for (const d of ['src', 'app', 'pages', 'components', 'packages', 'apps']) if (isDir(join(root, d))) walk(d)
  return out
}

function readAliases(root) {
  const aliases = { '@/': 'src/', '~/': 'src/' }
  try {
    const raw = readSafe(join(root, 'tsconfig.json'), { inside: root }).replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1')
    const { paths = {}, baseUrl = '.' } = JSON.parse(raw).compilerOptions ?? {}
    for (const [k, [v]] of Object.entries(paths)) {
      if (k.endsWith('/*') && v?.endsWith('/*')) aliases[k.slice(0, -1)] = join(baseUrl, v.slice(0, -1)) + '/'
    }
  } catch { /* no readable tsconfig: the defaults above stand */ }
  return aliases
}

/** file → the files that import it. */
export function importersOf(root, files) {
  const known = new Set(files)
  const aliases = readAliases(root)
  const resolveImport = (from, spec) => {
    let base = null
    if (spec.startsWith('.')) base = join(dirname(from), spec)
    else for (const [a, to] of Object.entries(aliases)) if (spec.startsWith(a)) base = join(to, spec.slice(a.length))
    if (base === null) return null
    const stem = base.replace(/\.(js|jsx|ts|tsx)$/, '')
    return ['', '.tsx', '.ts', '.jsx', '.js', '.astro', '/index.tsx', '/index.ts', '/index.jsx', '/index.js']
      .map((e) => (e ? stem + e : base)).find((c) => known.has(c)) ?? null
  }
  const importers = new Map()
  for (const f of files) {
    if (/\.(story|stories)\.|[._](test|spec)\./.test(f)) continue
    const text = readSafe(join(root, f), { inside: root, max: MAX_SOURCE })
    if (text === null) continue
    for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'`]([^"'`]+)["'`]/g)) {
      const target = resolveImport(f, m[1])
      if (target) (importers.get(target) ?? importers.set(target, new Set()).get(target)).add(f)
    }
  }
  return importers
}

/** The page files that render `file`: walk up the importers and stop at each page. */
export function pagesRendering(file, importers, pageFiles) {
  const seen = new Set([file])
  const pages = new Set()
  const queue = [file]
  while (queue.length) {
    const f = queue.shift()
    if (pageFiles.has(f)) { pages.add(f); continue }
    for (const up of importers.get(f) ?? []) if (!seen.has(up)) { seen.add(up); queue.push(up) }
  }
  return pages
}

/**
 * The file behind `<Route path="/x" element={<Cart />} />`: the element's name, through the import that
 * brings it in. Without this no React Router route had a page, so every edge went unresolved and the
 * map drew none. A route whose element cannot be followed keeps null, and its edges say so.
 */
export function reactRouterPage(root, route, lines) {
  // this route's own lines: the next <Route> belongs to the next path
  const around = lines.slice(route.line - 1, route.line + 3).join(' ').split(/(?=<Route\b)/).find((part) => part.startsWith('<Route')) ?? ''
  const name = around.match(/(?:element\s*=\s*\{\s*<|Component\s*=\s*\{)\s*([A-Z]\w*)/)?.[1]
  if (!name) return null
  return importedFile(root, route.file, lines.join('\n'), name)
}

/** The file that component `name` comes from in `file` (its source text): a named, default or lazy import. */
function importedFile(root, file, source, name) {
  const spec = source.match(new RegExp(`import\\s+(?:\\w+\\s*,\\s*)?\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*["'\`]([^"'\`]+)`))?.[1]
    ?? source.match(new RegExp(`import\\s+${name}\\b[^;\\n]*from\\s*["'\`]([^"'\`]+)`))?.[1]
    ?? source.match(new RegExp(`\\b${name}\\s*=\\s*(?:\\w+\\.)?lazy\\(.*?import\\(\\s*["'\`]([^"'\`]+)`))?.[1]
  if (!spec) return null
  const aliases = readAliases(root)
  const alias = Object.keys(aliases).find((a) => spec.startsWith(a))
  const base = alias ? join(aliases[alias], spec.slice(alias.length)) : spec.startsWith('.') ? join(dirname(file), spec) : null
  if (!base) return null
  for (const ext of ['', '.tsx', '.jsx', '.ts', '.js', '/index.tsx', '/index.jsx']) {
    const rel = base + ext
    if (existsSync(join(root, rel)) && statSync(join(root, rel)).isFile()) return rel
  }
  return null
}

/**
 * The page behind a nanostores route (createRouter({ name: '/path' })): a file that imports the route map holds an
 * object entry keyed by the route name, which names the route (`routes.name`, `routes["name"]` or its path) and its
 * component (`component: X`, `Component: X`, `element: <X`). The page is X's file through its import. The route
 * map file holds only paths, so without this no nanostores route had a page. No such entry, or two that disagree: null.
 */
export function nanostoresPage(root, route, importers, read) {
  if (!route?.name || !route.file) return null
  const n = route.name.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')
  const key = new RegExp(`(?<![\\w$.])["'\`]?${n}["'\`]?\\s*:\\s*\\{`, 'g')
  const path = route.path ? `|["'\`]${route.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'\`]` : ''
  const names = new RegExp(`\\.${n}(?![\\w$-])|\\[\\s*["'\`]${n}["'\`]\\s*\\]${path}`)
  const found = new Set()
  for (const f of importers.get(route.file) ?? []) {
    const source = read(f).join('\n')
    // at most 50 matches per file, each brace scan bounded to 64 KB: an unclosed brace in repo
    // text cannot make the scan quadratic
    let seen = 0
    for (const m of source.matchAll(key)) {
      if (++seen > 50) break
      let depth = 1, i = m.index + m[0].length
      const stop = Math.min(source.length, i + 65536)
      while (i < stop && depth) { if (source[i] === '{') depth++; else if (source[i] === '}') depth--; i++ }
      if (depth) continue
      const block = source.slice(m.index + m[0].length, i - 1)
      const comp = block.match(/(?<![\w$])(?:component|Component|element)\s*:\s*<?\s*([A-Z]\w*)/)?.[1]
      if (!comp || !names.test(block)) continue
      const page = importedFile(root, f, source, comp)
      if (page) found.add(page)
    }
  }
  return found.size === 1 ? [...found][0] : null
}

/** Screens = GET route definitions with a page or a file. A POST or a redirect-only route is not a screen. */
export function screensFrom(root, flows, importers = null) {
  const screens = new Map()
  const actions = new Set()
  const r = flows.routes ?? {}
  const sourceOf = new Map()
  const read = (file) => {
    if (!sourceOf.has(file)) sourceOf.set(file, (readSafe(join(root, file), { inside: root, max: MAX_SOURCE }) ?? '').split('\n'))
    return sourceOf.get(file)
  }
  for (const route of r.inertia ?? []) {
    const def = route.snippet?.match(ROUTE_DEF_RE)
    const path = normalizePath(route.path)
    if (!def || !path) continue
    const lines = read(route.file)
    let end = route.line
    while (end < lines.length && !ROUTE_DEF_RE.test(lines[end])) end++
    // The last inertia() is the handler's normal return. The earlier ones are guards (`return inertia("404")`).
    const page = [...lines.slice(route.line - 1, end).join('\n').matchAll(INERTIA_PAGE_RE)].at(-1)?.[1]
    if (def[1] !== 'get' || !page) { if (!screens.has(path)) actions.add(path); continue }
    actions.delete(path)
    screens.set(path, resolvePageFile(root, page))
  }
  // the backend lister's page routes (extract-flows.sh pass 0) name their page file; a route without one is a screen
  // with no page. A GET route whose page was not read (flows.json unresolvedRoutes) is not a screen.
  for (const route of [...(r.rails ?? []), ...(r.adonis ?? [])]) {
    const path = normalizePath(route.path)
    if (path) screens.set(path, route.pageFile ?? null)
  }
  for (const key of ['astro', 'sveltekit', 'nuxt', 'remix', 'nextjsPages', 'nextjsApp', 'tanstack']) {
    for (const route of r[key] ?? []) {
      const path = normalizePath(route.path)
      if (path) screens.set(path, route.file ?? null)
    }
  }
  // an endpoint (rss.xml.ts, app/api/x/route.ts) answers a request; it is not a screen
  for (const e of flows.endpoints ?? []) { const path = normalizePath(e.path); if (path) actions.add(path) }
  for (const route of r.reactRouter ?? []) {
    const path = normalizePath(route.path)
    if (path) screens.set(path, reactRouterPage(root, route, read(route.file)))
  }
  if (!screens.size) for (const route of r.nanostores ?? []) {
    const path = normalizePath(route.path)
    if (path) screens.set(path, importers ? nanostoresPage(root, route, importers, read) : null)
  }
  return { screens, actions }
}

/** Lanes: a first path segment that holds a large share of the screens is an area. Else flows.json's guess. */
export function lanesFor(paths, accessOf) {
  const count = {}
  for (const p of paths) { const s = p.split('/')[1]; if (s && !isParam(s)) count[s] = (count[s] ?? 0) + 1 }
  const areas = new Set(Object.entries(count).filter(([, n]) => n >= Math.max(3, paths.length * AREA_SHARE)).map(([s]) => s))
  return (p) => (areas.has(p.split('/')[1]) ? p.split('/')[1] : (accessOf(p) ?? 'unknown'))
}

/**
 * Pure graph build, so the rules can be tested on data. `rendering(file)` → the page files for a file.
 * `notMeasured`: flows.json measured no routes (a router with no rule), so every edge is unresolved for that reason.
 */
export function buildGraph({ screens, actions, edges, navFiles = new Set(), accessOf = () => null, rendering, pageFileOf = screens, notMeasured = null }) {
  const paths = [...screens.keys()].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
  const laneOf = lanesFor(paths, accessOf)
  const screensOfPage = new Map()
  for (const [p, f] of pageFileOf) if (f) (screensOfPage.get(f) ?? screensOfPage.set(f, []).get(f)).push(p)
  const pageCount = screensOfPage.size
  const chromeAt = Math.max(CHROME_MIN_PAGES, pageCount * CHROME_SHARE)

  const laneOrder = {}
  const nodes = paths.map((id) => {
    const role = laneOf(id)
    laneOrder[role] = (laneOrder[role] ?? -1) + 1
    return { id, label: labelOf(id), role, page: pageFileOf.get(id) ?? undefined, storyId: null, coverage: 'none', order: laneOrder[role] }
  })
  const entryOf = {}
  for (const n of nodes) entryOf[n.role] ??= n.id
  for (const n of nodes) if (entryOf[n.role] === n.id) n.entry = true

  const out = new Map()
  const unresolvedEdges = []
  const unresolved = (e, reason) => unresolvedEdges.push({ file: e.file, line: e.line, to: e.to ?? null, reason })
  const add = (from, to, kind, e) => {
    if (from === to) return false
    const key = `${from}>${to}>${kind}`
    const via = `${e.file}:${e.line}`
    if (out.has(key)) { out.get(key).via.push(via); return true }
    const label = e.label ?? e.action?.name ?? ({ link: 'links', router: 'opens', form: 'submits', nav: 'nav' })[kind]
    const edge = { from, to, kind, label, via: [via] }
    if (isAncestor(to, from)) { edge.back = true; edge.backVia = 'hierarchy' }
    else if (RETURN_WORD_RE.test(label)) { edge.back = true; edge.backVia = 'intent' }
    out.set(key, edge)
    return true
  }

  for (const e of edges) {
    if (notMeasured) { unresolved(e, notMeasured); continue }
    const target = normalizePath(e.to)
    if (!target) { unresolved(e, 'the destination is not a path'); continue }
    const to = matchRoute(target, paths)
    if (!to) {
      unresolved(e, actions.has(target) || matchRoute(target, [...actions]) ? 'the destination is an action route, not a screen' : 'no route matches the destination')
      continue
    }
    const pages = rendering(e.file)
    const onShowcase = (p) => SHOWCASE_RE.test(p) && !(screensOfPage.get(e.file) ?? []).includes(p)
    const from = [...pages].flatMap((f) => screensOfPage.get(f) ?? []).filter((p) => !onShowcase(p))
    if (!from.length) {
      unresolved(e, pages.size ? 'only a showcase page renders this file' : 'no routed page renders this file')
      continue
    }
    const kind = { visit: 'router', openPage: 'router', routerOpen: 'router', navigate: 'router', form: 'form' }[e.kind] ?? 'link'
    let drawn = false
    if (pages.size >= chromeAt) {
      // Chrome: one edge per lane, from the shallowest screen that really renders it.
      const byDepth = [...from].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
      // no screen but the target in a lane: nothing there links to it, so that lane gets no edge
      for (const lane of new Set(from.map(laneOf))) {
        const source = byDepth.find((p) => laneOf(p) === lane && p !== to)
        if (source) drawn = add(source, to, 'nav', e) || drawn
      }
    } else {
      for (const f of from) drawn = add(f, to, navFiles.has(e.file) ? 'nav' : kind, e) || drawn
    }
    // a call site is drawn or unresolved, never dropped (every edgeCount site is in one of the two)
    if (!drawn) unresolved(e, 'every screen that renders this file is the destination (a link to the screen it is on)')
  }
  const lanes = [...new Set(['public', ...nodes.map((n) => n.role)])].filter((l) => nodes.some((n) => n.role === l))
  return { nodes, edges: [...out.values()], lanes, unresolvedEdges }
}

/** Link nodes to stories: a story that imports a node's page file renders that page. */
export function linkStories(root, nodes, entries) {
  const stories = Object.values(entries).filter((e) => e.type === 'story')
  const aliases = readAliases(root)
  const byPage = new Map()
  for (const s of stories) {
    const file = s.importPath?.replace(/^\.\//, '')
    // index.json is the repo's file: an importPath that leaves the project (../../dev/zero) or is a link is not read
    const text = file ? readSafe(join(root, file), { inside: root, max: MAX_SOURCE }) : null
    if (text === null) continue
    for (const m of text.matchAll(/\bfrom\s*["'`]([^"'`]+)["'`]/g)) {
      let base = m[1].startsWith('.') ? join(dirname(file), m[1]) : null
      for (const [a, to] of Object.entries(aliases)) if (m[1].startsWith(a)) base = join(to, m[1].slice(a.length))
      if (!base) continue
      for (const n of nodes) {
        if (n.page && n.page.replace(/\.\w+$/, '') === base.replace(/\.\w+$/, '')) {
          const list = byPage.get(n.id) ?? byPage.set(n.id, []).get(n.id)
          list.push(s)
        }
      }
    }
  }
  for (const n of nodes) {
    const list = byPage.get(n.id)
    if (!list) continue
    const best = list.find((s) => s.exportName === 'Default') ?? list[0]
    n.storyId = best.id
    n.coverage = list.some((s) => /^flows?\//i.test(s.title)) ? 'flow' : 'story'
  }
}

/** Which code the graph measured, in project-inventory.json's form: no git, or no commit yet → null. */
// file_scope.py `git` reads it with the repo's own fsmonitor, hooks and filter drivers off (the repo is untrusted).
export function gitState(root) {
  const r = spawnSync('python3', ['-I', join(dirname(fileURLToPath(import.meta.url)), 'file_scope.py'), 'git', root], { encoding: 'utf8' })
  try { return JSON.parse(r.stdout) } catch { return { commit: null, dirty: null, limits: ['commit and dirty are not measured: file_scope.py did not run.'] } }
}

const MAX_INDEX = 64 << 20

async function readIndex(root, index) {
  const src = index ?? join(reports(root), 'index.json')
  try {
    // the default index.json is the repo's file: a link (to /dev/zero) or a file outside the reports folder is not read
    const raw = /^https?:/.test(src) ? await (await fetch(src)).text() : readSafe(src, { max: MAX_INDEX, inside: index ? undefined : reports(root) })
    return JSON.parse(raw).entries ?? null
  } catch { return null }
}

async function main() {
  const argv = process.argv.slice(2)
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) { console.log(USAGE); process.exit(argv.length ? 0 : 2) }
  const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
  const root = resolve(argv[0])
  const flowsPath = join(reports(root), 'flows.json')
  if (!existsSync(flowsPath)) {
    console.error(`No ${relative(process.cwd(), flowsPath)}. Run sb-flows' extract-flows.sh first.`)
    process.exit(1)
  }
  const flows = JSON.parse(readFileSync(flowsPath, 'utf8'))
  const files = sourceFiles(root)
  const importers = importersOf(root, files)
  const { screens, actions } = screensFrom(root, flows, importers)
  const pageFiles = new Set([...screens.values()].filter(Boolean))
  const access = new Map((flows.perScreenRecommendations ?? []).map((p) => [normalizePath(p.path), p.access]))
  // flows.json's own limits carry over; `routes: null` is its "routes not measured" (a router with no rule)
  const limits = [...(flows.limits ?? [])]
  if (!('limits' in flows)) limits.push('flows.json has no limits: it was written before the fact contract, so what it did not measure is unknown. Run extract-flows.sh again.')
  const notMeasured = flows.routes === null ? 'routes are not measured (see limits), so no edge has a destination screen' : null
  if (notMeasured) limits.push('screens and edges not measured: flows.json measured no routes, so nodes, edges and lanes are null and every call site is in unresolvedEdges.')
  const graph = buildGraph({
    screens, actions, edges: flows.edges ?? [],
    navFiles: new Set((flows.navSources ?? []).map((n) => n.file)),
    accessOf: (p) => access.get(p) ?? null,
    rendering: (f) => pagesRendering(f, importers, pageFiles),
    notMeasured,
  })
  const noSource = graph.nodes.length && graph.nodes.every((n) => !n.page)
  if (noSource) {
    limits.push(`edges not measured: no route has a page file (dominantRouter ${flows.dominantRouter}), so edges is null: no edge has a source screen; every call site is in unresolvedEdges. Adapt templates/extract-app-graph.mjs.`)
  }
  const entries = await readIndex(root, opt('--index'))
  if (entries) linkStories(root, graph.nodes, entries)
  // Q3, fact contract: what was not measured is null, never an empty list that reads as "measured, none"
  if (notMeasured) Object.assign(graph, { nodes: null, edges: null, lanes: null })
  else if (noSource) graph.edges = null
  // a call site flows.json could not resolve (a route helper with no readable path) stays unresolved here
  graph.unresolvedEdges.unshift(...(flows.unresolvedEdges ?? []).map(({ file, line, to = null, reason }) => ({ file, line, to, reason })))
  const { limits: gitLimits, ...git } = gitState(root)
  const result = { generatedFrom: '.storybook/flows.json', flowsGeneratedAt: flows.generatedAt, ...git, limits: [...limits, ...gitLimits], ...graph }
  if (argv.includes('--json')) { console.log(JSON.stringify(result, null, 2)); return }
  const outPath = opt('--out') ?? join(reports(root), 'app-graph.json')
  writeSafe(outPath, `${JSON.stringify(result, null, 2)}\n`, opt('--out') ? {} : { within: root })

  const nodes = graph.nodes ?? []
  const noPage = nodes.filter((n) => !n.page).length
  const covered = nodes.filter((n) => n.storyId).length
  console.log(`✓ ${relative(process.cwd(), outPath) || outPath}`)
  console.log(graph.nodes ? `  ${nodes.length} screens in ${graph.lanes.length} lanes (${graph.lanes.join(', ')}), ${noPage} with no page file` : '  screens not measured')
  console.log(graph.edges ? `  ${graph.edges.length} edges from ${(flows.edges ?? []).length} call sites, each with a source screen and a file:line` : '  edges not measured')
  console.log(entries ? `  ${covered} screens linked to a story` : '  no index.json read, so no screen is linked to a story')
  const reasons = {}
  for (const u of graph.unresolvedEdges) reasons[u.reason] = (reasons[u.reason] ?? 0) + 1
  if (graph.unresolvedEdges.length) console.log(`  ${graph.unresolvedEdges.length} call sites NOT drawn:`)
  for (const [reason, n] of Object.entries(reasons)) console.log(`    ${n} × ${reason}`)
  for (const l of limits) console.log(`  limit: ${l}`)
}

/** Symlink-proof entry guard. */
const isEntry = (url) => {
  const a = process.argv[1]
  if (!a) return false
  try { return realpathSync(a) === realpathSync(fileURLToPath(url)) } catch { return resolve(a) === resolve(fileURLToPath(url)) }
}
if (isEntry(import.meta.url)) await main()
