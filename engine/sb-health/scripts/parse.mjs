// parse.mjs — the one place a scanner gets a syntax tree.
//
//   node parse.mjs usage <root>             reads a JSON list of files on stdin, prints their JSX call sites
//   node parse.mjs importers <root> <dir>…  reads component paths, one per line, prints `path<TAB>importers`
//
// The tree comes from the project's own `typescript`: the bundle ships no dependency (SECURITY.md). Loading it runs
// project code, and a scan of a cloned repo must not, so it loads only for a project on the trust list, or inside a
// Storybook that already runs that project. With no parser every caller keeps its regex path and says so.
// Node only: `page.ts` bundles class-swap.mjs for the browser, so nothing there may import this file.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import Module, { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gitSafe, within } from './safe-write.mjs'

const loaded = new Map()
const running = new Set()

/** The Storybook server calls this: its process already runs the project's code, so a parser adds no new risk. */
export const trustRunningProject = (root) => { try { running.add(realpathSync(root)) } catch { /* no such folder: nothing to trust */ } }

/** On the list `design-check.sh --trust` writes: one real path per line, matched whole. Any doubt is a no. */
export function isTrusted(root) {
  if (process.env.SB_STATIC_ONLY === '1') return false
  try {
    const path = realpathSync(root)
    if (running.has(path)) return true
    if (/[\x00-\x1f]/.test(path)) return false
    // trust names a path: a folder another user made at it is not the one trusted
    if (process.getuid && statSync(path).uid !== process.getuid()) return false
    const base = process.env.XDG_CONFIG_HOME || join(process.env.HOME ?? '', '.config')
    const ok = readFileSync(join(base, 'storybook-workbench/trusted-projects'), 'utf8').split('\n').includes(path)
    if (ok) trustedAt.set(path, identity(path))
    return ok
  } catch { return false }
}

// (rc scan) trust names a path, and project code loads from it later: the folder at that path must still be the one
// that was trusted (same device and inode), or a folder swapped in between runs as the person. limit: a swap inside
// the narrow window between this check and require() is not caught; upgrade: load through an fd (Node has no openat).
const trustedAt = new Map()
const identity = (p) => { try { const st = statSync(p); return `${st.dev}:${st.ino}` } catch { return null } }
export const stillTrusted = (root) => { try { const p = realpathSync(root); return running.has(p) || (trustedAt.has(p) && trustedAt.get(p) === identity(p)) } catch { return false } }

/**
 * A package from the project's own node_modules (run-folder part 6, T1 and T3): resolved from the root, else through
 * the folder of a direct dependency that brings it (`astro` brings @astrojs/compiler on pnpm). Its real path must sit in
 * a `node_modules/<pkg>/` folder inside the project or its git top, so a link out to a file elsewhere is no package. Returns { mod, version } or null.
 */
/**
 * Run `load` with every module resolution checked by `ok` (a real path). A NAPI-RS package (oxc-parser) loads its native
 * binding with a bare require, which Node looks for in every parent folder's node_modules, so a binding another local
 * user planted there would run as the person. Node's own modules always resolve.
 */
function confined(ok, load) {
  const resolve0 = Module._resolveFilename
  Module._resolveFilename = function (request, ...rest) {
    const file = resolve0.call(this, request, ...rest)
    // only a bare name walks the parent folders; a relative or absolute path is the project's own choice
    if (Module.isBuiltin(file) || !isAbsolute(file) || /^(?:\.{0,2}\/|[A-Za-z]:[\\/]|file:)/.test(request)) return file
    let real = file
    try { real = realpathSync(file) } catch { /* resolved, not on disk */ }
    if (!ok(real)) throw new Error(`${request} resolves outside the project (${real})`)
    return file
  }
  try { return load() } finally { Module._resolveFilename = resolve0 }
}

function fromProject(root, id, via = []) {
  const pkg = id.split('/').slice(0, id.startsWith('@') ? 2 : 1).join('/')
  let top
  try { top = createRequire(join(realpathSync(root), 'package.json')) } catch { return null }
  // Node's lookup also walks every parent folder's node_modules; a package in one (another user's /tmp/node_modules) is
  // not the project's, so it must sit in the project or its git top level (the Knip rule)
  const gitTop = gitSafe(root, ['rev-parse', '--show-toplevel'])?.trim() || null
  // A linked or shared install (pnpm, a node_modules that links elsewhere) keeps the real files outside the project, so
  // the project's OWN node_modules/<package> entries count at their real path, with the node_modules folder that holds
  // each (a package's deps and native bindings sit beside it there). A package only a parent folder has is still refused.
  const real = (p) => { try { return realpathSync(p) } catch { return null } }
  const tops = [root, gitTop].filter(Boolean)
  const entries = tops.flatMap((t) => [pkg, ...via].map((n) => real(join(t, 'node_modules', n)))).filter(Boolean)
  const holder = (e) => { const i = e.split(/[\\/]/).join('/').lastIndexOf('/node_modules/'); return i < 0 ? null : e.slice(0, i + '/node_modules'.length) }
  // pnpm keeps each package and native binding in node_modules/.pnpm/<name>, which may itself link elsewhere
  const allowed = [...tops, ...entries, ...entries.map(holder).filter(Boolean), ...tops.map((t) => real(join(t, 'node_modules/.pnpm'))).filter(Boolean)]
  const ours = (p) => allowed.some((a) => within(p, a))
  const dep = (d) => { try { return createRequire(realpathSync(top.resolve(`${d}/package.json`))) } catch { return null } }
  for (const req of [top, ...via.map(dep).filter(Boolean)]) {
    let path
    try { path = realpathSync(req.resolve(id)) } catch { continue }
    const at = path.split(/[\\/]/).join('/').lastIndexOf(`/node_modules/${pkg}/`)
    if (at < 0 || !ours(path)) continue
    let version = null
    try { version = JSON.parse(readFileSync(join(path.slice(0, at), 'node_modules', pkg, 'package.json'), 'utf8')).version ?? null } catch { /* no version */ }
    if (!stillTrusted(root)) return null
    try { return { mod: confined(ours, () => req(path)), version } } catch { return null }
  }
  return null
}

/**
 * Which parser this project gets, and why (run-folder part 6, build step 4). The project's `typescript` when it has
 * the JS parser API; TypeScript 7 ships none (`typescript@7` has no `createSourceFile`), so then its TS 6 API package
 * `@typescript/typescript6`, then `oxc-parser` (a native module, T1), all from the project's own node_modules; else
 * none, and the regex path runs. `why` is the limits line a report writes.
 */
export function loaders(root) {
  if (!isTrusted(root)) return { ts: null, oxc: null, parser: null, why: 'parser: none, because the project is not on the trust list (design-check.sh --trust), so no project code loads and the regex path runs.' }
  if (loaded.has(root)) return loaded.get(root)
  const api = (m) => (typeof m?.mod?.createSourceFile === 'function' ? m : null)
  const typescript = fromProject(root, 'typescript')
  let out
  if (api(typescript)) out = { ts: typescript.mod, oxc: null, parser: `typescript ${typescript.mod.version}`, why: `parser: typescript ${typescript.mod.version}, the project's own.` }
  else {
    const cause = typescript ? `the project's typescript ${typescript.version ?? typescript.mod?.version ?? '?'} has no createSourceFile (TypeScript 7 ships no JS parser API)` : 'the project has no typescript in node_modules'
    const ts6 = api(fromProject(root, '@typescript/typescript6'))
    const oxc = ts6 ? null : fromProject(root, 'oxc-parser', ['storybook', 'knip'])
    if (ts6) out = { ts: ts6.mod, oxc: null, parser: `@typescript/typescript6 ${ts6.mod.version}`, why: `parser: @typescript/typescript6 ${ts6.mod.version}, because ${cause}; it is the TypeScript 6 API, from the project's node_modules.` }
    else if (typeof oxc?.mod?.parseSync === 'function') out = { ts: null, oxc: oxc.mod, parser: `oxc-parser ${oxc.version}`, why: `parser: oxc-parser ${oxc.version}, because ${cause} and @typescript/typescript6 is not in node_modules. On this path props types, classes, value uses and the importer count are not read, a prop value is known only when it is a literal, and a root tag only when a part returns a native element itself.` }
    else out = { ts: null, oxc: null, parser: null, why: `parser: none, because ${cause}, and neither @typescript/typescript6 nor oxc-parser is in node_modules: the regex path runs.` }
  }
  loaded.set(root, out)
  return out
}

/** The project's `typescript` API (or its @typescript/typescript6), or null. Untrusted, or no package with that API: null. */
export const loadParser = (root) => loaders(root).ts

const astroLoaded = new Map()
/**
 * The project's Astro compiler (run-folder part 6, build step 2), or null with the reason. `@astrojs/compiler` 2.x has
 * a sync `parse(text, { position: true })` (its `./sync` export; WebAssembly, no native code). `@astrojs/compiler-rs`
 * (Astro 7) is found but not read: its AST node names and positions are not documented and no copy was checked here.
 */
export function loadAstro(root) {
  if (!isTrusted(root)) return { parse: null, compiler: null, why: 'astro: the project is not trusted, so its Astro compiler does not load; .astro templates are read by regex.' }
  if (astroLoaded.has(root)) return astroLoaded.get(root)
  const legacy = fromProject(root, '@astrojs/compiler/sync', ['astro'])
  let out
  if (typeof legacy?.mod?.parse === 'function') out = { parse: legacy.mod.parse, compiler: `@astrojs/compiler ${legacy.version}`, why: `astro: .astro templates are read with the project's @astrojs/compiler ${legacy.version} (parse with positions): native tags, renders of frontmatter imports and the props they pass, each with its line.` }
  else {
    const rs = fromProject(root, '@astrojs/compiler-rs/package.json', ['astro'])
    out = rs ? { parse: null, compiler: null, why: `astro: not measured: the project's Astro compiler is @astrojs/compiler-rs ${rs.version}, whose AST node shape and positions are not documented, so parse.mjs does not read it; .astro templates are read by regex.` }
      : { parse: null, compiler: null, why: 'astro: not measured: no @astrojs/compiler in the project\'s node_modules, so .astro templates are read by regex.' }
  }
  astroLoaded.set(root, out)
  return out
}

/** A tree with parent links, or null when the text does not parse: a guess over broken code is no answer. */
export function parseFile(ts, text, file = 'file.tsx') {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.[jt]s$/.test(file) ? ts.ScriptKind.TSX : undefined)
  return sf.parseDiagnostics?.length ? null : sf
}

const HELPERS = new Set(['cn', 'cx', 'clsx', 'classnames', 'classNames', 'cva', 'tv', 'twMerge', 'twJoin'])

/** Every import in a file: the name here, the name there, and where from. */
export function importsIn(ts, sf) {
  const out = []
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue
    const c = st.importClause
    if (!c) continue
    const base = { source: st.moduleSpecifier.text, start: st.getStart(sf), end: st.end }
    if (c.name) out.push({ ...base, local: c.name.text, imported: 'default', type: c.isTypeOnly })
    const b = c.namedBindings
    if (b && ts.isNamespaceImport(b)) out.push({ ...base, local: b.name.text, imported: '*', type: c.isTypeOnly })
    if (b && ts.isNamedImports(b)) for (const e of b.elements) out.push({ ...base, local: e.name.text, imported: (e.propertyName ?? e.name).text, type: c.isTypeOnly || e.isTypeOnly })
  }
  return out
}

/** The deepest node at an offset. A comment belongs to no node, so it returns the file or a wrapper, never a string. */
const nodeAt = (ts, sf, at) => {
  let node = sf
  for (;;) {
    let next
    ts.forEachChild(node, (c) => { if (!next && c.getStart(sf) <= at && at < c.end) next = c })
    if (!next) return node
    node = next
  }
}

const STRINGY = (ts, n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)

/**
 * Who owns the string at this offset: `class` (a class attribute or an imported class helper), `other` (another
 * attribute, or a call that is not a helper), `plain` (a constant or a table with no owner in sight), or null
 * (not a string at all: code, a comment, page text). `plain` is not a yes: the caller applies its class-word rule.
 */
export function classOwner(ts, sf, at) {
  const start = nodeAt(ts, sf, at)
  if (!STRINGY(ts, start)) return null
  const imported = new Set(importsIn(ts, sf).filter((i) => !i.type).map((i) => i.local))
  let helper = false
  for (let n = start.parent, from = start; n; from = n, n = n.parent) {
    // a helper under `id={...}` still belongs to `id`, so the walk goes on to the attribute
    if (ts.isJsxAttribute(n)) return /class(name)?$/i.test(n.name.getText(sf)) ? 'class' : 'other'
    if (ts.isCallExpression(n)) {
      if (from === n.expression || !ts.isIdentifier(n.expression) || !HELPERS.has(n.expression.text) || !imported.has(n.expression.text)) return 'other'
      helper = true
    }
    if (ts.isTaggedTemplateExpression(n) || ts.isNewExpression(n) || ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) return 'other'
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) return 'other'
  }
  return helper ? 'class' : 'plain'
}

const constInit = (ts, sf, name) => {
  let found
  const walk = (n) => {
    if (found) return
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer && (n.parent.flags & ts.NodeFlags.Const)) { found = n.initializer; return }
    ts.forEachChild(n, walk)
  }
  walk(sf)
  return found
}

/**
 * What an expression can be, as far as this file says. `values` are literals (`known`), `patterns` hold a `*`
 * where the text is built at run time, and `unknown` counts the parts nothing here resolves.
 */
export function valueOf(ts, sf, expr, seen = new Set()) {
  const none = () => ({ values: [], patterns: [], unknown: 0 })
  const add = (...rs) => rs.reduce((a, r) => ({ values: [...a.values, ...r.values], patterns: [...a.patterns, ...r.patterns], unknown: a.unknown + r.unknown }), none())
  const lost = { values: [], patterns: [], unknown: 1 }
  const e = expr
  if (!e) return lost
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression?.(e) || ts.isNonNullExpression(e)) return valueOf(ts, sf, e.expression, seen)
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || ts.isNumericLiteral(e)) return { ...none(), values: [e.text] }
  if (e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return { ...none(), values: [e.getText(sf)] }
  if (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === 'undefined')) return none()
  // a handler or a slot is not a value a design can read
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ts.isJsxElement(e) || ts.isJsxSelfClosingElement(e) || ts.isJsxFragment(e)) return none()
  if (ts.isTemplateExpression(e)) return { ...none(), patterns: [[e.head.text, ...e.templateSpans.map((s) => `*${s.literal.text}`)].join('')] }
  if (ts.isConditionalExpression(e)) return add(valueOf(ts, sf, e.whenTrue, seen), valueOf(ts, sf, e.whenFalse, seen))
  if (ts.isBinaryExpression(e)) {
    const op = e.operatorToken.kind
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return valueOf(ts, sf, e.right, seen)
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) return add(valueOf(ts, sf, e.left, seen), valueOf(ts, sf, e.right, seen))
    return lost
  }
  if (ts.isIdentifier(e)) {
    if (seen.has(e.text)) return lost
    const init = constInit(ts, sf, e.text)
    return init ? valueOf(ts, sf, init, new Set([...seen, e.text])) : lost
  }
  if (ts.isArrayLiteralExpression(e)) return add(...e.elements.map((x) => valueOf(ts, sf, x, seen)))
  if (ts.isObjectLiteralExpression(e)) return add(...e.properties.map((p) => (ts.isPropertyAssignment(p) ? valueOf(ts, sf, p.initializer, seen) : lost)))
  // a lookup table: `SIZES[size]` can be any value the const table holds
  if (ts.isElementAccessExpression(e) && ts.isIdentifier(e.expression)) {
    const init = constInit(ts, sf, e.expression.text)
    return init && ts.isObjectLiteralExpression(init) ? valueOf(ts, sf, init, seen) : lost
  }
  if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && HELPERS.has(e.expression.text)) return add(...e.arguments.map((x) => valueOf(ts, sf, x, seen)))
  return lost
}

/** A package from outside the project: a bare name whose folder is a real directory under node_modules. */
const isExternal = (source, root) => {
  if (source.startsWith('.')) return false
  const pkg = source.split('/').slice(0, source.startsWith('@') ? 2 : 1).join('/')
  if (pkg === '@') return false
  try { return /[\\/]node_modules[\\/]/.test(realpathSync(join(root, 'node_modules', pkg))) } catch { return false }
}

const lineOf = (sf, at) => sf.getLineAndCharacterOfPosition(at).line + 1

/** The JSX call sites of a file. An import says which part a tag is, so an alias and a namespace read true. */
export function jsxSites(ts, sf, root) {
  const imports = importsIn(ts, sf).filter((i) => !i.type)
  const sites = []
  // `tabs.map(({ icon: Icon }) => <Icon />)`: a name bound by a parameter or a destructuring inside the file, and not
  // imported or declared at the top, is a local value, not the part of that name another file declares (rails Icon)
  const top = new Set(), inner = new Set()
  const bind = (n) => {
    if ((ts.isParameter(n) || ts.isBindingElement(n)) && ts.isIdentifier(n.name)) inner.add(n.name.text)
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) (ts.isSourceFile(n.parent.parent.parent) ? top : inner).add(n.name.text)
    if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name) (ts.isSourceFile(n.parent) ? top : inner).add(n.name.text)
    ts.forEachChild(n, bind)
  }
  bind(sf)
  const visit = (n) => {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName
      const parts = tag.getText(sf).split('.')
      const imp = imports.find((i) => i.local === parts[0])
      const name = parts.length > 1 ? (imp?.imported === '*' ? parts.at(-1) : parts.join('.')) : !imp || imp.imported === 'default' ? parts[0] : imp.imported
      if (/^[A-Z]/.test(name)) {
        const attrs = []
        let spreads = 0
        for (const a of n.attributes.properties) {
          if (ts.isJsxSpreadAttribute(a)) { spreads++; continue }
          const init = a.initializer
          let value = !init ? { values: [], patterns: [], unknown: 0, bare: true } : ts.isStringLiteral(init) ? { values: [init.text], patterns: [], unknown: 0 } : valueOf(ts, sf, init.expression)
          // `x === null ? false : y` can be `false` or anything: the site passes no known value, so none is recorded
          if (value.unknown) value = { values: [], patterns: [], unknown: 1 }
          attrs.push({ name: a.name.getText(sf), ...value })
        }
        // nested JSX children pass `children`: `<Card>…</Card>` with anything but white space or an empty `{}`
        const kids = ts.isJsxOpeningElement(n) ? n.parent.children : []
        if (!attrs.some((a) => a.name === 'children') && kids.some((c) => !(ts.isJsxText(c) && c.containsOnlyTriviaWhiteSpaces) && !(ts.isJsxExpression(c) && !c.expression))) {
          attrs.push({ name: 'children', values: [], patterns: [], unknown: 0, nested: true })
        }
        // importLine: the line of the import that brings the tag's first name in; null for a part this file declares
        const bound = !imp && !top.has(parts[0]) && inner.has(parts[0])
        // importFrom: the specifier, so a use goes to the file it names when two files declare the name (grafana FilterList)
        sites.push({ name, line: lineOf(sf, n.getStart(sf)), importLine: imp ? lineOf(sf, imp.start) : null, importFrom: imp?.source ?? null, external: imp ? isExternal(imp.source, root) : false, spreads, attrs, ...(bound ? { bound: true } : {}) })
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return sites
}

/**
 * A part used as a value, not as a tag: `component: Home` in a route table, `renderer: AutoCellRenderer`,
 * `cond ? A : B`, `icon || Building`, `memo(Inner)`. Only a name this file imports or declares at its top level; a
 * name in a type, an import or export list, a declaration, a key or a member access (`Button.displayName`) is no use.
 */
export function valueUsesIn(ts, sf, root) {
  const imports = importsIn(ts, sf).filter((i) => !i.type && i.imported !== '*')
  const local = new Set()
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) local.add(st.name.text)
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) local.add(d.name.text)
  }
  const out = []
  const visit = (n) => {
    if (ts.isTypeNode(n) || ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isExportAssignment(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return
    if (ts.isIdentifier(n) && /^[A-Z]/.test(n.text)) {
      const p = n.parent
      const named = (ts.isPropertyAccessExpression(p) || ts.isQualifiedName(p)) || (p.name === n && !ts.isShorthandPropertyAssignment(p)) ||
        ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p) || ts.isJsxClosingElement(p) || ts.isBindingElement(p)
      const imp = imports.find((i) => i.local === n.text)
      if (!named && (imp || local.has(n.text))) {
        out.push({ name: !imp || imp.imported === 'default' ? n.text : imp.imported, line: lineOf(sf, n.getStart(sf)), importLine: imp ? lineOf(sf, imp.start) : null, importFrom: imp?.source ?? null, external: imp ? isExternal(imp.source, root) : false })
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

/** Every native tag a file writes in JSX, with its line. `<Trans.p>` is not one. */
export function rawTagsIn(ts, sf) {
  const out = []
  const visit = (n) => {
    // `<Button render={<button type="submit" />}>`: the kit part is used, and the native tag is only its render target
    const target = ts.isJsxSelfClosingElement(n) && ts.isJsxExpression(n.parent) && ts.isJsxAttribute(n.parent.parent) && n.parent.parent.name.getText(sf) === 'render'
    if (!target && (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && ts.isIdentifier(n.tagName) && /^[a-z]/.test(n.tagName.text)) out.push({ tag: n.tagName.text, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 })
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

/**
 * The native tag each component of a file returns as its root: `{ Button: ['button'] }`. A root named by a constant
 * (`const Comp = asChild ? Slot : 'button'`) gives the tags that constant can be. A root that is another component
 * gives nothing: this file does not say what that one draws.
 */
export function rootTagsIn(ts, sf) {
  const out = {}
  // the top-level part whose own function holds the return: a `.map((t) => <li/>)` inside TraceList returns no root of TraceList
  const owner = (n) => {
    let fn = n.parent
    while (fn && !ts.isFunctionLike(fn)) fn = fn.parent
    if (fn && ts.isFunctionDeclaration(fn)) return fn.name && ts.isSourceFile(fn.parent) ? fn.name.text : null
    let p = fn?.parent
    // forwardRef(fn), memo(forwardRef(fn)), (fn) as X
    while (p && (ts.isCallExpression(p) || ts.isParenthesizedExpression(p) || ts.isAsExpression(p))) p = p.parent
    return p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && ts.isSourceFile(p.parent.parent.parent) ? p.name.text : null
  }
  // `const button = (<button …/>); return button`: the root is the JSX that a const of the same block holds
  const held = (id) => {
    for (let p = id.parent; p; p = p.parent) {
      if (!ts.isBlock(p)) continue
      for (const st of p.statements) if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === id.text) return d.initializer
    }
    return undefined
  }
  const take = (expr, at) => {
    let e = expr
    while (e && ts.isParenthesizedExpression(e)) e = e.expression
    if (e && ts.isIdentifier(e)) e = held(e)
    while (e && ts.isParenthesizedExpression(e)) e = e.expression
    // Base UI: `return useRender({ defaultTagName: 'a', … })` draws an <a>
    if (e && ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'useRender' && e.arguments[0] && ts.isObjectLiteralExpression(e.arguments[0])) {
      const tag = e.arguments[0].properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText(sf) === 'defaultTagName' && ts.isStringLiteralLike(p.initializer))?.initializer.text
      const name = owner(at)
      if (tag && name && /^[A-Z]/.test(name)) out[name] = [...new Set([...(out[name] ?? []), tag])].sort()
      return
    }
    if (!e || !(ts.isJsxElement(e) || ts.isJsxSelfClosingElement(e))) return
    const tag = (ts.isJsxElement(e) ? e.openingElement : e).tagName
    if (!ts.isIdentifier(tag)) return
    const name = owner(at)
    if (!name || !/^[A-Z]/.test(name)) return
    // `const Comp = asChild ? Slot : 'a'` in this part's own body, not the first `Comp` of the file
    const own = /^[a-z]/.test(tag.text) ? null : held(tag)
    const tags = /^[a-z]/.test(tag.text) ? [tag.text] : (own ? valueOf(ts, sf, own) : valueOf(ts, sf, tag)).values.filter((v) => /^[a-z][a-z0-9]*$/.test(v))
    if (tags.length) out[name] = [...new Set([...(out[name] ?? []), ...tags])].sort()
  }
  const visit = (n) => {
    if (ts.isReturnStatement(n)) take(n.expression, n)
    if (ts.isArrowFunction(n) && !ts.isBlock(n.body)) take(n.body, n.body)
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

const WRAPS = new Set(['PropsWithChildren', 'Readonly'])
const FC = new Set(['FC', 'FunctionComponent', 'VFC'])

/**
 * The parts a file declares at its top level, each with the line of its name and its own props:
 * `{ Button: { line: 4, props: { variant: 2, size: 3 } } }`. A prop's line is the line of its name in a type this
 * file writes: an inline type, a local interface or type alias, through `&`, `|`, a local `extends`,
 * PropsWithChildren and Readonly. A props type from another file is not read, so `props` is null; an imported part
 * of an intersection is left out.
 */
export function componentsIn(ts, sf) {
  const local = new Map()
  for (const st of sf.statements) if ((ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) && !local.has(st.name.text)) local.set(st.name.text, st)
  const members = (node, out, seen) => {
    if (!node) return false
    if (ts.isParenthesizedTypeNode(node)) return members(node.type, out, seen)
    if (ts.isIntersectionTypeNode(node) || ts.isUnionTypeNode(node)) return node.types.map((t) => members(t, out, seen)).some(Boolean)
    const list = ts.isTypeLiteralNode(node) || ts.isInterfaceDeclaration(node) ? node.members : null
    if (list) {
      for (const m of list) if (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) && !(m.name.text in out)) out[m.name.text] = lineOf(sf, m.name.getStart(sf))
      for (const h of node.heritageClauses ?? []) for (const t of h.types) if (ts.isIdentifier(t.expression)) members(local.get(t.expression.text), out, seen)
      return true
    }
    if (ts.isTypeAliasDeclaration(node)) return members(node.type, out, seen)
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
      const name = node.typeName.text
      if (local.has(name)) { if (seen.has(name)) return false; seen.add(name); return members(local.get(name), out, seen) }
      if (WRAPS.has(name)) return (node.typeArguments ?? []).map((t) => members(t, out, seen)).some(Boolean)
    }
    return false
  }
  const fnOf = (e) => {
    while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e))) e = e.expression
    if (!e) return {}
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return { fn: e }
    // forwardRef<El, P>(fn), memo(fn), React.memo(forwardRef(fn))
    if (ts.isCallExpression(e)) { const inner = fnOf(e.arguments[0]); return { fn: inner.fn, type: inner.type ?? e.typeArguments?.[1] } }
    return {}
  }
  const propsOf = (fn, type) => {
    const t = fn?.parameters?.[0]?.type ?? type
    if (!t) return null
    const out = {}
    return members(t, out, new Set()) ? out : null
  }
  // jsx: a function or class whose body writes JSX, so a part that is not exported is still a component (a const
  // table or a helper that returns a string is not)
  const hasJsx = (n) => !!n && (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n) || !!ts.forEachChild(n, hasJsx))
  const parts = {}
  const add = (nameNode, fn, type, body = fn) => { if (/^[A-Z]/.test(nameNode.text) && !(nameNode.text in parts)) parts[nameNode.text] = { line: lineOf(sf, nameNode.getStart(sf)), props: propsOf(fn, type), jsx: hasJsx(body) } }
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) add(st.name, ts.isFunctionDeclaration(st) ? st : null, undefined, st)
    if (!ts.isVariableStatement(st)) continue
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name)) continue
      const ann = d.type && ts.isTypeReferenceNode(d.type) ? d.type : null
      const fcType = ann && FC.has((ts.isQualifiedName(ann.typeName) ? ann.typeName.right : ann.typeName).text) ? ann.typeArguments?.[0] : undefined
      const { fn, type } = fnOf(d.initializer)
      add(d.name, fn, fcType ?? type)
    }
  }
  return parts
}

/** Every class string in a file, on any tag or in a class helper: what the runtime pass joins with. */
export function classesIn(ts, sf) {
  const out = { values: [], patterns: [], unknown: 0 }
  const take = (r) => { out.values.push(...r.values); out.patterns.push(...r.patterns); out.unknown += r.unknown }
  const visit = (n) => {
    if (ts.isJsxAttribute(n) && /^class(name)?$/i.test(n.name.getText(sf)) && n.initializer) {
      take(ts.isStringLiteral(n.initializer) ? { values: [n.initializer.text], patterns: [], unknown: 0 } : valueOf(ts, sf, n.initializer.expression))
      return
    }
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && HELPERS.has(n.expression.text)) { take(valueOf(ts, sf, n)); return }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

/** Every module this file reaches: import, export from, require and a dynamic import(), which `next/dynamic` uses. */
export function specifiersIn(ts, sf) {
  const out = new Set()
  const visit = (n) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && !n.importClause?.isTypeOnly && !n.isTypeOnly) out.add(n.moduleSpecifier.text)
    if (ts.isCallExpression(n) && n.arguments.length && ts.isStringLiteralLike(n.arguments[0]) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) out.add(n.arguments[0].text)
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return [...out]
}

const SKIP = new Set(['node_modules', 'dist', 'build', 'storybook-static', '.next', 'coverage', '.git', '.turbo'])
const SOURCE = /\.(tsx?|jsx?|mjs|astro)$/
export const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (SKIP.has(e.name) ? [] : walk(join(dir, e.name))) : e.isFile() && SOURCE.test(e.name) ? [join(dir, e.name)] : []))
const FILE_SCOPE = join(dirname(fileURLToPath(import.meta.url)), 'file_scope.py')
// importers read .svelte and .vue files too: their <script> blocks are TypeScript, as an .astro frontmatter is
const SFC = /\.(svelte|vue)$/
const walkSfc = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (SKIP.has(e.name) ? [] : walkSfc(join(dir, e.name))) : e.isFile() && (SOURCE.test(e.name) || SFC.test(e.name)) ? [join(dir, e.name)] : []))
/** The <script> blocks of a .svelte or .vue file, joined: the TypeScript a component imports with. */
export const sfcScript = (text) => [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n')

/** path → scope (file_scope.py, one call for the whole list), or null when Python or file_scope.py cannot run. */
export function scopesOf(root, paths) {
  const run = spawnSync('python3', ['-I', FILE_SCOPE, 'scope', root], { input: paths.join('\n'), encoding: 'utf8' })
  if (run.status !== 0) return null
  return new Map(run.stdout.split('\n').filter(Boolean).map((l) => l.split('\t').slice(0, 2)))
}
const noExt = (p) => p.replace(/\.[a-z]+$/, '').replace(/\/index$/, '')

/**
 * Who imports each component, by resolving the import and not by matching its last word (I1, I28). A specifier
 * the config cannot resolve (a Vite alias with no tsconfig path) falls back to its tail, because a false "dead"
 * costs more than a loose match. An `.astro` file's frontmatter is TypeScript; its template is not read. A `.svelte` or
 * `.vue` file's <script> blocks are TypeScript too; a SvelteKit `$lib/` specifier resolves by its tail, as `@/` does.
 */
function importers(root, dirs, components) {
  const ts = loadParser(root)
  if (!ts) return null
  const configPath = ts.findConfigFile(root, ts.sys.fileExists)
  const parsed = configPath ? ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config ?? {}, ts.sys, dirname(configPath)).options : {}
  const options = { allowJs: true, jsx: ts.JsxEmit.Preserve, ...parsed, moduleResolution: parsed.moduleResolution ?? ts.ModuleResolutionKind.Bundler ?? ts.ModuleResolutionKind.Node10, module: parsed.module ?? ts.ModuleKind.ESNext }
  const real = (p) => { try { return realpathSync(resolve(root, p)) } catch { return resolve(root, p) } }
  const wanted = new Map(components.map((c) => [real(c), new Set()]))
  const tails = [...wanted.keys()].map((p) => [noExt(p), p])
  // a story or a test that imports a part does not make it live: the one scope rule, not a name regex here
  const found = dirs.flatMap((d) => (existsSync(resolve(root, d)) ? walkSfc(resolve(root, d)) : []))
  const scope = scopesOf(root, found.map((f) => relative(root, f)))
  if (!scope) return null
  for (const file of found.filter((f) => !['story', 'test'].includes(scope.get(relative(root, f))))) {
    const self = real(file)
    let text = readFileSync(file, 'utf8')
    if (file.endsWith('.astro')) text = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? ''
    else if (SFC.test(file)) text = sfcScript(text)
    const sf = ts.createSourceFile(file.replace(/\.(astro|svelte|vue)$/, '.ts'), text, ts.ScriptTarget.Latest, true)
    for (const spec of specifiersIn(ts, sf)) {
      const hit = ts.resolveModuleName(spec, self, options, ts.sys).resolvedModule
      if (hit) {
        const target = real(hit.resolvedFileName)
        if (target !== self) wanted.get(target)?.add(self)
        continue
      }
      if (/\.(astro|svelte|vue)$/.test(spec) && spec.startsWith('.')) { const t = real(join(dirname(self), spec)); if (t !== self) wanted.get(t)?.add(self); continue }
      if (spec.startsWith('.') || isExternal(spec, root) || !/^(?:[@~#]|\$lib)\//.test(spec)) continue
      const tail = `/${noExt(spec.replace(/^(?:[@~#]|\$lib)\//, ''))}`
      for (const [path, full] of tails) if (path.endsWith(tail) && full !== self) wanted.get(full).add(self)
    }
  }
  return { parser: `typescript ${ts.version}`, counts: components.map((c) => [c, wanted.get(real(c)).size]) }
}

/**
 * An .astro part is its whole file, named by the file: `{ Legal: { line: null, props: { title: 3, locale: 5 } } }`.
 * Its props are the frontmatter's `Props` type (Astro's convention), read as a parameter type so componentsIn's rules
 * apply; a line is the file's line (the frontmatter starts on line 2). No `Props` type: props null. jsx is false, so
 * the part is never registered twice. limit: `Astro.props as {…}` with no Props type is not read.
 */
export function astroPart(ts, file, text) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]
  if (fm == null) return null
  const sf = ts.createSourceFile('front.ts', `${fm}\nfunction AstroPart(p: Props) {}`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  if (sf.parseDiagnostics?.length) return null
  const props = componentsIn(ts, sf).AstroPart?.props ?? null
  const name = file.split('/').at(-1).replace(/\.astro$/, '')
  return { [name]: { line: null, props: props && Object.fromEntries(Object.entries(props).map(([p, l]) => [p, l + 1])), jsx: false } }
}

// An Astro directive tells Astro how to render; it is not a prop (the regex path in extract-component-usage.sh skips it too)
const DIRECTIVE = /^(client|server|transition|set|is|define):/
const IGNORED_ROOT = new Set(['style', 'script'])

/**
 * An .astro file read through the project's Astro compiler (`parse` from loadAstro): the same facts usage() gives a
 * .tsx file. `sites` are renders of a part (`<Hero title="x" />`, in the template or inside a `{…}` expression), named
 * through the frontmatter imports as jsxSites names them; `raw` is every native tag with its line; `roots` is the file's
 * part (named by the file) and the one native element its template draws at the top, if it draws exactly one;
 * `values` are frontmatter value uses (`const Tag = cond ? A : B`); `classes` the class strings. A commented-out render
 * is a comment node, so it is no site. The frontmatter is read with `ts` (or `oxc`); with neither, null. A frontmatter
 * line is the file's line: the compiler's frontmatter text starts right after the first `---`.
 */
export function astroFile({ ts, oxc }, parse, file, text, root) {
  const { ast } = parse(text, { position: true })
  const fm = ast.children?.find((n) => n.type === 'frontmatter')?.value ?? ''
  let imports, top, sf, values = []
  if (ts) {
    sf = ts.createSourceFile('front.ts', fm, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    imports = importsIn(ts, sf).filter((i) => !i.type).map((i) => ({ ...i, line: lineOf(sf, i.start) }))
    top = new Set(sf.statements.flatMap((st) => (ts.isVariableStatement(st) ? st.declarationList.declarations.filter((d) => ts.isIdentifier(d.name)).map((d) => d.name.text) : (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name ? [st.name.text] : [])))
    values = valueUsesIn(ts, sf, root)
  } else if (oxc) {
    const r = oxc.parseSync('front.ts', fm)
    if (r.errors?.length) return null
    imports = oxcImports(r, fm)
    top = oxcTop(r.program)
  } else return null
  // an attribute's value: through the frontmatter, so `size={SIZE}` reads the const SIZE holds (TS only)
  const valueOfAttr = (code) => {
    if (!ts) return { values: [], patterns: [], unknown: 1 }
    const e = ts.createSourceFile('attr.ts', `${fm}\n;(${code})`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    if (e.parseDiagnostics?.length) return { values: [], patterns: [], unknown: 1 }
    const v = valueOf(ts, e, e.statements.at(-1)?.expression)
    return v.unknown ? { values: [], patterns: [], unknown: 1 } : v
  }
  const sites = [], raw = [], classes = { values: [], patterns: [], unknown: 0 }
  const visit = (n) => {
    const line = n.position?.start?.line
    if (n.type === 'element' && /^[a-z]/.test(n.name) && line) raw.push({ tag: n.name, line })
    for (const a of n.attributes ?? []) {
      if (!/^class(:list)?$/.test(a.name)) continue
      const v = a.kind === 'quoted' ? { values: [a.value], patterns: [], unknown: 0 } : a.kind === 'expression' ? valueOfAttr(a.value) : { values: [], patterns: [], unknown: 1 }
      classes.values.push(...v.values); classes.patterns.push(...v.patterns); classes.unknown += v.unknown
    }
    if (n.type === 'component' && line) {
      const parts = n.name.split('.')
      const imp = imports.find((i) => i.local === parts[0])
      const name = parts.length > 1 ? (imp?.imported === '*' ? parts.at(-1) : parts.join('.')) : !imp || imp.imported === 'default' ? parts[0] : imp.imported
      const attrs = []
      let spreads = 0
      for (const a of n.attributes ?? []) {
        if (a.kind === 'spread') { spreads++; continue }
        if (DIRECTIVE.test(a.name)) continue
        const value = a.kind === 'empty' ? { values: [], patterns: [], unknown: 0, bare: true }
          : a.kind === 'quoted' ? { values: [a.value], patterns: [], unknown: 0 }
            : valueOfAttr(a.kind === 'template-literal' ? `\`${a.value}\`` : a.kind === 'shorthand' ? a.name : a.value)
        attrs.push({ name: a.name, ...value })
      }
      // nested content passes `children`: anything but white space or a comment
      if (!attrs.some((a) => a.name === 'children') && (n.children ?? []).some((c) => !(c.type === 'text' && !c.value.trim()) && c.type !== 'comment')) attrs.push({ name: 'children', values: [], patterns: [], unknown: 0, nested: true })
      // a name neither imported nor declared at the top of the frontmatter is a local value (`{tabs.map(({ icon: Icon }) => <Icon />)}`)
      const bound = !imp && !top.has(parts[0])
      sites.push({ name, line, importLine: imp ? imp.line : null, importFrom: imp?.source ?? null, external: imp ? isExternal(imp.source, root) : false, spreads, attrs, ...(bound ? { bound: true } : {}) })
    }
    for (const c of n.children ?? []) visit(c)
  }
  visit(ast)
  const drawn = (ast.children ?? []).filter((c) => !['frontmatter', 'comment', 'doctype'].includes(c.type) && !(c.type === 'text' && !c.value.trim()) && !(c.type === 'element' && IGNORED_ROOT.has(c.name)))
  const part = file.split('/').at(-1).replace(/\.astro$/, '')
  const roots = drawn.length === 1 && drawn[0].type === 'element' && /^[A-Z]/.test(part) ? { [part]: [drawn[0].name] } : {}
  return { sites, raw, roots, values, classes }
}

// ── oxc-parser path (TypeScript 7 fallback): ESTree with UTF-16 offsets, read with the least the usage report needs ──
const oxcKids = (n) => Object.entries(n).flatMap(([k, v]) => (k === 'parent' ? [] : Array.isArray(v) ? v.filter((x) => x && typeof x.type === 'string') : v && typeof v === 'object' && typeof v.type === 'string' ? [v] : []))
const oxcWalk = (n, f, parent = null) => { n.parent = parent; f(n); for (const c of oxcKids(n)) oxcWalk(c, f, n) }
const oxcLine = (text) => { const starts = [0]; for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1); return (at) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= at) lo = mid; else hi = mid - 1 } return lo + 1 } }
function oxcImports(r, text) {
  const line = oxcLine(text)
  return (r.module?.staticImports ?? []).flatMap((s) => s.entries.filter((e) => !e.isType).map((e) => ({
    source: s.moduleRequest.value, local: e.localName.value, imported: e.importName.kind === 'Default' ? 'default' : e.importName.kind === 'NamespaceObject' ? '*' : e.importName.name, line: line(s.start),
  })))
}
const oxcDecl = (st) => (st.type === 'ExportNamedDeclaration' || st.type === 'ExportDefaultDeclaration') && st.declaration ? st.declaration : st
const oxcTop = (program) => new Set(program.body.map(oxcDecl).flatMap((d) => (d.type === 'VariableDeclaration' ? d.declarations.filter((x) => x.id.type === 'Identifier').map((x) => x.id.name) : d.id?.name ? [d.id.name] : [])))
const unwrap = (e) => { while (e && ['ParenthesizedExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'].includes(e.type)) e = e.expression; return e }
const oxcHasJsx = (n) => { let found = false; if (n) oxcWalk(n, (x) => { if (x.type === 'JSXElement' || x.type === 'JSXFragment') found = true }, n.parent); return found }

/** One .tsx/.jsx file on the oxc path: the same keys usage() writes from the TS tree, or null when it does not parse. */
export function oxcFile(oxc, text, file, root) {
  const r = oxc.parseSync(file, text)
  if (r.errors?.length) return null
  const line = oxcLine(text)
  const imports = oxcImports(r, text)
  const top = oxcTop(r.program)
  const src = (n) => text.slice(n.start, n.end)
  const sites = [], raw = [], roots = {}, parts = {}
  // the top-level part whose own function holds a node, as rootTagsIn finds it
  const owner = (n) => {
    let fn = n.parent
    while (fn && !['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(fn.type)) fn = fn.parent
    if (!fn) return null
    const atTop = (d) => d?.parent?.type === 'Program' || (d?.parent?.type?.startsWith('Export') && d.parent.parent?.type === 'Program')
    if (fn.type === 'FunctionDeclaration') return atTop(fn) ? fn.id?.name ?? null : null
    let p = fn.parent
    while (p && ['CallExpression', 'ParenthesizedExpression', 'TSAsExpression'].includes(p.type)) p = p.parent
    return p?.type === 'VariableDeclarator' && p.id.type === 'Identifier' && atTop(p.parent) ? p.id.name : null
  }
  const takeRoot = (expr) => {
    const e = unwrap(expr)
    if (e?.type !== 'JSXElement' || e.openingElement.name.type !== 'JSXIdentifier' || !/^[a-z]/.test(e.openingElement.name.name)) return
    const name = owner(e)
    if (name && /^[A-Z]/.test(name)) roots[name] = [...new Set([...(roots[name] ?? []), e.openingElement.name.name])].sort()
  }
  oxcWalk(r.program, () => {}) // parent links first: a return's owner is read through nodes the walk has not reached yet
  oxcWalk(r.program, (n) => {
    if (n.type === 'ReturnStatement') takeRoot(n.argument)
    if (n.type === 'ArrowFunctionExpression' && n.body?.type !== 'BlockStatement') takeRoot(n.body)
    if (n.type !== 'JSXOpeningElement') return
    const tag = src(n.name)
    const el = n.parent
    if (n.name.type === 'JSXIdentifier' && /^[a-z]/.test(tag)) {
      // `<Button render={<button />}>`: the native tag is only the render target
      const target = n.selfClosing && el.parent?.type === 'JSXExpressionContainer' && el.parent.parent?.type === 'JSXAttribute' && src(el.parent.parent.name) === 'render'
      if (!target) raw.push({ tag, line: line(n.start) })
      return
    }
    const ps = tag.split('.')
    const imp = imports.find((i) => i.local === ps[0])
    const name = ps.length > 1 ? (imp?.imported === '*' ? ps.at(-1) : ps.join('.')) : !imp || imp.imported === 'default' ? ps[0] : imp.imported
    if (!/^[A-Z]/.test(name)) return
    const attrs = []
    let spreads = 0
    for (const a of n.attributes) {
      if (a.type === 'JSXSpreadAttribute') { spreads++; continue }
      const v = a.value, x = v?.type === 'JSXExpressionContainer' ? v.expression : v
      const lit = x?.type === 'Literal' && ['string', 'number', 'boolean'].includes(typeof x.value)
      attrs.push({ name: src(a.name), ...(!v ? { values: [], patterns: [], unknown: 0, bare: true } : lit ? { values: [String(x.value)], patterns: [], unknown: 0 } : { values: [], patterns: [], unknown: 1 }) })
    }
    if (!attrs.some((a) => a.name === 'children') && (el.children ?? []).some((c) => !(c.type === 'JSXText' && !c.value.trim()) && !(c.type === 'JSXExpressionContainer' && c.expression.type === 'JSXEmptyExpression'))) attrs.push({ name: 'children', values: [], patterns: [], unknown: 0, nested: true })
    sites.push({ name, line: line(n.start), importLine: imp ? imp.line : null, importFrom: imp?.source ?? null, external: imp ? isExternal(imp.source, root) : false, spreads, attrs, ...(!imp && !top.has(ps[0]) ? { bound: true } : {}) })
  })
  // the parts a file declares at its top level: a line and whether its body writes JSX; props are not read here (null)
  const fnOf = (e) => { e = unwrap(e); return !e ? null : ['ArrowFunctionExpression', 'FunctionExpression'].includes(e.type) ? e : e.type === 'CallExpression' ? fnOf(e.arguments[0]) : null }
  for (const st of r.program.body.map(oxcDecl)) {
    const add = (id, body) => { if (id && /^[A-Z]/.test(id.name) && !(id.name in parts)) parts[id.name] = { line: line(id.start), props: null, jsx: oxcHasJsx(body) } }
    if (st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') add(st.id, st)
    if (st.type === 'VariableDeclaration') for (const d of st.declarations) if (d.id.type === 'Identifier') add(d.id, fnOf(d.init))
  }
  return { sites, raw, roots, parts }
}

function usage(root, list) {
  const l = loaders(root)
  const astro = loadAstro(root)
  // the astro: line too, or an untrusted Astro project's props and raw-tags facts lose why its templates were read by regex
  if (!l.ts && !l.oxc) return { parser: null, files: {}, limits: [l.why, ...astroLimits(list, astro, 0)] }
  if (!l.ts) return oxcUsage(root, list, l, astro)
  const ts = l.ts
  const files = {}
  const raw = {}
  const roots = {}
  const parts = {}
  const values = {}
  const classes = { values: {}, patterns: {}, unknown: 0 }
  const tally = (into, word) => { into[word] = (into[word] ?? 0) + 1 }
  let astroFailed = 0
  for (const file of list) {
    if (file.endsWith('.astro')) {
      let text
      try { text = readFileSync(resolve(root, file), 'utf8') } catch { continue }
      try { const p = astroPart(ts, file, text); if (p) parts[file] = p } catch { /* unreadable: no props */ }
      if (!astro.parse) continue
      try {
        const a = astroFile({ ts }, astro.parse, file, text, root)
        if (!a) { astroFailed++; continue }
        files[file] = a.sites; values[file] = a.values; raw[file] = a.raw; roots[file] = a.roots
        a.classes.values.forEach((v) => tally(classes.values, v))
        a.classes.patterns.forEach((v) => tally(classes.patterns, v))
        classes.unknown += a.classes.unknown

      } catch { astroFailed++ /* the compiler threw: this file stays on the regex path */ }
      continue
    }
    if (!/\.[jt]sx$/.test(file)) continue
    try {
      const sf = parseFile(ts, readFileSync(resolve(root, file), 'utf8'), file)
      if (!sf) continue
      files[file] = jsxSites(ts, sf, root)
      values[file] = valueUsesIn(ts, sf, root)
      raw[file] = rawTagsIn(ts, sf)
      roots[file] = rootTagsIn(ts, sf)
      parts[file] = componentsIn(ts, sf)
      const found = classesIn(ts, sf)
      found.values.forEach((v) => tally(classes.values, v))
      found.patterns.forEach((v) => tally(classes.patterns, v))
      classes.unknown += found.unknown
    } catch { /* an unreadable file stays on the regex path */ }
  }
  return { parser: l.parser, astro: astro.compiler, files, values, classes, raw, roots, parts, limits: [l.why, ...astroLimits(list, astro, astroFailed)] }
}

const astroLimits = (list, astro, failed) => !list.some((f) => f.endsWith('.astro')) ? [] : [astro.why, ...(failed ? [`astro: ${failed} .astro file(s) did not parse with the compiler, or their frontmatter does not parse, so they are read by regex.`] : [])]

/** usage() on the oxc path: sites, raw tags, root tags and parts; no props types, classes or value uses. */
function oxcUsage(root, list, l, astro) {
  const files = {}, raw = {}, roots = {}, parts = {}
  let astroFailed = 0
  for (const file of list) {
    let text
    try { text = readFileSync(resolve(root, file), 'utf8') } catch { continue }
    try {
      if (file.endsWith('.astro')) {
        if (!astro.parse) continue
        const a = astroFile({ oxc: l.oxc }, astro.parse, file, text, root)
        if (!a) { astroFailed++; continue }
        files[file] = a.sites; raw[file] = a.raw; roots[file] = a.roots
        continue
      }
      if (!/\.[jt]sx$/.test(file)) continue
      const o = oxcFile(l.oxc, text, file, root)
      if (!o) continue
      files[file] = o.sites; raw[file] = o.raw; roots[file] = o.roots; parts[file] = o.parts
    } catch { if (file.endsWith('.astro')) astroFailed++ /* else an unreadable file stays on the regex path */ }
  }
  return { parser: l.parser, astro: astro.compiler, files, raw, roots, parts, limits: [l.why, ...astroLimits(list, astro, astroFailed)] }
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  const [verb, root, ...dirs] = process.argv.slice(2)
  if (!['usage', 'importers'].includes(verb) || !root) { console.log('usage: node parse.mjs usage <root> | importers <root> <dir>…'); process.exit(verb === '--help' || verb === '-h' ? 0 : 2) }
  const input = readFileSync(0, 'utf8')
  if (verb === 'usage') console.log(JSON.stringify(usage(resolve(root), JSON.parse(input))))
  else {
    const out = importers(resolve(root), dirs, input.split('\n').filter(Boolean))
    if (!out) process.exit(3)
    for (const [file, n] of out.counts) console.log(`${file}\t${n}`)
  }
}
