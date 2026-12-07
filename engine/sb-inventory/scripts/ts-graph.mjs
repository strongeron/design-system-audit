// ts-graph.mjs — the reference graph from the project's own TypeScript checker.
//
//   node ts-graph.mjs <root> [--out <file>]     reads a JSON list of files (relative to <root>) on stdin
//
// Prints (or writes) `{parser, files, configs, program_ms, edges, roots, reads, template_imports, limits}`. An edge is
// `{from: file#Name, to: file#Name, kind, role?, at: {file, line}}`: the top-level declaration that holds a reference,
// and the top-level declaration the checker resolves it to (`getSymbolAtLocation` + `getAliasedSymbol`), so a renamed
// import, a barrel, `export { A as B } from`, a namespace member and `import().then(m => m.X)` all land on the file
// that declares the part. `Name` is the declared name, `default` for an anonymous default export, `<module>` for
// top-level code. Only files in the list are nodes; a package is no node.
// Kinds: `tag` (a JSX tag), `dynamic` (an import(), with or without `.then(m => m.X)`), `glob` (an `import.meta.glob`
// file's default export), `value` (any other value use; `role` says where: map, prop, arg, array, alias, return,
// other), `static` (`X.Y = Z` at the top level: Z is a static of X), `export` (a library entry's export).
// A reference that only tests or reads (`!REG[id]`, `id in REG`, `===`, `typeof`, an assignment target, a value whose
// type is a string, number or boolean, a destructured name never called or written as a tag) is no edge: `reads`
// counts them. A template-literal import() is not expanded (D6): `template_imports` lists them.
// Roots: `entry` (a file that mounts the app: react-dom createRoot / hydrateRoot / render, or @inertiajs
// createInertiaApp) and `library` (a package.json exports/main/source path that is a listed file).
// Loads the project's typescript only through parse.mjs (trust list, SECURITY.md). No parser: exit 3, nothing written.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadParser } from './parse.mjs'

const MOUNTS = new Map([['createRoot', /\/node_modules\/(@types\/)?react-dom\//], ['hydrateRoot', /\/node_modules\/(@types\/)?react-dom\//], ['render', /\/node_modules\/(@types\/)?react-dom\//], ['createInertiaApp', /\/node_modules\/@inertiajs\//]])
const posix = (p) => p.split(sep).join('/')

/** The compiler options for one tsconfig; a solution config (`files: []` + references) takes the reference that lists `files`. */
function optionsFor(ts, configPath, wanted) {
  const read = (p) => ts.parseJsonConfigFileContent(ts.readConfigFile(p, ts.sys.readFile).config ?? {}, ts.sys, dirname(p), undefined, p)
  const top = read(configPath)
  let opts = top.options
  if (!top.fileNames.some((f) => wanted.has(resolve(f))) && top.projectReferences?.length) {
    for (const ref of top.projectReferences) {
      const p = ts.resolveProjectReferencePath(ref)
      if (!existsSync(p)) continue
      const sub = read(p)
      if (sub.fileNames.some((f) => wanted.has(resolve(f)))) {
        // a reference with no paths keeps the solution's (react-vite: `@/*` sits in tsconfig.json, not tsconfig.app.json)
        opts = sub.options.paths ? sub.options : { ...sub.options, paths: top.options.paths, baseUrl: top.options.baseUrl, pathsBasePath: top.options.pathsBasePath }
        break
      }
    }
  }
  return { ...opts, noEmit: true, allowJs: true, skipLibCheck: true, types: [], jsx: opts.jsx ?? ts.JsxEmit.Preserve }
}

export function buildGraph(ts, root, list) {
  const absRoot = realpathSync(root)
  const rel = (f) => posix(relative(absRoot, f))
  const files = list.filter((f) => /\.(tsx?|jsx?|mjs|cjs)$/.test(f) && !/\.d\.ts$/.test(f)).map((f) => resolve(absRoot, f)).filter((f) => existsSync(f))
  const inList = new Set(files)
  // group the files by their nearest tsconfig.json (adonis: inertia/tsconfig.json, not the server's)
  const groups = new Map()
  const near = new Map()
  for (const f of files) {
    const d = dirname(f)
    if (!near.has(d)) near.set(d, ts.findConfigFile(d, ts.sys.fileExists) ?? null)
    const c = near.get(d)
    if (!groups.has(c)) groups.set(c, [])
    groups.get(c).push(f)
  }
  const edges = []
  const seen = new Set()
  const roots = []
  const templates = []
  let reads = 0
  let ms = 0
  const configs = []
  for (const [configPath, group] of groups) {
    configs.push(configPath ? rel(configPath) : null)
    const options = configPath ? optionsFor(ts, configPath, new Set(group)) : { noEmit: true, allowJs: true, skipLibCheck: true, types: [], jsx: ts.JsxEmit.Preserve }
    const t0 = Date.now()
    const mine = new Set(group)
    const program = ts.createProgram(group, options)
    const checker = program.getTypeChecker()
    ms += Date.now() - t0
    const add = (from, to, kind, n, extra = {}) => {
      if (!to || (from === to && kind !== 'tag')) return                 // a part that renders itself (a tree branch) keeps its tag
      const sf = n.getSourceFile()
      const at = { file: rel(sf.fileName), line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 }
      const key = `${from}|${to}|${kind}|${at.file}:${at.line}`
      if (seen.has(key)) return
      seen.add(key)
      edges.push({ from, to, kind, ...extra, at })
    }
    const topOf = (n) => { let t = n; while (t.parent && !ts.isSourceFile(t.parent)) t = t.parent; return t }
    /** The node id of a declaration: only a top-level one in a listed file; a local, a parameter or a package is null. */
    const declId = (d) => {
      if (!d) return null
      const sf = d.getSourceFile()
      if (!inList.has(resolve(sf.fileName))) return null
      if (ts.isSourceFile(d)) return null
      const top = topOf(d)
      const f = rel(sf.fileName)
      if (ts.isVariableStatement(top) && ts.isVariableDeclaration(d) && d.parent?.parent === top && ts.isIdentifier(d.name)) return `${f}#${d.name.text}`
      if ((ts.isFunctionDeclaration(top) || ts.isClassDeclaration(top)) && d === top) return `${f}#${top.name ? top.name.text : 'default'}`
      if (ts.isExportAssignment(top) && d === top) return `${f}#default`
      return null
    }
    /** The declaration a reference names: through an alias, a shorthand, and a static (`Card.Actions = Actions`). */
    const unalias = (s) => { if (s && s.flags & ts.SymbolFlags.Alias) { try { return checker.getAliasedSymbol(s) } catch { return null } } return s }
    const declOf = (s) => s?.valueDeclaration ?? s?.declarations?.[0] ?? null
    const resolveSym = (node) => {
      const s = unalias(checker.getSymbolAtLocation(node))
      if (!s) return null
      let d = declOf(s)
      for (let i = 0; d && i < 4; i++) {
        let rhs = null
        if (ts.isPropertyAccessExpression(d) && ts.isBinaryExpression(d.parent) && d.parent.left === d) rhs = d.parent.right
        else if (ts.isPropertyAssignment(d) && ts.isIdentifier(d.initializer)) rhs = d.initializer
        // `{ Input }` in a map: the import or the declaration the shorthand names (grafana index.ts LegacyForms)
        else if (ts.isShorthandPropertyAssignment(d)) { d = declOf(unalias(checker.getShorthandAssignmentValueSymbol(d))); continue }
        if (!rhs || !ts.isIdentifier(rhs)) break
        d = declOf(unalias(checker.getSymbolAtLocation(rhs)))
      }
      return d
    }
    /** The owner of a reference: its top-level declaration; `X.Y = Z` at the top level is X's static; else `<module>`. */
    const ownerOf = (n) => {
      const top = topOf(n)
      const f = rel(n.getSourceFile().fileName)
      if (ts.isVariableStatement(top)) {
        const vd = top.declarationList.declarations.find((v) => n.pos >= v.pos && n.end <= v.end)
        if (vd && ts.isIdentifier(vd.name)) return { id: `${f}#${vd.name.text}` }
      }
      if (ts.isFunctionDeclaration(top) || ts.isClassDeclaration(top)) return { id: `${f}#${top.name ? top.name.text : 'default'}` }
      if (ts.isExportAssignment(top)) return { id: `${f}#default` }
      if (ts.isExpressionStatement(top) && ts.isBinaryExpression(top.expression) && top.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(top.expression.left) && ts.isIdentifier(top.expression.left.expression)) {
        const d = resolveSym(top.expression.left.expression)
        const id = declId(d)
        if (id) return { id, static: n.pos >= top.expression.right.pos }
      }
      return { id: `${f}#<module>` }
    }
    const inType = (n) => {
      for (let p = n.parent; p; p = p.parent) {
        if (ts.isTypeNode(p) || ts.isTypeAliasDeclaration(p) || ts.isInterfaceDeclaration(p) || (ts.isHeritageClause(p) && p.token === ts.SyntaxKind.ImplementsKeyword)) return true
        if (ts.isStatement(p)) return false
      }
      return false
    }
    const PRIMITIVE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.VoidLike
      | ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.EnumLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Never
    const primitive = (t) => t && (t.isUnion?.() ? t.types.every(primitive) : !!(t.flags & PRIMITIVE))
    const fnBody = (n) => { for (let p = n.parent; p; p = p.parent) if (ts.isFunctionLike(p) || ts.isSourceFile(p)) return p; return n.getSourceFile() }
    /** A destructured name that is then called or written as a tag in the same function draws what it took out. */
    const drawsAny = (pattern) => {
      const syms = pattern.elements.map((e) => ts.isIdentifier(e.name) && checker.getSymbolAtLocation(e.name)).filter(Boolean)
      if (!syms.length) return true
      let hit = false
      const visit = (x) => {
        if (hit) return
        if (ts.isIdentifier(x) && syms.includes(checker.getSymbolAtLocation(x))) {
          const p = x.parent
          if ((ts.isCallExpression(p) && p.expression === x) || ((ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p)) && p.tagName === x)) hit = true
        }
        ts.forEachChild(x, visit)
      }
      visit(fnBody(pattern))
      return hit
    }
    /** Whether a reference only tests or reads its target, so nothing it names is drawn (ProvenancePanel). */
    const onlyReads = (id) => {
      let e = ts.isPropertyAccessExpression(id.parent) && id.parent.name === id ? id.parent : id
      for (;;) {
        const p = e.parent
        if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === e) e = p
        else if (ts.isCallExpression(p) && p.expression === e) e = p
        else if (ts.isNonNullExpression(p) || ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression?.(p) || ts.isAwaitExpression(p)) e = p
        else break
      }
      const p = e.parent
      if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) return true
      if (ts.isTypeOfExpression(p) || ts.isVoidExpression(p) || ts.isDeleteExpression(p)) return true
      if (ts.isBinaryExpression(p)) {
        const op = p.operatorToken.kind
        const K = ts.SyntaxKind
        if ([K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken, K.InstanceOfKeyword, K.InKeyword].includes(op)) return true
        if (op === K.AmpersandAmpersandToken && p.left === e) return true
        if (op === K.EqualsToken && p.left === e && e !== id) return true          // `X.displayName = …` writes, draws nothing
      }
      if ((ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) && p.expression === e) return true
      if (ts.isConditionalExpression(p) && p.condition === e) return true
      if (ts.isCallExpression(p) && p.expression.getText() === 'Object.keys') return true
      if (ts.isVariableDeclaration(p) && p.initializer === e && ts.isObjectBindingPattern(p.name)) return !drawsAny(p.name)
      try { return primitive(checker.getTypeAtLocation(e)) } catch { return false }
    }
    const roleOf = (id) => {
      let e = ts.isPropertyAccessExpression(id.parent) && id.parent.name === id ? id.parent : id
      // `VIEWS[id]` and `NS.Part` are the value; their place is where the whole access sits
      while ((ts.isElementAccessExpression(e.parent) || ts.isPropertyAccessExpression(e.parent)) && e.parent.expression === e) e = e.parent
      let q = e.parent
      while (ts.isParenthesizedExpression(q) || ts.isAsExpression(q) || ts.isNonNullExpression(q)) { e = q; q = q.parent }
      if (ts.isPropertyAssignment(q) || ts.isShorthandPropertyAssignment(q)) return 'map'
      if (ts.isJsxExpression(q) && ts.isJsxAttribute(q.parent)) return 'prop'
      if (ts.isCallExpression(q) && q.expression !== e) return 'arg'
      if (ts.isArrayLiteralExpression(q)) return 'array'
      if (ts.isVariableDeclaration(q)) return 'alias'
      if (ts.isReturnStatement(q) || ts.isArrowFunction(q)) return 'return'
      return 'other'
    }
    /** The export a module hands out as `default`, as a node id. */
    const defaultOf = (moduleSym) => {
      const def = moduleSym && checker.getExportsOfModule(moduleSym).find((e) => e.escapedName === 'default')
      let t = def
      if (t && t.flags & ts.SymbolFlags.Alias) { try { t = checker.getAliasedSymbol(t) } catch { t = null } }
      return declId(t?.valueDeclaration ?? t?.declarations?.[0])
    }
    const isImportCall = (n) => ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword
    const inImport = (id) => {
      for (let q = id; q && !ts.isStatement(q); q = q.parent) {
        if (isImportCall(q)) return true
        if (ts.isArrowFunction(q) || ts.isFunctionExpression(q)) {
          const c = q.parent
          return ts.isCallExpression(c) && ts.isPropertyAccessExpression(c.expression) && c.expression.name.text === 'then' && isImportCall(c.expression.expression)
        }
      }
      return false
    }
    /** `import('./x').then((m) => m.X)` picks a name, so no default edge; a bare import() or `({ default: m.default })` loads the default. */
    const picksName = (call) => {
      const p = call.parent
      if (!(ts.isPropertyAccessExpression(p) && p.name.text === 'then' && ts.isCallExpression(p.parent) && p.parent.arguments.length)) return false
      const cb = p.parent.arguments[0]
      const param = (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters[0] && ts.isIdentifier(cb.parameters[0].name) ? cb.parameters[0].name.text : null
      if (!param) return false
      let picked = false
      const visit = (x) => { if (ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === param && x.name.text !== 'default') picked = true; ts.forEachChild(x, visit) }
      visit(cb.body)
      return picked
    }
    const globRx = (base, pat) => {
      const abs = pat.startsWith('/') ? join(absRoot, pat) : resolve(base, pat)
      const esc = abs.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '(?:.*/)?')
      return new RegExp(`^${esc}$`)
    }
    // `Head.Member = Part` at the top level of any listed file: what `<Head.Member>` draws when the type hides it
    const statics = new Map()
    for (const sf of program.getSourceFiles()) {
      if (!inList.has(resolve(sf.fileName))) continue
      for (const st of sf.statements) {
        const x = ts.isExpressionStatement(st) && st.expression
        if (x && ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(x.left)
          && ts.isIdentifier(x.left.expression) && ts.isIdentifier(x.right)) {
          const head = declId(resolveSym(x.left.expression)), part = declId(resolveSym(x.right))
          if (head && part) statics.set(`${head}|${x.left.name.text}`, part)
        }
      }
    }
    for (const sf of program.getSourceFiles()) {
      if (!mine.has(resolve(sf.fileName))) continue
      const file = rel(sf.fileName)
      const visit = (n) => {
        if (ts.isIdentifier(n) && !inType(n)) {
          const p = n.parent
          const isDeclName = p.name === n && (ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isParameter(p) || ts.isPropertyAssignment(p)
            || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isBindingElement(p) || ts.isJsxAttribute(p) || ts.isPropertySignature(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isEnumMember(p))
          const isSpec = ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isImportEqualsDeclaration(p) || ts.isNamespaceExport?.(p)
          const isClosing = ts.isJsxClosingElement(p) || (ts.isPropertyAccessExpression(p) && ts.isJsxClosingElement(p.parent))
          const tagOf = (x) => (ts.isJsxOpeningElement(x) || ts.isJsxSelfClosingElement(x)) ? x : null
          const tagHead = ts.isPropertyAccessExpression(p) && p.expression === n && tagOf(p.parent)?.tagName === p
          if (!isDeclName && !isSpec && !isClosing && !tagHead) {
            const memberTag = ts.isPropertyAccessExpression(p) && p.name === n && tagOf(p.parent)?.tagName === p
            const plainTag = tagOf(p)?.tagName === n
            if (memberTag && /^(Provider|Consumer)$/.test(n.text)) { /* <X.Provider> is a context (Q25) */ }
            else {
              let to = declId(resolveSym(n))
              const head = memberTag && ts.isIdentifier(p.expression) ? declId(resolveSym(p.expression)) : null
              // the member is typed on the head's type (`Legend: ComponentType` on VizLayoutComponentType): the part the
              // module assigns to it (`VizLayout.Legend = VizLayoutLegend`), else the head itself
              if (!to && head) to = statics.get(`${head}|${n.text}`) ?? head
              if (to) {
                const own = ownerOf(n)
                // `head`: when the member is no part (a file-local `Desktop`), the reader takes the head (`<Sidebar.Desktop>` is Sidebar)
                if (memberTag && head && head !== to) add(own.id, to, 'tag', n, { head })
                else if (memberTag || plainTag) add(own.id, to, 'tag', n)
                else if (onlyReads(n)) reads++
                else if (own.static) add(own.id, to, 'static', n)
                else if (inImport(n)) add(own.id, to, 'dynamic', n)
                else add(own.id, to, 'value', n, { role: roleOf(n) })
              }
            }
          }
        }
        if (isImportCall(n) && n.arguments[0]) {
          const a = n.arguments[0]
          if (ts.isTemplateExpression(a)) templates.push({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 })   // D6: not expanded
          else if (ts.isStringLiteralLike(a)) {
            let up = n.parent
            while (ts.isAwaitExpression(up) || ts.isParenthesizedExpression(up)) up = up.parent
            if (ts.isVariableDeclaration(up) && ts.isObjectBindingPattern(up.name)) {
              // `const { Foo } = await import("./x")`: the names it takes out, each the module's export of that name
              const ms = checker.getSymbolAtLocation(a)
              for (const el of up.name.elements) {
                const nm = (el.propertyName ?? el.name)
                if (!ms || !ts.isIdentifier(nm)) continue
                let t = checker.getExportsOfModule(ms).find((x) => x.escapedName === nm.text)
                if (t && t.flags & ts.SymbolFlags.Alias) { try { t = checker.getAliasedSymbol(t) } catch { t = null } }
                const to = declId(t?.valueDeclaration ?? t?.declarations?.[0])
                if (to) add(ownerOf(n).id, to, 'dynamic', n)
              }
            } else if (!picksName(n)) {
              const ms = checker.getSymbolAtLocation(a)
              const to = defaultOf(ms)
              if (to) add(ownerOf(n).id, to, 'dynamic', n)
              // a module with no default export, read by a name the types do not give (`dependency.ReactMonacoEditor`
              // on an `any`): the import() loads every value it exports
              else if (ms) for (const x of checker.getExportsOfModule(ms)) add(ownerOf(n).id, declId(declOf(unalias(x))), 'dynamic', n, { role: 'module' })
            }
          }
        }
        if (ts.isCallExpression(n) && n.expression.getText(sf) === 'import.meta.glob' && n.arguments[0]) {
          const a = n.arguments[0]
          const pats = ts.isArrayLiteralExpression(a) ? a.elements.filter(ts.isStringLiteralLike).map((x) => x.text) : ts.isStringLiteralLike(a) ? [a.text] : []
          const own = ownerOf(n).id
          for (const pat of pats.filter((x) => !x.startsWith('!'))) {
            const rx = globRx(dirname(sf.fileName), pat)
            for (const f of files) if (rx.test(f)) { const m = program.getSourceFile(f); const to = m && defaultOf(checker.getSymbolAtLocation(m)); if (to) add(own, to, 'glob', n) }
          }
        }
        if (ts.isCallExpression(n)) {
          const callee = ts.isPropertyAccessExpression(n.expression) ? n.expression.name : n.expression
          // `createRoot(el).render(…)` is one mount, named by createRoot; a bare `render` is legacy ReactDOM.render
          const chained = callee.text === 'render' && ts.isPropertyAccessExpression(n.expression) && ts.isCallExpression(n.expression.expression)
          if (ts.isIdentifier(callee) && MOUNTS.has(callee.text) && !chained) {
            const d = resolveSym(callee)
            const from = d && posix(d.getSourceFile().fileName)
            if (from && MOUNTS.get(callee.text).test(from) && !roots.some((r) => r.file === file && r.kind === 'entry')) {
              roots.push({ file, kind: 'entry', text: callee.text, at: { file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 } })
            }
          }
        }
        ts.forEachChild(n, visit)
      }
      visit(sf)
    }
    // D3: a library's roots are its entry's exports (package.json exports / main / source naming a listed file)
    let pkg = null
    try { pkg = JSON.parse(readFileSync(join(absRoot, 'package.json'), 'utf8')) } catch { pkg = null }
    if (pkg && (pkg.main || pkg.exports)) {
      const paths = []
      const take = (v, key) => { if (typeof v === 'string') paths.push([v, key]); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) take(x, key ?? k) }
      take(pkg.exports, null)
      for (const k of ['source', 'main', 'module']) if (typeof pkg[k] === 'string') paths.push([pkg[k], k])
      for (const [p, key] of paths) {
        const abs = resolve(absRoot, p)
        if (!group.includes(abs) || roots.some((r) => r.kind === 'library' && r.file === rel(abs))) continue
        const m = program.getSourceFile(abs)
        const ms = m && checker.getSymbolAtLocation(m)
        if (!ms) continue
        const f = rel(abs)
        roots.push({ file: f, kind: 'library', at: { file: 'package.json', text: `${key ?? 'exports'}: ${p}` } })
        for (const s of checker.getExportsOfModule(ms)) {
          // `export { Icon } from …` has its line in the entry; a name `export * from` hands on is named, with no line
          const spec = s.declarations?.find((d) => resolve(d.getSourceFile().fileName) === abs && !ts.isSourceFile(d))
          const at = spec ? { file: rel(abs), line: m.getLineAndCharacterOfPosition(spec.getStart(m)).line + 1 } : { file: rel(abs), text: `export * hands on ${s.escapedName}` }
          let t = s
          if (t.flags & ts.SymbolFlags.Alias) { try { t = checker.getAliasedSymbol(t) } catch { continue } }
          const to = declId(t.valueDeclaration ?? t.declarations?.[0])
          if (to && to !== `${f}#<module>`) {
            const key2 = `${f}#<module>|${to}|export`
            if (!seen.has(key2)) { seen.add(key2); edges.push({ from: `${f}#<module>`, to, kind: 'export', at }) }
          }
        }
      }
    }
  }
  return { parser: `typescript ${ts.version}`, files: files.length, configs, program_ms: ms, edges, roots, reads, template_imports: templates }
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2)
  const i = args.indexOf('--out')
  const out = i >= 0 ? args[i + 1] : null
  const root = args.filter((_, k) => i < 0 || (k !== i && k !== i + 1))[0]
  if (!root || root === '--help' || root === '-h' || (i >= 0 && !out)) { console.log('usage: node ts-graph.mjs <root> [--out <file>] < files.json'); process.exit(root ? 0 : 2) }
  const ts = loadParser(resolve(root))
  if (!ts || typeof ts.createProgram !== 'function') { console.error('ts-graph: no parser: the project is not on the trust list, or has no typescript'); process.exit(3) }
  const res = buildGraph(ts, resolve(root), JSON.parse(readFileSync(0, 'utf8')))
  const text = JSON.stringify(res)
  if (out) writeFileSync(out, text)
  else process.stdout.write(text)
}
