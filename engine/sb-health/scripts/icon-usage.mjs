// icon-usage.mjs — what an app does with its icon library: which icons, where, at what size, and
// how one call site can be swapped for another icon.
//
//   node icon-usage.mjs <project> [--package lucide-react] [--json]
//
// One scan, three readers: sb-inventory writes it into project-inventory.json (`icons`), sb-health's
// `icon-consistency` step judges it, and the Design Panel's server imports it for the live Icon card
// and the swap. The judgements (`consistency`, `planSwap`) are pure, so node --test covers them.
//
// lucide-react was the only package in v1; this build reads the other icon packages too, and the swap stays
// lucide-only. The scan reads lines, not an AST: every count here MAY be off by a few. `planSwap` asks a syntax tree when the caller has one, and refuses rather than guess whenever a line is not the simple shape it knows.
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { readSafe, within } from './safe-write.mjs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { importsIn, parseFile, scopesOf } from './parse.mjs'
// the Workbench settings reader: not shipped in the Design System Audit, so the settings are {} there
const { workbenchSettings } = await import('../addons/sb-tokens/workbench-settings.mjs').catch(() => import('./workbench-settings.mjs')).catch(() => ({ workbenchSettings: () => ({}) }))

// Dependency names, in the order the CLI picks its first package (the one the Design Panel and icon-consistency read).
// Each imports named glyph components, from the package or a subpath (`react-icons/fa`, `@heroicons/react/24/outline`);
// @hugeicons/core-free-icons glyphs are passed as values (`<HugeiconsIcon icon={Home01Icon} />`), and @iconify/react
// names its glyph in a string (`<Icon icon="mdi:home" />`, read by iconifySites).
export const ICON_PACKAGES = ['lucide-react', '@phosphor-icons/react', 'phosphor-react', '@hugeicons/core-free-icons', '@hugeicons/react',
  '@radix-ui/react-icons', '@tabler/icons-react', '@iconify/react', 'react-icons', '@heroicons/react']
export const IDENT = /^[A-Z][A-Za-z0-9]*$/
// Type and wrapper exports, which are no glyph: `({ ...props }: LucideProps) =>` matched the value pattern and made
// LucideProps an icon (g7 taxonomy). lucide: IconNode … LucideIcon, Icon, DynamicIcon; phosphor: Icon, IconBase,
// IconContext, IconWeight; tabler: Icon, TablerIcon; react-icons: IconType, IconBase, IconContext; hugeicons:
// HugeiconsIcon; iconify: Icon, InlineIcon (its glyph is the `icon` string). One list for all packages: no package
// exports a glyph by one of these names.
// limit: the names come from each package's .d.ts by hand; a syntax tree that knows type positions is the upgrade.
export const NOT_ICON = /^(IconNode|SVGAttributes|ElementAttributes|LucideIcon|DynamicIcon|Icon|IconBase|IconContext|IconWeight|IconType|TablerIcon|HugeiconsIcon|InlineIcon)$|Props$/
const SOURCE = /\.(tsx|jsx|ts|js)$/
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'storybook-static', '.git'])
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// R2's thresholds, each with its reason (spec, Question 5; kept by decision 9):
export const MIN_FILES = 10 // below this, moving to a wrapper later is an afternoon
export const MAX_SIZES = 3 // inline, button and empty-state
export const MAX_STROKES = 2 // the default and one emphasis

/** Every `import … from '<pkg>'` in a file: its span, its specifiers (each with its 1-based line), and whether it is type-only. */
export function importsOf(text, pkg) {
  const out = []
  // `pkg` is a package name, or a RegExp of import sources (the local icon files); `source` is the one written
  const re = new RegExp(`import\\s+(type\\s+)?((?:(?!\\bfrom\\b)[^;])*?)\\s+from\\s+['"](${pkg instanceof RegExp ? pkg.source : esc(pkg)})['"]`, 'gs')
  for (const m of text.matchAll(re)) {
    const ns = /\*\s+as\s+(\w+)/.exec(m[2])?.[1] ?? null
    const def = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(m[2].trim())?.[1] ?? null
    const inner = /\{([^}]*)\}/s.exec(m[2])?.[1] ?? ''
    // specifiers in written order, so each search starts after the one before: a multi-line import gives each its own line
    let from = m.index + Math.max(m[0].indexOf('{'), 0)
    const specs = inner.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
      const type = s.startsWith('type ')
      const [name, local] = s.replace(/^type\s+/, '').split(/\s+as\s+/)
      const pos = text.indexOf(s, from)
      from = pos + s.length
      return { name, local: local ?? name, type: type || Boolean(m[1]), line: lineAt(text, pos) }
    })
    out.push({ start: m.index, end: m.index + m[0].length, specs, namespace: ns, typeOnly: Boolean(m[1]), source: m[3], default: def, line: lineAt(text, m.index) })
  }
  return out
}

/** The 1-based line of a character offset. */
const lineAt = (text, at) => text.slice(0, at).split('\n').length

/**
 * The icon call sites in one file. `jsx` is `<Check …>`; `value` is the icon handed on as data
 * (`icon={Check}`, `{ icon: Check }`), which renders wherever that data is read.
 */
export function sitesIn(file, text, pkg) {
  const imports = importsOf(text, pkg)
  return { sites: usesIn(file, text, imports, imports.flatMap((i) => i.specs)), imports }
}

/** The JSX and value uses of each imported name (`{ name, local, type }`) in one file, sorted by line. */
function usesIn(file, text, imports, specs) {
  const inImport = (at) => imports.some((i) => at >= i.start && at < i.end)
  const sites = []
  const lines = text.split('\n')
  // `code` is the site's whole line, as written: the swap sends it back as `base`, so a file that
  // changed between the scan and the write refuses instead of rewriting the wrong line
  const at = (i) => { const line = lineAt(text, i); return { line, code: lines[line - 1] } }
  for (const { name, local, type } of specs) {
    if (type || !IDENT.test(local) || NOT_ICON.test(name)) continue
    const l = esc(local)
    for (const m of text.matchAll(new RegExp(`<${l}(?=[\\s/>])([^>]*)>`, 'g'))) {
      const attrs = m[1]
      sites.push({
        file, ...at(m.index), icon: name, local, kind: 'jsx',
        size: /\b(size-[\w.[\]]+|h-[\w.[\]]+)/.exec(attrs)?.[1] ?? null,
        stroke: /strokeWidth=\{?["']?([\d.]+)/.exec(attrs)?.[1] ?? null,
      })
    }
    // also a fallback or a branch: `map[k] || Building`, `isError ? AlertCircle : AlertTriangle` (a `:` after a name
    // is a branch only after a `?`, else it is an object key)
    for (const m of text.matchAll(new RegExp(`(?:=\\{|:\\s*|\\[\\s*|,\\s*|(?:\\|\\||\\?\\?|&&|=)\\s*)${l}(?=\\s*[,;)}\\]\\n])|\\?\\s*${l}(?=\\s*:)`, 'g'))) {
      if (inImport(m.index)) continue
      sites.push({ file, ...at(m.index), icon: name, local, kind: 'value', size: null, stroke: null })
    }
  }
  return sites.sort((a, b) => a.line - b.line)
}

// Every read goes through readSafe: the repo can commit a link to /dev/zero or out of the project at a source name, and
// a plain read of it never ends. The walks skip links for the same reason. Same throw as before.
const readText = (path) => { const t = readSafe(path, { max: 8 * 1024 * 1024 }); if (t === null) throw new Error(`not read: ${path}`); return t }

// Icon uses count in app code only: a story, a test or a Storybook config file is no use of the icon (one rule, file_scope.py
// scope). When python cannot say, every file counts, as before. limit: no limits line says so yet.
const APP = new Set(['app', 'mounted'])
function appOnly(root, files) {
  const scopes = files.length ? scopesOf(root, files) : null
  return scopes ? files.filter((f) => APP.has(scopes.get(f) ?? 'app')) : files
}

function walk(root, dir, out, re = SOURCE) {
  let entries = []
  try { entries = readdirSync(join(root, dir), { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue
    const rel = join(dir, e.name)
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(root, rel, out, re) } else if (re.test(e.name)) out.push(rel)
  }
  return out
}

/**
 * @iconify/react: `<Icon icon="mdi:home" />`. The `icon` string is the glyph, so each site is named for it; an `icon={name}`
 * held in a variable is not read. limit: a literal string only; following the variable needs a syntax tree.
 */
function iconifySites(file, text, imports) {
  const lines = text.split('\n'), sites = []
  for (const sp of imports.flatMap((i) => i.specs)) {
    if (sp.type || !/^(Icon|InlineIcon)$/.test(sp.name)) continue
    for (const m of text.matchAll(new RegExp(`<${esc(sp.local)}(?=[\\s/>])([^>]*)>`, 'g'))) {
      const id = /\bicon=\{?\s*["'`]([\w-]+:[\w-]+)["'`]/.exec(m[1])?.[1]
      const line = lineAt(text, m.index)
      if (id) sites.push({ file, line, code: lines[line - 1], icon: id, local: sp.local, kind: 'jsx', glyph: id, importLine: sp.line, size: /\b(size-[\w.[\]]+|h-[\w.[\]]+)/.exec(m[1])?.[1] ?? null, stroke: null })
    }
  }
  return sites
}

/** The icon packages this project depends on, from its package.json (decision: 2a). */
export function iconPackages(root) {
  try {
    const pkg = JSON.parse(readText(join(root, 'package.json')))
    const deps = { ...pkg.dependencies, ...pkg.devDependencies }
    return ICON_PACKAGES.filter((p) => deps[p]).map((p) => ({ name: p, range: deps[p] }))
  } catch { return [] }
}

/** The installed version, or null when the package is not installed. */
export function installedVersion(root, pkg) {
  try { return JSON.parse(readText(join(root, 'node_modules', pkg, 'package.json'))).version } catch { return null }
}

/**
 * Every exported icon name → its glyph's kebab id, read from lucide's own ESM index:
 * `export { default as CheckCircle2, default as CircleCheck, … } from './icons/circle-check.js'`.
 * Aliases share one glyph, which is how a pick's `lucide-circle-check` class finds `CheckCircle2`.
 */
export function glyphIndex(root, pkg = 'lucide-react') {
  const index = new Map()
  // lucide 1.x ships `.mjs`, and earlier versions `.js`
  const dir = join(root, 'node_modules', pkg, 'dist/esm')
  const entry = [`${pkg}.mjs`, `${pkg}.js`].find((f) => existsSync(join(dir, f)))
  if (!entry) return index
  const text = readSafe(join(dir, entry), { max: 8 * 1024 * 1024 })
  if (text === null) return index
  for (const m of text.matchAll(/export\s*\{([^}]*)\}\s*from\s*'\.\/icons\/([\w-]+)\.m?js'/g)) {
    for (const part of m[1].split(',')) {
      const name = /as\s+(\w+)/.exec(part)?.[1]
      if (name && IDENT.test(name)) index.set(name, m[2])
    }
  }
  return index
}

/** The project's declared icon settings (`.storybook/workbench.json` → `icons`), or {}. */
export function iconSettings(root, configDir = '.storybook') {
  return workbenchSettings(root, configDir).icons ?? {}
}

const tally = (list) => Object.fromEntries([...list.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map())].sort((a, b) => b[1] - a[1]))

const holdsJsx = (dir) => readdirSync(dir, { withFileTypes: true }).some((e) => !e.isSymbolicLink() && (e.isDirectory() ? !SKIP_DIRS.has(e.name) && holdsJsx(join(dir, e.name)) : /\.[jt]sx$/.test(e.name)))

/** `src` and `app/frontend`, or a root-layout app's `app`, `components` and `pages` when they hold JSX (I29). */
export function defaultRoots(root) {
  // a root linked out of the project (src -> ..) is not walked
  const ok = (d) => existsSync(join(root, d)) && within(join(root, d), root)
  const main = ['src', 'app/frontend'].filter(ok)
  return main.length ? main : ['app', 'components', 'pages'].filter((d) => ok(d) && holdsJsx(join(root, d)))
}

/** The whole scan for one project and one package. Reads `src` and `app/frontend`, as sb-health does. */
export function scanIcons(root, { pkg = 'lucide-react', dirs } = {}) {
  const scanDirs = dirs ?? defaultRoots(root)
  const files = appOnly(root, scanDirs.flatMap((d) => walk(root, d, [])))
  const glyphs = glyphIndex(root, pkg)
  const sites = []
  const imported = [] // { file, icon, line } per value import specifier
  const importing = new Set()
  let namespaces = 0
  for (const file of files) {
    let text
    try { text = readText(join(root, file)) } catch { continue }
    if (!text.includes(pkg)) continue
    // the package or a subpath of it: `react-icons/fa`, `@heroicons/react/24/outline`
    const found = sitesIn(file, text, new RegExp(`${esc(pkg)}(?:/[\\w./-]+)?`))
    if (!found.imports.length) continue
    importing.add(file)
    namespaces += found.imports.filter((i) => i.namespace).length
    for (const s of found.sites) sites.push({ ...s, glyph: glyphs.get(s.icon) ?? null })
    for (const sp of found.imports.flatMap((i) => i.specs)) if (!sp.type) imported.push({ file, icon: sp.name, line: sp.line })
    if (pkg === '@iconify/react') for (const { importLine, ...s } of iconifySites(file, text, found.imports)) { sites.push(s); imported.push({ file, icon: s.icon, line: importLine }) }
  }
  const jsx = sites.filter((s) => s.kind === 'jsx')
  return {
    package: pkg, version: installedVersion(root, pkg), installed: glyphs.size,
    files: importing.size, importing: [...importing], namespaces, sites, icons: rowsOf(sites, imported),
    sizes: tally(jsx.map((s) => s.size ?? 'none')),
    strokes: tally(jsx.map((s) => s.stroke ?? 'default')),
  }
}

/** One row per used icon: its use counts, files and evidence (the import line and every use). An icon imported and never used has no row. */
function rowsOf(sites, imported, extra = () => ({})) {
  const icons = {}
  for (const s of sites) {
    const row = (icons[s.icon] ??= { glyph: s.glyph ?? null, jsx: 0, value: 0, files: [], evidence: [], ...extra(s.icon) })
    row[s.kind]++
    if (!row.files.includes(s.file)) row.files.push(s.file)
    row.evidence.push({ file: s.file, line: s.line, text: s.kind === 'jsx' ? 'jsx' : 'passed as value' })
  }
  for (const i of imported) if (icons[i.icon]?.files.includes(i.file)) icons[i.icon].evidence.push({ file: i.file, line: i.line, text: 'import' })
  for (const row of Object.values(icons)) row.evidence.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
  return icons
}

// A local icon component: a .jsx/.tsx file in a folder named Icons/, icons/ or svg/ (an SVGR output folder), or named
// Icon*.tsx or *Icon.tsx, that draws an <svg> and exports a PascalCase component: a function, a class, or a const set to
// an arrow, a function, forwardRef or memo (`export const IconSize = {…}` is no component). The <svg> keeps an IconButton
// or an IconPicker file out; NOT_LOCAL drops such a name even when its file draws one, and LOGO drops a logo, a brand
// mark or a wordmark by its name or path. Comments are blanked first, so a name in a JSDoc @example is no export.
// limit: names and folders by convention, not a render check. Not read: a `createIcon(<path/>)` factory, an
// `<Icon name="…">` wrapper, an icon map object (`Icons.logo`), a namespace import, a CRA `ReactComponent` import and a
// workspace package's icons. Upgrade: a syntax tree that follows each import to its file.
const ICON_DIR = /(^|\/)([Ii]cons|svg)\//
const ICON_FILE = /^(Icon[A-Z0-9]\w*|\w+Icon)\.[jt]sx$/
const NOT_LOCAL = /^Icon(Button|Link|Toggle|Picker|Select|Menu|Wrapper|Provider|Context)(?=[A-Z]|$)/
const LOGO = /logo|brand|wordmark/i
const NOT_SOURCE = /\.stories\.[jt]sx$|[._](test|spec)\.[jt]sx$/
const stem = (f) => f.split('/').pop().replace(/\.[jt]sx?$/, '')
// a declaration of `name` (a regex source) as a component
const COMPONENT = (name) => `(?:function\\s+${name}\\b|class\\s+${name}\\b|(?:const|let)\\s+${name}\\s*(?::[^=]+)?=\\s*(?:(?:React\\.)?(?:forwardRef|memo)\\b|(?:async\\s+)?function\\b|(?:\\([^)]*\\)|[\\w$]+)\\s*(?::[^=]+?)?=>))`
// comments blanked to spaces, so offsets and lines stay; a `//` after a `:` is a URL (`http://www.w3.org/2000/svg`)
// limit: a `/*` or `//` inside a string is read as a comment
const uncomment = (t) => t.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/g, (c) => c.replace(/[^\n]/g, ' '))

/** The local icon components in these files: name → { file, line }, and each icon file's default export by file stem. */
export function localIconDefs(root, files) {
  const defs = new Map(), defaults = new Map(), fileDefaults = [], hidden = new Set(), barrels = []
  const ok = (n) => IDENT.test(n) && !NOT_ICON.test(n) && !NOT_LOCAL.test(n) && !LOGO.test(n)
  const read = (file) => { try { return readText(join(root, file)) } catch { return '' } }
  for (const file of files) {
    if (NOT_SOURCE.test(file) || LOGO.test(file)) continue
    // a barrel in an icon folder names a file's default export: `export { default as Bolt } from './Bolt'`
    if (ICON_DIR.test(file) && /(^|\/)index\.[jt]sx?$/.test(file)) {
      for (const m of uncomment(read(file)).matchAll(/export\s*\{([^}]*)\}\s*from\s*['"](\.[^'"]+)['"]/g)) {
        for (const n of m[1].matchAll(/\bdefault\s+as\s+([A-Z]\w*)/g)) barrels.push([stem(m[2]), n[1]])
      }
    }
    if (!/\.[jt]sx$/.test(file) || !(ICON_DIR.test(file) || ICON_FILE.test(file.split('/').pop()))) continue
    const text = read(file)
    if (!text.includes('<svg')) continue
    const code = uncomment(text)
    const s = stem(file)
    let def = null
    for (const m of code.matchAll(/export\s+(default\s+)?(?:function|const|let|class)\s+([A-Z]\w*)/g)) {
      if (!ok(m[2]) || !new RegExp(`^export\\s+(?:default\\s+)?${COMPONENT(m[2])}`).test(code.slice(m.index))) continue
      const at = { file, line: lineAt(text, m.index) }
      // two files can export one name (a copied icon left unrenamed): the file named after it keeps the name
      if (!defs.has(m[2]) || stem(defs.get(m[2]).file) !== m[2]) defs.set(m[2], at)
      if (m[1]) def = [m[2], at]
    }
    const d = /^export\s+default\s+([A-Z]\w*)\s*;?\s*$/m.exec(code)?.[1]
    const m = !def && d && ok(d) ? new RegExp(`(export\\s+)?${COMPONENT(d)}`).exec(code) : null
    if (m) {
      const at = { file, line: lineAt(text, m.index) }
      // SVGR: `const SvgBolt = (props) => <svg …/>; export default SvgBolt` exports no name, so the icon is named for its file
      const name = m[1] || !ok(s) ? d : s
      if (!m[1]) { hidden.add(name); if (!defs.has(name)) defs.set(name, at) }
      def = [name, at]
    }
    if (def) fileDefaults.push([s, ...def])
  }
  // a default export named for another icon file (IconCardPlus.tsx exporting IconArrowBack, copied and left
  // unrenamed) is still this file's own drawing: a default import of it is the icon the file is named for
  const stems = new Set([...defs.values()].map((v) => stem(v.file)))
  for (const [s, name, at] of fileDefaults) {
    if (name !== s && ok(s) && stems.has(name) && stem(defs.get(name).file) !== s) { if (!defs.has(s)) defs.set(s, at); defaults.set(s, s) } else defaults.set(s, name)
  }
  // the barrel's name is the use name of a default that exports no name (`export { default as Bolt } from './bolt'`)
  // limit: a barrel that renames a named export is not read
  for (const [s, name] of barrels) {
    const old = defaults.get(s)
    if (old && old !== name && hidden.has(old) && !defs.has(name) && ok(name)) { defs.set(name, defs.get(old)); defs.delete(old); defaults.set(s, name) }
  }
  return { defs, defaults }
}

// An svg file imported as a component: `import Bolt from './bolt.svg?react'` (vite-plugin-svgr; `?component` for
// vite-svg-loader), or a plain `.svg` import drawn as JSX when the project uses SVGR or the file is .astro (Astro imports
// an svg as a component). Its record is named for the svg file: the path from the root when the import resolves to a
// file, else the import as written. An svg from a dependency (`heroicons/16/solid/minus.svg`) is that package's icon:
// its row has `source: 'package'` and `package`. LOGO keeps logos out.
// limit: an alias resolves by its path's tail (`@/icons/x.svg` → the first scanned svg ending in /icons/x.svg), not
// through tsconfig paths, so one svg imported through two spellings MAY give two records.
const SVG_IMPORT = /import\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"?]+\.svg)(\?react|\?component)?['"]/g
function svgImportsOf(root, file, text, svgFiles, deps) {
  const out = []
  for (const m of text.matchAll(SVG_IMPORT)) {
    const [, local, spec, query] = m
    if (LOGO.test(spec) || LOGO.test(local)) continue
    const tail = spec.replace(/^[^/]*\//, '')
    const found = spec.startsWith('.') ? join(dirname(file), spec) : svgFiles.find((f) => f === spec || f.endsWith(`/${tail}`))
    const name = found && existsSync(join(root, found)) ? found : spec
    const pkg = name === found ? null : deps.find((d) => spec.startsWith(`${d}/`)) ?? null
    out.push({ start: m.index, end: m.index + m[0].length, plain: !query, defined: name === found ? { file: found, line: 1 } : null, pkg, spec: { name, local, type: false, line: lineAt(text, m.index) } })
  }
  return out
}

/** The project's dependency names, from its package.json. */
function depNames(root) {
  try {
    const pkg = JSON.parse(readText(join(root, 'package.json')))
    return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })
  } catch { return [] }
}

/**
 * The icon components the app defines itself (source local), read like a package's: one row per used icon with its
 * definition line, its import line and every JSX and value use. A file in an icon folder is a definition (or its
 * gallery story), not a use. An svg file imported as a component is a local icon too, with `via: 'svg-import'`.
 */
export function scanLocalIcons(root, { dirs } = {}) {
  const roots = dirs ?? defaultRoots(root)
  const files = appOnly(root, roots.flatMap((d) => walk(root, d, [])))
  const { defs, defaults } = localIconDefs(root, files)
  const defFiles = new Set([...defs.values()].map((d) => d.file))
  // an import from an icon folder, or from an icon file by its name, written relative or through an alias (~/ @/ #/)
  const stems = [...new Set([...defFiles].filter((f) => !ICON_DIR.test(f)).map(stem))].map(esc)
  const source = new RegExp(`(?:\\.{1,2}|[~@#]|src)(?:/[^'"]*)?/(?:(?:[Ii]cons|svg)(?:/[^'"]*)?${stems.length ? `|(?:${stems.join('|')})` : ''})`)
  const svgFiles = roots.flatMap((d) => walk(root, d, [], /\.svg$/))
  const deps = depNames(root), svgr = deps.some((k) => /svgr/.test(k))
  const sites = [], imported = [], importing = new Set(), svgDefs = new Map()
  for (const file of [...files, ...appOnly(root, roots.flatMap((d) => walk(root, d, [], /\.astro$/)))]) {
    if (defFiles.has(file) || ICON_DIR.test(file)) continue
    let text
    try { text = readText(join(root, file)) } catch { continue }
    const imports = defs.size && /[Ii]con|svg/.test(text) ? importsOf(text, source) : []
    const svgs = text.includes('.svg') ? svgImportsOf(root, file, text, svgFiles, deps).filter((s) => !s.plain || svgr || file.endsWith('.astro')) : []
    // a named import is the local icon only when the definition's file is under the import's path: `Globe` from
    // '@/components/icons' (a file re-exporting lucide-react) is not src/components/svg/Globe.tsx (umami)
    const under = (sp, i) => defs.get(sp.name)?.file.includes(i.source.replace(/^(?:\.{1,2}\/)+|^[~@#]\//, ''))
    const specs = imports.flatMap((i) => [
      ...i.specs.filter((sp) => !sp.type && under(sp, i)),
      // a default import names the file's default export, whatever it is called here
      ...(i.default && !i.typeOnly && defaults.has(stem(i.source)) ? [{ name: defaults.get(stem(i.source)), local: i.default, type: false, line: i.line }] : []),
    ])
    const all = [...imports, ...svgs]
    const svgSites = usesIn(file, text, all, svgs.map((s) => s.spec))
    // a plain .svg import is an icon only when it is drawn as JSX; with ?react or ?component its import makes it one
    const kept = svgs.filter((s) => !s.plain || svgSites.some((x) => x.local === s.spec.local && x.kind === 'jsx'))
    if (!specs.length && !kept.length) continue
    importing.add(file)
    for (const s of kept) if (!svgDefs.has(s.spec.name)) svgDefs.set(s.spec.name, s.pkg ? { source: 'package', package: s.pkg, via: 'svg-import' } : { source: 'local', via: 'svg-import', defined: s.defined })
    sites.push(...usesIn(file, text, all, specs), ...svgSites.filter((x) => kept.some((s) => s.spec.local === x.local)))
    for (const sp of [...specs, ...kept.map((s) => s.spec)]) imported.push({ file, icon: sp.name, line: sp.line })
  }
  const icons = rowsOf(sites, imported, (name) => svgDefs.get(name) ?? { source: 'local', defined: defs.get(name) })
  // the definition line is evidence too: it names the icon (an svg file has no line that does)
  for (const row of Object.values(icons)) if (!row.via) row.evidence.unshift({ file: row.defined.file, line: row.defined.line, text: 'definition' })
  return { source: 'local', defined: defs.size, files: importing.size, importing: [...importing], icons, roots }
}

/**
 * R2 `icon-consistency`: drift, with "no wrapper" as context, never as the finding.
 * Returns one sb-health finding, or null when the library is not imported at all.
 */
export function consistency(scan, settings = {}) {
  if (!scan?.files) return null
  const sizeKeys = Object.keys(scan.sizes ?? {}).filter((k) => k !== 'none')
  const strokeKeys = Object.keys(scan.strokes ?? {})
  const off = settings.sizes?.length ? sizeKeys.filter((k) => !settings.sizes.includes(k)) : null
  const sizeDrift = off ? off.length > 0 : sizeKeys.length > MAX_SIZES
  const strokeDrift = strokeKeys.length > MAX_STROKES
  const wrapped = Boolean(settings.wrapper)
  const warn = !wrapped && scan.files >= MIN_FILES && (sizeDrift || strokeDrift)
  const parts = [
    `${scan.package} is imported directly in ${scan.files} files${wrapped ? ` (wrapper: ${settings.wrapper})` : ', with no declared wrapper'}`,
    off ? `${off.length} size classes outside the declared set (${off.join(', ')})` : `${sizeKeys.length} icon size classes (${sizeKeys.join(', ')})`,
    `${strokeKeys.length} stroke widths (${strokeKeys.join(', ')})`,
  ]
  return {
    kind: 'icon-consistency', severity: warn ? 'warning' : 'info', file: 'package.json', line: '',
    message: parts.join('; '),
    fix: warn
      ? `Route icons through one wrapper that fixes the allowed sizes and stroke${process.env.SBW_AUDIT === '1' ? '' : ', then declare it in .storybook/workbench.json → icons.wrapper'}`
      : 'No action needed; this is the icon layer as measured',
  }
}

/** What a one-line rename of `name` on this line would break: a closing tag elsewhere, or a shorthand key. */
function unsafeSwap(ts, sf, name, lineIndex) {
  let out = null
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line
  const visit = (n) => {
    if (out) return
    if (ts.isJsxElement(n) && n.openingElement.tagName.getText(sf) === name && lineOf(n.openingElement.getStart(sf)) === lineIndex && lineOf(n.closingElement.getStart(sf)) !== lineIndex) out = `<${name}> closes on another line; swap it by hand`
    if (ts.isShorthandPropertyAssignment(n) && n.name.text === name && lineOf(n.getStart(sf)) === lineIndex) out = `${name} is a shorthand key here, so a rename changes the key; swap it by hand`
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

/**
 * Plan one swap at one call site (decisions 2 and 4): the picked line and the file's import, nothing
 * else. Pure: text in, `{ text, before, after }` or `{ refuse }` out. It refuses whenever the line is
 * not the simple shape it knows, because a wrong rewrite of someone's component is worse than none.
 */
export function planSwap(text, { line, from, to, base, pkg = 'lucide-react', exports = null, ts = null }) {
  if (!IDENT.test(from ?? '') || !IDENT.test(to ?? '')) return { refuse: 'both icon names must be PascalCase identifiers' }
  if (from === to) return { refuse: `${from} is already the icon here` }
  if (exports && !exports.has(to)) return { refuse: `${to} is not an icon ${pkg} exports` }
  const lines = text.split('\n')
  const at = Number(line) - 1
  if (!Number.isInteger(at) || at < 0 || at >= lines.length) return { refuse: `line ${line} is not in the file` }
  if (base !== undefined && lines[at] !== base) return { refuse: `line ${line} changed since the pick; pick the icon again` }
  // a name that is another icon under an alias draws the wrong glyph and reads as success
  const taken = importsOf(text, pkg).flatMap((i) => i.specs).find((s) => s.local === to && s.name !== to && !s.type)
  if (taken) return { refuse: `${to} is an alias here (${taken.name} as ${to}); swap it by hand` }
  // with a tree, a commented import is no import, and the shapes a line edit breaks refuse
  const liveImports = (t) => {
    const tree = ts && parseFile(ts, t, 'file.tsx')
    if (!tree) return importsOf(t, pkg)
    const real = new Set(importsIn(ts, tree).filter((i) => i.source === pkg).map((i) => i.start))
    return importsOf(t, pkg).filter((i) => real.has(i.start))
  }
  const sf = ts && parseFile(ts, text, 'file.tsx')
  if (sf) { const unsafe = unsafeSwap(ts, sf, from, at); if (unsafe) return { refuse: unsafe } }
  const imports = liveImports(text)
  const spec = imports.flatMap((i) => i.specs.map((s) => ({ ...s, imp: i }))).find((s) => s.local === from && !s.type)
  if (!spec) return { refuse: `${from} is not imported from ${pkg} in this file` }
  if (spec.name !== spec.local) return { refuse: `${from} is an alias (${spec.name} as ${from}); swap it by hand` }
  const word = new RegExp(`\\b${esc(from)}\\b`, 'g')
  const onLine = lines[at].match(word)?.length ?? 0
  if (onLine !== 1) return { refuse: `${from} appears ${onLine} times on line ${line}; swap it by hand` }
  const already = imports.some((i) => i.specs.some((s) => s.local === to && !s.type))
  const outside = (t) => { let n = 0; for (const m of t.matchAll(new RegExp(`\\b${esc(to)}\\b`, 'g'))) if (!liveImports(t).some((i) => m.index >= i.start && m.index < i.end)) n++; return n }
  if (!already && outside(text) > 0) return { refuse: `${to} is already a name in this file and is not the ${pkg} icon` }
  lines[at] = lines[at].replace(word, to)
  let next = lines.join('\n')
  // the import: add `to` unless it is there, drop `from` when nothing else uses it
  const imp = liveImports(next).find((i) => i.specs.some((s) => s.local === from))
  const stillUsed = [...next.matchAll(word)].some((m) => !(m.index >= imp.start && m.index < imp.end))
  let stmt = next.slice(imp.start, imp.end)
  const token = new RegExp(`(^|[{,\\s])${esc(from)}(?=\\s*[,}])`)
  if (stillUsed && !already) stmt = stmt.replace(token, `$1${from}, ${to}`)
  else if (!stillUsed && !already) stmt = stmt.replace(token, `$1${to}`)
  else if (!stillUsed && already) stmt = stmt.replace(new RegExp(`\\s*\\b${esc(from)}\\s*,`), '').replace(new RegExp(`,\\s*${esc(from)}(?=\\s*})`), '')
  next = next.slice(0, imp.start) + stmt + next.slice(imp.end)
  const importLine = lineAt(next, imp.start)
  return {
    text: next, line: Number(line), from, to,
    before: [text.split('\n')[at], text.slice(imports[imports.indexOf(spec.imp)].start, imports[imports.indexOf(spec.imp)].end)],
    after: [next.split('\n')[at], stmt],
    importLine, removedImport: !stillUsed,
  }
}

const USAGE = `sb-inventory icon-usage — the icon layer of an app

  node icon-usage.mjs <project> [--package lucide-react] [--json]

Prints each icon package the app depends on (the first one with sizes, stroke widths and the
icon-consistency finding), the files that import it and its icons. --json prints the whole scan, with
the app's own icon components in local and the further packages in others.`

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2)
  if (!args.length || args.includes('--help') || args.includes('-h')) { console.log(USAGE); process.exit(0) }
  const root = resolve(args[0])
  const pkgs = args.includes('--package') ? [args[args.indexOf('--package') + 1]] : iconPackages(root).map((p) => p.name)
  // the app's own icon components (source local), beside the packages; all_files: the files importing any of them
  const local = scanLocalIcons(root)
  // the first package is the one the finding and the Design Panel read; others: each further icon package the app depends on
  const [scan, ...rest] = pkgs.map((pkg) => scanIcons(root, { pkg }))
  const others = rest.map(({ package: p, version, files, namespaces, icons }) => ({ package: p, version, files, namespaces, icons }))
  const allFiles = new Set([scan, ...rest, local].flatMap((s) => s?.importing ?? [])).size
  if (!scan) console.log(JSON.stringify({ package: null, files: 0, namespaces: 0, icons: {}, local, all_files: allFiles }))
  else {
  const finding = consistency(scan, iconSettings(root))
  // no process.exit after a large write: it cuts a piped stdout at 64 KiB
  if (args.includes('--json')) console.log(JSON.stringify({ ...scan, finding, local, others, all_files: allFiles }, null, 2))
  else {
  const jsx = scan.sites.filter((s) => s.kind === 'jsx').length
  console.log(`${scan.package} ${scan.version ?? '(not installed)'}: ${scan.files} files, ${Object.keys(scan.icons).length} icons, ${jsx} JSX sites, ${scan.sites.length - jsx} value sites`)
  for (const o of others) console.log(`${o.package} ${o.version ?? '(not installed)'}: ${o.files} files, ${Object.keys(o.icons).length} icons`)
  console.log(`sizes   ${Object.entries(scan.sizes).map(([k, v]) => `${k}:${v}`).join(' ')}`)
  console.log(`strokes ${Object.entries(scan.strokes).map(([k, v]) => `${k}:${v}`).join(' ')}`)
  if (finding) console.log(`${finding.severity}: ${finding.message}`)
  }
  }
}
