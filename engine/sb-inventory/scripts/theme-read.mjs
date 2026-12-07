#!/usr/bin/env node
// Read the colour roles of a CSS-in-JS theme object (StyleX defineVars, MUI createTheme, Stitches, a styled-components
// or Emotion theme, Panda tokens) with a static constant folder over a syntax tree. It runs no project code: a value is
// read only when it is a literal, or a const, import, class field or small local function that folds to one.
// Spec: docs/specs/2026-12-05-css-in-js-theme-reader.md.
//
//   node theme-read.mjs <project> [--with-parser] [--out <file>]   write themes.json ($SBW_REPORTS, else stdout)
//
// The parser is @babel/parser at THEME_PARSER_PIN, run through npx from a per-user cache outside the project, only when
// the person passes --with-parser (the same cache rules as --with-knip, unused-code.mjs npxCache). It parses text and
// runs no project code, so it needs no trust. Without the flag the file says so and reads nothing.
// ponytail: a trusted project's own parser (parse.mjs typescript) is not used yet; upgrade: an adapter from the
// TypeScript tree to the node types below.
import { readFileSync, existsSync, statSync, realpathSync, writeFileSync, readdirSync } from 'node:fs'
import { join, dirname, resolve, relative, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { npxCache, npxCacheDir } from './unused-code.mjs'
import { gitSafe } from './safe-write.mjs'

export const THEME_PARSER_PIN = '8.1.5'
/** (O1983) evaluation steps one theme read may take; a real theme takes a few thousand */
export const EV_BUDGET = 1_000_000
const U = Symbol('unknown'), LOC = Symbol('loc')
// calls whose object argument is the theme: the last object argument (StyleX createTheme(vars, values))
export const THEME_CALLS = new Set(['createTheme', 'extendTheme', 'defineVars', 'createStitches', 'createColors', 'defineConfig', 'defineTokens', 'defineSemanticTokens', 'createGlobalTheme', 'createThemeContract', 'createPalette'])
const NAME_RE = /(^|\/)(theme|themes|palette|colors|colours|tokens|semantic)(\/[^/]+)?\.(ts|tsx|js|mjs)$|\.stylex\.(ts|js)$|(^|\/)tokens\/index\.(js|mjs)$|stitches\.config\.(ts|js)$/
const SKIP_RE = /(^|\/)(node_modules|dist|build|\.next|coverage|__tests__|__mocks__|fixtures?|testing|e2e)\/|\.d\.ts$|\.stories\.|[._](test|spec)\./
const COLOUR_RE = /^\s*(#[0-9a-f]{3,8}|(rgba?|hsla?|oklch|oklab|lab|lch|hwb|color|light-dark|color-mix)\(.*\)|white|black|transparent)\s*$/i
const MAX_FILE = 400_000, MAX_FILES = 400

/** The project's script files a theme may live in: by name, or holding a THEME_CALLS call. */
export function themeFiles(root) {
  let files = []
  // (O1991) the repo is untrusted: plain git would run its core.fsmonitor, so git runs through gitSafe (no repo hooks,
  // fsmonitor or transport); a partial clone or a git failure falls back to the walk
  const g = gitSafe(root, ['ls-files', '-z', '--', '*.ts', '*.tsx', '*.js', '*.mjs'], { maxBuffer: 1 << 28 })
  if (g !== null) files = g.split('\0').filter(Boolean)
  else {
    // not a git checkout: walk, skipping links and the skipped folders
    const walk = (d) => { for (const e of readdirSync(join(root, d), { withFileTypes: true })) { const p = d ? `${d}/${e.name}` : e.name; if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_RE.test(p + '/')) walk(p); else if (e.isFile() && /\.(ts|tsx|js|mjs)$/.test(e.name)) files.push(p) } }
    walk('')
  }
  const call = new RegExp(`\\b(${[...THEME_CALLS].join('|')})\\s*\\(`)
  return files.filter((f) => !SKIP_RE.test(f)).filter((f) => {
    if (NAME_RE.test(f)) return true
    try { const p = join(root, f); return statSync(p).size <= MAX_FILE && call.test(readFileSync(p, 'utf8')) } catch { return false }
  }).slice(0, MAX_FILES)
}

/** Every colour leaf of the theme objects in `files`: { path, value, theme, at, via? }. `parse` is @babel/parser's. */
export function readThemes(root, parse, files = themeFiles(root), { budget = EV_BUDGET } = {}) {
  const top = realpathSync(root), mods = new Map()
  // (O1983) one budget of evaluation steps for the whole read: a call that is not a theme call is inlined with no memo,
  // so `const f = (x) => ({ a: f(x), b: f(x), … })` grows 6^depth; past the budget every step is unknown (partial)
  let steps = 0, partial = false
  const inside = (p) => { try { const r = realpathSync(p); return r === top || r.startsWith(top + sep) } catch { return false } }
  function mod(path) {
    if (mods.has(path)) return mods.get(path)
    const m = { path, scope: new Map(), imports: new Map(), exports: new Map(), memo: new Map(), ast: null, depth: 0 }
    mods.set(path, m)
    let src; try { if (!inside(path) || statSync(path).size > MAX_FILE) return m; src = readFileSync(path, 'utf8') } catch { return m }
    try { m.ast = parse(src, { sourceType: 'module', errorRecovery: true, plugins: [/\.tsx?$/.test(path) ? 'typescript' : null, /\.(tsx|jsx|js|mjs)$/.test(path) ? 'jsx' : null].filter(Boolean) }) } catch { return m }
    for (let st of m.ast.program.body) {
      const exported = st.type === 'ExportNamedDeclaration' || st.type === 'ExportDefaultDeclaration'
      if (st.type === 'ExportDefaultDeclaration') { m.exports.set('default', st.declaration); if (!st.declaration.id) continue }
      if (exported && st.declaration) st = st.declaration
      if (st.type === 'VariableDeclaration') for (const d of st.declarations) { if (d.id.type === 'Identifier' && d.init) { m.scope.set(d.id.name, d.init); if (exported) m.exports.set(d.id.name, d.init) } }
      if ((st.type === 'ClassDeclaration' || st.type === 'FunctionDeclaration') && st.id) { m.scope.set(st.id.name, st); if (exported) m.exports.set(st.id.name, st) }
      if (st.type === 'ImportDeclaration' && st.source.value.startsWith('.')) for (const s of st.specifiers) m.imports.set(s.local.name, { source: st.source.value, name: s.type === 'ImportSpecifier' ? (s.imported.name ?? s.imported.value) : s.type === 'ImportDefaultSpecifier' ? 'default' : '*' })
      if (st.type === 'ExportNamedDeclaration' && !st.declaration) for (const s of st.specifiers) if (s.local) m.exports.set(s.exported.name ?? s.exported.value, { type: 'Identifier', name: s.local.name })
    }
    return m
  }
  const resolveImport = (from, spec) => {
    const base = resolve(dirname(from), spec)
    for (const c of [base, ...['.ts', '.tsx', '.js', '.mjs'].map((e) => base + e), ...['index.ts', 'index.tsx', 'index.js'].map((e) => join(base, e))]) if (existsSync(c) && statSync(c).isFile() && inside(c)) return c
    return null
  }
  const at = (m, node) => `${relative(root, m.path).split(sep).join('/')}:${node.loc?.start.line ?? '?'}`

  function ev(node, m, ctx = {}, depth = 0) {
    if (!node || depth > 60) return U
    if (++steps > budget) { partial = true; return U }
    switch (node.type) {
      case 'StringLiteral': case 'NumericLiteral': case 'BooleanLiteral': return node.value
      case 'TemplateLiteral': {
        let s = ''
        for (let i = 0; i < node.quasis.length; i++) { s += node.quasis[i].value.cooked ?? ''; if (i < node.expressions.length) { const v = ev(node.expressions[i], m, ctx, depth + 1); if (v === U || typeof v === 'object') return U; s += v } }
        return s
      }
      case 'TSAsExpression': case 'TSSatisfiesExpression': case 'TSNonNullExpression': case 'TSTypeAssertion': case 'ParenthesizedExpression': return ev(node.expression, m, ctx, depth + 1)
      case 'ObjectExpression': {
        const o = {}; o[LOC] = {}
        for (const p of node.properties) {
          if (p.type === 'SpreadElement') { const v = ev(p.argument, m, ctx, depth + 1); if (v && typeof v === 'object') { Object.assign(o, v); Object.assign(o[LOC], v[LOC] || {}) } continue }
          if (p.type !== 'ObjectProperty') continue
          const k = p.computed ? ev(p.key, m, ctx, depth + 1) : (p.key.name ?? p.key.value)
          if (typeof k !== 'string' && typeof k !== 'number') continue
          o[k] = ev(p.value, m, ctx, depth + 1); o[LOC][k] = at(m, p)
        }
        return o
      }
      case 'ArrayExpression': return node.elements.map((e) => ev(e, m, ctx, depth + 1))
      case 'ArrowFunctionExpression': case 'FunctionExpression': case 'FunctionDeclaration': return node.params.length ? U : inline(node, [], m, ctx, depth)
      case 'ThisExpression': return ctx.self ?? U
      case 'Identifier': return ctx.locals?.has(node.name) ? ctx.locals.get(node.name) : ident(node.name, m, depth)
      case 'MemberExpression': case 'OptionalMemberExpression': {
        const o = ev(node.object, m, ctx, depth + 1); if (!o || typeof o !== 'object') return U
        const k = node.computed ? ev(node.property, m, ctx, depth + 1) : node.property.name
        return Object.hasOwn(o, k) ? o[k] : U
      }
      case 'ClassDeclaration': case 'ClassExpression': {
        const o = {}; o[LOC] = {}
        for (const p of node.body.body) if (p.type === 'ClassProperty' && !p.static && p.key.type === 'Identifier' && p.value) { o[p.key.name] = ev(p.value, m, { self: o }, depth + 1); o[LOC][p.key.name] = at(m, p) }
        return o
      }
      case 'NewExpression': { const c = node.callee.type === 'Identifier' ? m.scope.get(node.callee.name) : null; return c && /Class/.test(c.type) ? ev(c, m, {}, depth + 1) : U }
      case 'CallExpression': {
        const name = node.callee.type === 'Identifier' ? node.callee.name : node.callee.type === 'MemberExpression' ? node.callee.property.name : null
        if (!THEME_CALLS.has(name)) return node.callee.type === 'Identifier' ? inline(m.scope.get(name), node.arguments, m, ctx, depth) : U
        const objs = node.arguments.map((a) => ev(a, m, ctx, depth + 1)).filter((v) => v && typeof v === 'object')
        return objs.length ? objs[objs.length - 1] : U
      }
      default: return U
    }
  }
  // a local function whose body is only const lines and one return: its params are bound to the arguments; an if, a
  // loop or a call statement is not folded
  function inline(fn, args, m, ctx, depth) {
    if (!fn || !/Arrow|Function/.test(fn.type) || depth > 30) return U
    const locals = new Map(ctx.locals || [])
    fn.params.forEach((p, i) => {
      const id = p.type === 'AssignmentPattern' ? p.left : p
      if (id.type !== 'Identifier') return
      let v = i < args.length ? ev(args[i], m, ctx, depth + 1) : U
      if (v === U && p.type === 'AssignmentPattern') v = ev(p.right, m, { ...ctx, locals }, depth + 1)
      locals.set(id.name, v)
    })
    if (fn.body.type !== 'BlockStatement') return ev(fn.body, m, { ...ctx, locals }, depth + 1)
    for (const st of fn.body.body) {
      if (st.type === 'VariableDeclaration') { for (const d of st.declarations) if (d.id.type === 'Identifier') locals.set(d.id.name, d.init ? ev(d.init, m, { ...ctx, locals }, depth + 1) : U); continue }
      if (st.type === 'ReturnStatement') return ev(st.argument, m, { ...ctx, locals }, depth + 1)
      return U
    }
    return U
  }
  function ident(name, m, depth) {
    if (m.memo.has(name)) return m.memo.get(name)
    m.memo.set(name, U) // cycle guard
    let v = U
    if (m.scope.has(name)) v = ev(m.scope.get(name), m, {}, depth + 1)
    else if (m.imports.has(name) && m.depth < 2) {
      const { source, name: imp } = m.imports.get(name), p = resolveImport(m.path, source)
      if (p) {
        const t = mod(p); t.depth = Math.max(t.depth, m.depth + 1)
        if (imp === '*') { v = {}; for (const [k, n] of t.exports) v[k] = ev(n, t, {}, depth + 1) } else if (t.exports.has(imp)) v = ev(t.exports.get(imp), t, {}, depth + 1)
      }
    }
    m.memo.set(name, v)
    return v
  }

  const leaves = []
  const themeOf = (rootName, path) => {
    const parts = path.split('.'), last = parts.at(-1)
    if (/^_(os)?dark$/i.test(last)) return 'dark'
    if (/^(base|_(os)?light)$/i.test(last)) return 'light'
    // the theme comes from a container (DarkColors, buildDarkTheme, dark.palette), never from the leaf key (lightBlack)
    const segs = [rootName, ...parts.slice(0, -1)].join('.')
    return /dark/i.test(segs) ? 'dark' : /light/i.test(segs) ? 'light' : null
  }
  const lightDark = (v) => {
    const x = /^light-dark\((.*)\)$/i.exec(v); if (!x) return null
    let d = 0; for (let i = 0; i < x[1].length; i++) { const c = x[1][i]; if (c === '(') d++; else if (c === ')') d--; else if (c === ',' && d === 0) return [x[1].slice(0, i).trim(), x[1].slice(i + 1).trim()] }
    return null
  }
  function walk(v, path, loc, rootName, seen = new Set()) {
    if (v === U || v == null) return
    if (typeof v === 'string') {
      // a Panda reference, also as the fallback of a var() a person may set (storyden var(--sd-color-canvas, {colors.x}))
      const ref = /^(?:var\(\s*--[\w-]+\s*,\s*)?\{([\w.-]+)\}\s*\)?$/.exec(v.trim())
      if (ref) { leaves.push({ path, root: rootName, value: null, ref: ref[1], theme: themeOf(rootName, path), at: loc }); return }
      if (!COLOUR_RE.test(v)) return
      const ld = lightDark(v.trim())
      if (ld) { leaves.push({ path, root: rootName, value: ld[0], theme: 'light', at: loc }); leaves.push({ path, root: rootName, value: ld[1], theme: 'dark', at: loc }) } else leaves.push({ path, root: rootName, value: v.trim(), theme: themeOf(rootName, path), at: loc })
      return
    }
    if (typeof v === 'object' && !Array.isArray(v) && !seen.has(v)) { seen.add(v); for (const k of Object.keys(v)) walk(v[k], path ? `${path}.${k}` : k, v[LOC]?.[k] ?? loc, rootName, seen) }
  }
  for (const f of files) {
    const m = mod(join(root, f)); if (!m.ast) continue
    for (const [name, node] of m.scope) {
      let n = node; while (/^TS(As|Satisfies)Expression$|^Parenthesized/.test(n.type)) n = n.expression
      if (!/ObjectExpression|CallExpression|NewExpression|Class|ArrowFunction|FunctionExpression|FunctionDeclaration/.test(n.type)) continue
      let v = ident(name, m, 0)
      // an exported theme builder (buildDarkTheme(input)) is read with every param bound to {}: the input is an override
      if (v === U && /Arrow|Function/.test(n.type) && n.params.length && /theme|colou?rs|palette/i.test(name)) v = inline(n, n.params.map(() => ({ type: 'ObjectExpression', properties: [] })), m, {}, 0)
      walk(v, '', at(m, node), name)
    }
  }
  // a Panda reference ({colors.gray.light.2}) takes the value of the leaf at that path
  const byPath = new Map(); for (const l of leaves) if (l.value) byPath.set(l.path.replace(/\.value$/, ''), l.value)
  const out = [], seen = new Set()
  for (const l of leaves) {
    if (l.ref) { l.value = byPath.get(l.ref) ?? null; if (!l.value) continue; l.via = l.ref; delete l.ref }
    const k = `${l.at}|${l.path}|${l.theme}|${l.value}`; if (!seen.has(k)) { seen.add(k); out.push(l) }
  }
  return { leaves: out, unresolved: leaves.filter((l) => l.ref).length, partial }
}

// container words of a theme path: they say where a colour sits, not what it does
// (leading words; light and dark lead a scheme, but after a role they are its shades: MUI info.light)
const CONTAINER = /^(palette|colou?rs?|theme|themes|tokens|semantic(tokens)?|vars|values?|light|dark|base|default|_(os-?)?(light|dark)|color-?schemes|schemes|css-?vars|modes?|semantic-?colou?rs?)$/i
const TRAIL = /^(value|values|base|default|_(os-?)?(light|dark))$/i
const kebab = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/(.)[\s_]+/g, '$1-').toLowerCase()
const BG_PAGE = /^(default|canvas|page|primary|body|app|base|main)$/, BG_RAISED = /^(paper|secondary|card|elevated|surface|raised|panel)$/
const TEXT_MAIN = /^(primary|default|body|main|base|strong)$/, TEXT_MUTED = /^(secondary|muted|subtle|weak|subdued|tertiary)$/
/** The catalogue name a theme path stands for (`text.primary` → `foreground`, `background.paper` → `card`,
 * `error.main` → `error`, `primary.contrastText` → `primary-foreground`), before plan.mjs's role words; null when the
 * path is a raw palette step (`gray.500`). `isRole` is plan.mjs's catalogue test. */
export function themeRole(path, isRole, synonym = (c) => c) {
  let segs = path.split('.').map(kebab)
  while (segs.length && CONTAINER.test(segs[0])) segs.shift()
  while (segs.length > 1 && TRAIL.test(segs.at(-1))) segs.pop()
  if (!segs.length || (segs.length === 1 && CONTAINER.test(segs[0]))) return null
  // one kebab name holds the pair (StyleX 'background-primary', 'text-secondary')
  if (segs.length === 1 && /^(background|bg|text|fg|foreground|border)-./.test(segs[0])) { const i = segs[0].indexOf('-'); segs = [segs[0].slice(0, i), segs[0].slice(i + 1)] }
  const [a, b] = segs.length > 2 ? segs.slice(-2) : segs
  const cands = []
  if (segs.length === 1) cands.push(a === 'text' ? 'foreground' : a === 'divider' ? 'border' : a)
  else if (/^(background|bg)$/.test(a)) cands.push(BG_PAGE.test(b) ? 'background' : BG_RAISED.test(b) ? 'card' : `${a}-${b}`)
  else if (/^(text|fg|foreground)$/.test(a)) cands.push(TEXT_MAIN.test(b) ? 'foreground' : TEXT_MUTED.test(b) ? 'muted-foreground' : null)
  else if (/^(border|divider|outline)$/.test(a)) cands.push('border')
  else if (/^(main|default|base|DEFAULT|solid|fill)$/i.test(b)) cands.push(a)
  else if (/^(contrast-text|contrast|on|foreground|fg)$/.test(b)) cands.push(`${a}-foreground`)
  else if (b === 'text') return null
  else cands.push(`${a}-${b}`, `${b}-${a}`)
  return cands.filter(Boolean).flatMap((c) => [c, synonym(c)]).find((c) => isRole(c)) ?? null
}

/** Token records (the facts/tokens.json shape plan.mjs reads) for the roles a theme names: one per role, its light and
 * dark values from the first leaf of each theme, `theme_path` and `evidence` where it is declared. */
export function themeRecords(leaves, roleOf) {
  const by = new Map()
  for (const l of [...leaves].sort((x, y) => (y.theme ? 1 : 0) - (x.theme ? 1 : 0))) {
    const root = l.root ? kebab(l.root).replace(/-?(colou?rs?|tokens|theme)$/, '') : ''
    const role = roleOf(l.path) ?? (root ? roleOf(`${root}.${l.path}`) : null); if (!role) continue
    const r = by.get(role) ?? by.set(role, { name: `--${role}`, category: 'color', palette_named: false, source: 'ts-theme', theme_path: l.path, value: null, value_dark: null, evidence: [] }).get(role)
    if (l.theme === 'dark') r.value_dark ??= l.value; else r.value ??= l.value
    if (r.evidence.length < 5) { const [file, line] = l.at.split(/:(?=[^:]*$)/); r.evidence.push({ file, line: Number(line) || null, path: l.path, theme: l.theme, via: l.via ?? null }) }
  }
  for (const r of by.values()) { r.value ??= r.value_dark; if (r.value_dark === r.value) r.value_dark = null }
  return [...by.values()]
}

/** The pinned parser on npx's PATH (`parser`, the bin of @babel/parser), or { reason }. */
export function pinnedParser(pin, path = process.env.PATH ?? '') {
  for (const d of path.split(':')) {
    let bin; try { bin = realpathSync(join(d, 'parser')) } catch { continue }
    for (let p = dirname(bin); p !== dirname(p); p = dirname(p)) {
      try { const pkg = JSON.parse(readFileSync(join(p, 'package.json'), 'utf8')); if (pkg.name === '@babel/parser') return pkg.version === pin ? { entry: join(p, pkg.main ?? 'lib/index.js') } : { reason: `@babel/parser ${pkg.version} is not the pinned ${pin}` } } catch {}
    }
    return { reason: 'the parser on PATH is not inside @babel/parser' }
  }
  return { reason: 'no @babel/parser on PATH' }
}

/** themes.json for a project: { fact, parser, records, leaves, files, unresolved, reason }. `isRole`: plan.mjs's test. */
export async function themeFact(root, { withParser = false, entry = null, isRole, synonym } = {}) {
  const base = { fact: 'themes', parser: null, records: [], leaves: 0, files: [], unresolved: 0, reason: null }
  if (!entry) {
    if (!withParser) return { ...base, reason: 'not read: pass --with-parser to read a theme object in code with a pinned @babel/parser (no project code runs)' }
    const n = npxCache(root, { cache: npxCacheDir('parser'), flag: '--with-parser', pins: { '@babel/parser': THEME_PARSER_PIN } })
    if (n.reason) return { ...base, reason: n.reason }
    const r = spawnSync('npx', ['--yes', `--package=@babel/parser@${THEME_PARSER_PIN}`, '--', process.execPath, fileURLToPath(import.meta.url), '--parser-pinned', THEME_PARSER_PIN, realpathSync(root)], { cwd: n.cwd, env: n.env, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 300_000 })
    try { return JSON.parse(r.stdout) } catch { return { ...base, reason: `--with-parser could not run: npx exit ${r.status ?? 'none'}${n.cached ? '' : `; the pinned @babel/parser ${THEME_PARSER_PIN} is not in the per-user cache yet, so npx needed the npm registry`}` } }
  }
  const { parse } = await import(pathToFileURL(entry).href)
  const files = themeFiles(root), { leaves, unresolved, partial } = readThemes(root, parse, files)
  const records = themeRecords(leaves, (p) => themeRole(p, isRole, synonym))
  return { ...base, parser: `@babel/parser ${THEME_PARSER_PIN} (pinned, npx)`, records, leaves: leaves.length, files: [...new Set(leaves.map((l) => l.at.replace(/:\d+$/, '')))], unresolved,
    ...(partial ? { partial: true, reason: `partial: the theme reader stopped after ${EV_BUDGET} evaluation steps (a value in code that expands without end), so a theme colour may be missing` } : {}) }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const { isRole, synonym } = await import('./plan.mjs')
  if (args[0] === '--parser-pinned') {
    const p = pinnedParser(args[1])
    const fact = p.reason ? { fact: 'themes', records: [], reason: `--with-parser refused: ${p.reason}` } : await themeFact(args[2], { entry: p.entry, isRole, synonym })
    process.stdout.write(JSON.stringify(fact))
  } else {
    const root = args.find((a) => !a.startsWith('--')) ?? '.', outAt = args.indexOf('--out')
    const fact = await themeFact(root, { withParser: args.includes('--with-parser'), isRole, synonym })
    const out = outAt >= 0 ? args[outAt + 1] : process.env.SBW_REPORTS ? join(process.env.SBW_REPORTS, 'themes.json') : null
    if (out) writeFileSync(out, JSON.stringify(fact, null, 1) + '\n'); else console.log(JSON.stringify(fact, null, 1))
  }
}
