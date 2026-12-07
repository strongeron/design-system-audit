// client-lint.mjs — the client's own lint system, read as text, and our findings compared with it
// (parts (a) and (b)).
//
// It reads lint configs, ignore files and suppression comments. It never runs or imports a config: a rules object
// that is not a literal (a spread, a name, a call) is null, with the limits line "not read: <file>".
// It does not read package.json scripts, .husky/ or .github/workflows (outside SECURITY.md; waits for the owner).
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { VALUES } from './grades.mjs'
import { isTrusted } from './parse.mjs'

// Installed: build.sh vendors lint-source.mjs flat beside this file (sb-inventory addon_files). Repo: shared/addons.
const LS = await import('./lint-source.mjs').catch(() => import('../addons/sb-tokens/lint-source.mjs'))

const MAX = 1_000_000
/**
 * Is a project-relative path inside the project? No absolute path, no `..` segment, and its real path (every link
 * followed, a linked folder on the way too) is the project or under it. The repo is untrusted: a scan root, a config
 * or a source file that leads out of it is not read.
 */
export function inside(root, rel) {
  if (typeof rel !== 'string' || isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return false
  try {
    const top = realpathSync(root), real = realpathSync(resolve(root, rel))
    return real === top || real.startsWith(top + sep)
  } catch { return false }
}
/**
 * A regular file's text, or null: a link, a FIFO, a huge file or a path out of the project is not read.
 * The checks run on the open descriptor, not on the name again: O_NOFOLLOW refuses a link at the
 * name, O_NONBLOCK keeps a FIFO from blocking, fstat gives the type and size, and after the open the name must still
 * resolve inside the project to this same file (dev and ino). A link swapped in after the check is refused.
 * limit: Node has no openat/O_BENEATH, so a folder on the way swapped and swapped back between the open and the
 * last realpath is not seen; that needs a local account that writes the checkout while the scan runs.
 */
function readText(root, file) {
  let fd
  try {
    if (!inside(root, file)) return null
    const path = join(root, file)
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > MAX || !inside(root, file)) return null
    const now = statSync(realpathSync(path))
    if (now.dev !== st.dev || now.ino !== st.ino) return null
    const buf = Buffer.alloc(st.size + 1)
    let n = 0
    for (let r; n < buf.length && (r = readSync(fd, buf, n, buf.length - n, n)) > 0;) n += r
    return n > st.size ? null : buf.toString('utf8', 0, n)
  } catch { return null } finally { if (fd !== undefined) closeSync(fd) }
}
const isFile = (root, file) => { try { return inside(root, file) && lstatSync(join(root, file)).isFile() } catch { return false } }

/** JS, TS and JSON text as tokens; comments are dropped. limit: a regex literal is read as punctuation. */
function tokens(text) {
  const out = []
  let i = 0, line = 1
  while (i < text.length) {
    const c = text[i], at = line
    if (c === '\n') { line++; i++; continue }
    if (/\s/.test(c)) { i++; continue }
    if (text.startsWith('//', i)) { while (i < text.length && text[i] !== '\n') i++; continue }
    if (text.startsWith('/*', i)) {
      const e = text.indexOf('*/', i + 2), end = e < 0 ? text.length : e + 2
      line += (text.slice(i, end).match(/\n/g) ?? []).length; i = end; continue
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1, v = '', tpl = false
      while (j < text.length && text[j] !== c) {
        if (text[j] === '\\') { v += text[j + 1] ?? ''; j += 2; continue }
        if (c === '`' && text.startsWith('${', j)) tpl = true
        if (text[j] === '\n') line++
        v += text[j++]
      }
      out.push({ t: tpl ? 'dyn' : 'str', v, line: at }); i = j + 1; continue
    }
    if (text.startsWith('...', i)) { out.push({ t: 'dyn', v: '...', line: at }); i += 3; continue }
    const m = /^(?:-?\d[\d.eE+-]*|[A-Za-z_$][\w$]*)/.exec(text.slice(i, i + 200))
    if (m) { out.push(/^-?\d/.test(m[0]) ? { t: 'num', v: Number(m[0]), line: at } : { t: 'id', v: m[0], line: at }); i += m[0].length; continue }
    out.push({ t: 'p', v: c, line: at }); i++
  }
  return out
}
const is = (tk, v) => tk?.t === 'p' && tk.v === v
const OPEN = '{[(', CLOSE = '}])'
const WORDS = new Set(['true', 'false', 'null'])
const NOT = new Error('not a literal')

/** The value at token k when it is a literal (JSON, or JS with bare keys and single quotes): [value, next k]. */
function literal(ts, k) {
  const tk = ts[k]
  if (tk?.t === 'str' || tk?.t === 'num') return [tk.v, k + 1]
  if (tk?.t === 'id' && WORDS.has(tk.v)) return [JSON.parse(tk.v), k + 1]
  if (is(tk, '[')) {
    const a = []
    for (k++; !is(ts[k], ']');) {
      const [v, e] = literal(ts, k); a.push(v); k = e
      if (is(ts[k], ',')) k++; else if (!is(ts[k], ']')) throw NOT
    }
    return [a, k + 1]
  }
  if (is(tk, '{')) {
    const o = {}
    for (k++; !is(ts[k], '}');) {
      const key = ts[k]
      if (!(key?.t === 'str' || key?.t === 'id' || key?.t === 'num') || !is(ts[k + 1], ':')) throw NOT
      const [v, e] = literal(ts, k + 2); o[key.v] = v; k = e
      if (is(ts[k], ',')) k++; else if (!is(ts[k], '}')) throw NOT
    }
    return [o, k + 1]
  }
  throw NOT
}
const tryLiteral = (ts, k) => { try { return literal(ts, k)[0] } catch { return undefined } }
/** One stack pass: each bracket gets `pair` (its partner), each token `up` (the bracket that holds it, or -1). */
function index(ts) {
  const stack = []
  ts.forEach((tk, j) => {
    tk.up = stack.length ? stack[stack.length - 1] : -1
    if (tk.t !== 'p') return
    if (OPEN.includes(tk.v)) stack.push(j)
    else if (CLOSE.includes(tk.v) && stack.length) { const o = stack.pop(); ts[o].pair = j; tk.pair = o; tk.up = ts[o].up }
  })
  return ts
}
/** The index of the bracket that closes the one at k (the last token when it is never closed). */
const close = (ts, k) => ts[k].pair ?? ts.length - 1
/** The bracket of any kind that holds token k, or -1. */
const enclosing = (ts, k) => ts[k]?.up ?? -1
/** The `{` of the object that holds token k, or -1. */
function holder(ts, k) {
  const b = enclosing(ts, k)
  return b >= 0 && ts[b].v === '{' ? b : -1
}
/** The keys of the object at token o, each with the token index of its value. Kept on the token once read. */
function keysOf(ts, o) {
  if (o < 0) return new Map()
  if (ts[o].keys) return ts[o].keys
  const keys = new Map()
  for (let j = o + 1, end = close(ts, o); j < end;) {
    if ((ts[j].t === 'str' || ts[j].t === 'id') && is(ts[j + 1], ':')) { keys.set(ts[j].v, j + 2); j += 2 }
    else if (ts[j].t === 'p' && OPEN.includes(ts[j].v)) j = close(ts, j) + 1
    else j++
  }
  return (ts[o].keys = keys)
}
// a config past these is not read at all: "not read: <file> (too large)"
const MAX_TOKENS = 200_000, MAX_KEYS = 500
const asList = (v) => (typeof v === 'string' ? [v] : Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : undefined)
/** off, on, or null: ESLint and oxlint "off"/0/["off", …], Biome "off" or { level: "off" }. */
const level = (v) => {
  const x = Array.isArray(v) ? v[0] : v && typeof v === 'object' ? v.level : v
  return x === 'off' || x === 0 || x === '0' ? 'off' : x == null ? null : 'on'
}

/**
 * One config file, read as text. Each `rules` object is an entry with the `files` of the object that holds it
 * (an ESLint flat config block, an oxlint or .eslintrc override, a Biome override's `include`). An ignore list is a
 * global ignore only when its object has no `rules` and no `files`; inside such a block it scopes that entry.
 */
export function readConfig(file, text, base = '') {
  const ts = tokens(text)
  const key = (j, names) => (ts[j].t === 'str' || ts[j].t === 'id') && names.includes(ts[j].v) && is(ts[j + 1], ':')
  const NAMES = ['rules', 'ignores', 'ignorePatterns', 'ignore', 'includes']
  if (ts.length > MAX_TOKENS || ts.reduce((n, _, j) => n + (key(j, NAMES) ? 1 : 0), 0) > MAX_KEYS) return { tooLarge: true, rules: [], ignores: [], notRead: [] }
  index(ts)
  // a name or a spread outside a key (`...design`, `storybook.configs[…]`, a call) is config this read cannot see;
  // dynAfter[j]: is there one at j or after (one pass from the end)
  const dynAfter = new Array(ts.length + 1).fill(false)
  for (let j = ts.length - 1; j >= 0; j--) dynAfter[j] = dynAfter[j + 1] || ts[j].t === 'dyn' || (ts[j].t === 'id' && !WORDS.has(ts[j].v) && !is(ts[j + 1], ':'))
  const rules = [], ignores = [], notRead = []
  const spans = []
  const inSpan = (j) => spans.some(([a, b]) => j > a && j < b)
  const flat = /(^|\/)eslint\.config\./.test(file)
  // how many objects hold token k: 0 for a config's root object, even inside defineConfig( … )
  const curlies = (k) => { let n = 0; for (let j = k; j >= 0;) { const b = enclosing(ts, j); if (b < 0) break; if (ts[b].v === '{') n++; j = b } return n }
  const parentKey = (o) => (o > 1 && is(ts[o - 1], ':') ? ts[o - 2].v : null)
  ts.forEach((tk, j) => {
    if (!key(j, ['rules']) || inSpan(j)) return
    const v = j + 2, end = OPEN.includes(ts[v]?.v) && ts[v].t === 'p' ? close(ts, v) : v
    spans.push([v, end])
    let o = holder(ts, j)
    // Biome: `linter: { rules }` sits in the root or in an override, whose `include` scopes it
    if (parentKey(o) === 'linter') o = holder(ts, o - 2)
    const keys = keysOf(ts, o)
    const filesAt = keys.get('files') ?? keys.get('include') ?? keys.get('includes')
    const fv = filesAt == null ? null : tryLiteral(ts, filesAt)
    // Biome's root `files` is an object of settings, not a scope
    const files = fv === null || (fv && typeof fv === 'object' && !Array.isArray(fv)) ? null : asList(fv)
    const scopedOut = keys.has('ignores') ? asList(tryLiteral(ts, keys.get('ignores'))) : keys.has('excludedFiles') ? asList(tryLiteral(ts, keys.get('excludedFiles'))) : []
    const obj = tryLiteral(ts, v)
    // the read is sure of an "off" only when no config it cannot see comes after this block
    const certain = !dynAfter[end + 1]
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || files === undefined || scopedOut === undefined) {
      notRead.push(tk.line); rules.push({ line: tk.line, files, rules: null }); return
    }
    const flat = {}, lines = {}
    // each rule's own line: its key token, found through keysOf (the value's index; the key sits 2 tokens before)
    const own = keysOf(ts, v), lineOf = (keys, k) => (keys.has(k) ? ts[keys.get(k) - 2].line : null)
    for (const [name, val] of Object.entries(obj)) {
      // Biome groups rules: { style: { noX: "off" } } is style/noX; `recommended: true` is no rule
      if (val && typeof val === 'object' && !Array.isArray(val) && !('level' in val)) {
        const group = own.has(name) ? keysOf(ts, own.get(name)) : new Map()
        for (const [r, x] of Object.entries(val)) if (typeof x !== 'boolean') { flat[`${name}/${r}`] = level(x); lines[`${name}/${r}`] = lineOf(group, r) }
      } else if (typeof val !== 'boolean') { flat[name] = level(val); lines[name] = lineOf(own, name) }
    }
    rules.push({ line: tk.line, files: files ?? null, ignores: scopedOut, certain, rules: flat, lines })
  })
  ts.forEach((tk, j) => {
    if (!key(j, ['ignores', 'ignorePatterns', 'ignore', 'includes']) || inSpan(j)) return
    const o = holder(ts, j), keys = keysOf(ts, o), up = parentKey(o)
    // global only: in an ESLint flat config, a block that holds only `ignores` (and a `name`); elsewhere the root object
    // (oxlint, .eslintrc ignorePatterns) or Biome's root `files` or `linter`. Any other list scopes one block.
    const global = flat ? [...keys.keys()].every((k) => k === 'ignores' || k === 'name')
      : curlies(o) === 0 || ((up === 'files' || up === 'linter') && curlies(o) === 1)
    if (!global) return
    const list = asList(tryLiteral(ts, j + 2))
    if (!list) { notRead.push(tk.line); return }
    // Biome 2 `includes`: only a negated entry ("!dist") ignores a path
    const pats = tk.v === 'includes' ? list.filter((p) => p.startsWith('!')).map((p) => p.slice(1)) : list
    for (const pattern of pats) ignores.push({ pattern, source: `${file}:${tk.line}`, base, style: 'glob' })
  })
  return { rules, ignores, notRead }
}

// a client glob past these is refused ("not read"), so no pattern can make the match slow
const MAX_GLOB = 200, MAX_WILD = 20, MAX_IGNORES = 200
/**
 * A glob or a gitignore line as a matcher over a project-relative path ({ test(path) }), or null when it is longer
 * than MAX_GLOB or has more than MAX_WILD wildcards. A matched folder matches all under it. The match is a
 * table over (pattern step, path position), so its cost is their product: no RegExp is built from client text.
 */
// one matcher per (style, base, pattern): allowedBy runs for every finding, so a pattern is never built twice
const GLOBS = new Map()
export function glob({ pattern, base = '', style = 'glob' }) {
  const k = `${style}\0${base}\0${pattern}`
  if (!GLOBS.has(k)) GLOBS.set(k, buildGlob({ pattern, base, style }))
  return GLOBS.get(k)
}
function buildGlob({ pattern, base, style }) {
  if (typeof pattern !== 'string' || pattern.length > MAX_GLOB || (pattern.match(/[*?{]/g) ?? []).length > MAX_WILD) return null
  let p = pattern.replace(/^\.\//, '')
  const anchored = style === 'glob' || p.startsWith('/') || p.replace(/\/$/, '').includes('/')
  p = p.replace(/^\//, '').replace(/\/$/, '').replace(/(\*\*\/)+/g, '**/').replace(/\*{3,}/g, '**')
  // steps: plain text, or DIRS (**/: any folders), ANY (**), STAR (*), ONE (?), or a list (a {x,y} choice)
  const steps = []
  if (base) steps.push(`${base}/`)
  if (!anchored) steps.push('DIRS')
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === '*' && p[i + 1] === '*') { const slash = p[i + 2] === '/'; steps.push(slash ? 'DIRS' : 'ANY'); i += slash ? 2 : 1 }
    else if (c === '*') steps.push('STAR')
    else if (c === '?') steps.push('ONE')
    else if (c === '{' && p.indexOf('}', i) > i) { const e = p.indexOf('}', i); steps.push(p.slice(i + 1, e).split(',')); i = e }
    else steps.push(c)
  }
  return {
    // bottom-up over (step, position), two rows: time steps × path length, no recursion and no RegExp
    test(s) {
      const n = s.length
      let next = Array.from({ length: n + 2 }, (_, i) => i === n || s[i] === '/')
      for (let k = steps.length - 1; k >= 0; k--) {
        const st = steps[k], row = new Array(n + 2).fill(false)
        let dir = false // DIRS: from i, a '/' comes before the path ends, and after it the rest matches this step
        for (let i = n; i >= 0; i--) {
          if (Array.isArray(st)) row[i] = st.some((x) => s.startsWith(x, i) && next[i + x.length])
          else if (st === 'ONE') row[i] = i < n && s[i] !== '/' && next[i + 1]
          else if (st === 'STAR') row[i] = next[i] || (i < n && s[i] !== '/' && row[i + 1])
          else if (st === 'ANY') row[i] = next[i] || (i < n && row[i + 1])
          else if (st === 'DIRS') { dir = i < n && (s[i] === '/' ? row[i + 1] : dir); row[i] = next[i] || dir }
          else row[i] = s.startsWith(st, i) && next[i + st.length]
        }
        next = row
      }
      return next[0]
    },
  }
}
// a refused pattern (null) matches nothing: a files list then does not apply, and an ignore is left out with a limits line
const matches = (pats, file, base) => pats.some((pattern) => glob({ pattern, base })?.test(file))

// The same comment shape as read-gaps.mjs `muted` (oxlint-disable…), for ESLint too and for every rule, not only design/.
// Only at the start of a line or after code with even quotes, so a string that quotes a directive is not one.
const DIRECTIVE = /(?:\/\/|\/\*)\s*(oxlint|eslint)-(disable|enable)(-next-line|-line)?(?=\s|\*\/|$)(.*)$/
const RULE = /^[@\w][\w@/.-]*$/
export function directiveIn(lineText) {
  const m = DIRECTIVE.exec(lineText)
  if (!m) return null
  const before = lineText.slice(0, m.index)
  if (['"', "'", '`'].some((q) => before.split(q).length % 2 === 0)) return null
  const names = m[4].split(/--|\*\//)[0].split(/[\s,]+/).filter(Boolean)
  if (!names.every((n) => RULE.test(n))) return null
  return { tool: m[1], verb: m[2], scope: m[3] === '-next-line' ? 'next-line' : m[3] === '-line' ? 'line' : 'block', rules: names }
}

const SOURCE = /\.(tsx?|jsx?|mjs|cjs|mts|cts|vue|svelte|astro)$/
const SKIP = /(^|\/)(node_modules|\.git|\.storybook|\.ui-audit|dist|build|coverage|\.next|\.astro|storybook-static)\/|\.stories\.|[._](test|spec)\./
/** Every disable comment in the scan roots: one record per rule it names (rule null: every rule), with the lines it covers. */
/** The scan roots that stay inside the project (inside()), as plain relative folders; '' is the project root. */
export const safeRoots = (root, scanRoots = []) => scanRoots.map((r) => String(r).replace(/^\.\//, '').replace(/\/$/, '')).filter((r) => r === '' || r === '.' || inside(root, r))

/**
 * The files under a folder, relative to it. Dirent types do not follow links, so a linked folder is not walked: two
 * links to `.` made the recursive readdir branch 2^32 deep, and the in-process export has no timeout.
 * A SKIP folder is pruned before it is listed.
 */
function filesUnder(root, dir) {
  const out = []
  const walk = (rel) => {
    let entries = []
    try { entries = readdirSync(join(root, dir, rel), { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) { if (!SKIP.test(`${dir && dir !== '.' ? `${dir}/` : ''}${r}/`)) walk(r) } else if (e.isFile()) out.push(r)
    }
  }
  walk('')
  return out
}

export function suppressions(root, scanRoots = []) {
  const out = []
  const dirs = scanRoots.length ? safeRoots(root, scanRoots) : ['']
  const seen = new Set()
  for (const dir of dirs) {
    for (const rel of filesUnder(root, dir)) {
      const file = (dir && dir !== '.' ? `${dir}/${rel}` : rel).split('\\').join('/')
      if (!SOURCE.test(file) || SKIP.test(file) || seen.has(file)) continue
      seen.add(file)
      const text = readText(root, file)
      if (text == null || !/(oxlint|eslint)-(disable|enable)/.test(text)) continue
      const open = []
      text.split(/\r?\n/).forEach((l, i) => {
        const d = directiveIn(l), n = i + 1
        if (!d) return
        if (d.verb === 'enable') {
          for (const r of [...open]) if (!d.rules.length || d.rules.includes(r.rule)) { r.covers[1] = n; open.splice(open.indexOf(r), 1) }
          return
        }
        for (const rule of d.rules.length ? d.rules : [null]) {
          const covers = d.scope === 'next-line' ? [n + 1, n + 1] : d.scope === 'line' ? [n, n] : [n, null]
          const r = { file, line: n, tool: d.tool, rule, scope: d.scope, covers }
          out.push(r)
          if (d.scope === 'block') open.push(r)
        }
      })
    }
  }
  return out
}

/**
 * oxlint's bulk suppressions file, read as { file: { rule: { count } } }. null: no file or another shape.
 * limit: it names counts per file, not lines, so it is shown and never used to allow a finding.
 */
function bulk(root) {
  const text = readText(root, 'oxlint-suppressions.json')
  if (text == null) return { value: null, limit: null }
  let doc; try { doc = JSON.parse(text) } catch { doc = null }
  const files = doc?.suppressions ?? doc
  const ok = files && typeof files === 'object' && Object.values(files).every((r) => r && typeof r === 'object' && Object.values(r).every((x) => Number.isInteger(x?.count)))
  if (!ok) return { value: null, limit: 'not read: oxlint-suppressions.json: its shape is not { file: { rule: { count } } }' }
  const byRule = {}
  for (const r of Object.values(files)) for (const [rule, x] of Object.entries(r)) byRule[rule] = (byRule[rule] ?? 0) + x.count
  return { value: { file: 'oxlint-suppressions.json', files: Object.keys(files).length, by_rule: byRule }, limit: null }
}

// line: the rule's own line; null when the read did not find its key (a limits line says so)
const listed = (entries) => entries.filter((e) => e.rules).flatMap((e) => Object.entries(e.rules).map(([rule, state]) => ({ rule, state, files: e.files, line: e.lines?.[rule] ?? null })))
const parseJson = (text) => { try { const v = JSON.parse(text ?? ''); return v && typeof v === 'object' ? v : null } catch { return null } }
/** package.json with every character outside the top-level `key` block blanked (lines kept), or null. JSON strings are skipped by quotes. */
export function onlyBlock(text, key) {
  if (text == null) return null
  const m = new RegExp(`^\\s{0,8}"${key}"\\s*:\\s*\\{`, 'm').exec(text)
  if (!m) return null
  const start = m.index + m[0].length - 1
  let depth = 0, str = false, end = -1
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (str) { if (c === '\\') i++; else if (c === '"') str = false; continue }
    if (c === '"') str = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) { end = i; break }
  }
  if (end < 0) return null
  return text.replace(/[^\n]/g, (c, i) => (i >= start && i <= end ? c : ' '))
}
// (O2000, Q1/Q3/Q5) Tailwind lint packages a repo may already run, and which of their rules catch the values of each
// task kind. Only a rule that catches the kind's values counts (shadcn/no-raw-colors catches palette classes, not hex).
// guide/release/lint-guard-proof.mjs runs each rule name here in a real install. `part`: the rule catches only some
// of the kind's values; the count guard holds the rest.
export const TW_PACKAGES = ['@shadcn/lint', 'eslint-plugin-better-tailwindcss', 'eslint-plugin-tailwindcss']
const ARB = (rule) => Object.fromEntries(['raw-spacing', 'raw-type', 'raw-radius', 'raw-size', 'raw-offset'].map((k) => [k, { rules: [rule] }]))
export const TW_RULES = {
  '@shadcn/lint': { prefix: 'shadcn', docs: 'https://github.com/shadcn-ui/lint/blob/main/docs/rules.md', kinds: {
    colours: { rules: ['no-arbitrary-values', 'no-inline-styles'], part: 'They catch colours in class values (`bg-[#333]`) and inline styles only; a colour in another string or in a CSS file is held by the count guard.' },
    palette: { rules: ['no-raw-colors'] }, roles: { rules: ['no-raw-colors'] }, ...ARB('no-arbitrary-values'),
    // (proof) no-unknown-classes reads `text-blorp` as a colour name, and no-raw-colors reports an undeclared one
    'unknown-classes': { rules: ['no-unknown-classes', 'no-raw-colors'] } } },
  'eslint-plugin-better-tailwindcss': { prefix: 'better-tailwindcss', docs: 'https://github.com/schoero/eslint-plugin-better-tailwindcss', kinds: {
    'unknown-classes': { rules: ['no-unknown-classes'] } } },
  'eslint-plugin-tailwindcss': { prefix: 'tailwindcss', docs: 'https://github.com/francoismassart/eslint-plugin-tailwindcss', kinds: {
    ...ARB('no-arbitrary-value'), 'unknown-classes': { rules: ['no-custom-classname'] } } },
}
/** The Tailwind lint package rules for task kind `id`, in a repo whose package.json has the package: [{ pkg, rule, state, file, part }]. */
export function twRules(id, lint) {
  const linters = Array.isArray(lint?.linters) ? lint.linters : []
  const all = (l) => [...(l.rules ?? []), ...(l.literal_rules ?? [])]
  return (Array.isArray(lint?.tw_packages) ? lint.tw_packages : []).filter((p) => TW_RULES[p]?.kinds[id]).flatMap((pkg) => {
    const t = TW_RULES[pkg], k = t.kinds[id]
    return k.rules.map((r) => {
      const rule = `${t.prefix}/${r}`, at = linters.find((l) => all(l).some((x) => x?.rule === rule))
      const state = !at ? 'not set' : all(at).some((x) => x?.rule === rule && x.state === 'on') ? 'on' : 'off'
      return { pkg, rule, state, file: at?.file ?? null, part: k.part ?? null, docs: t.docs }
    })
  })
}
const IGNORE_FILES = [['.eslintignore', 'ESLint'], ['.oxlintignore', 'oxlint']]
/**
 * The client's lint system as data for the `detection` fact: linters with their rules on and off, the design-lint
 * state, suppression comments and ignored paths. `health` is design-system-health.json: it says if design-lint ran.
 * Returns { lint, evidence, limits }. Nothing runs, so a value that needs a run is null with a limits line.
 */
export function clientLint(root, { scanRoots = [], health = null } = {}) {
  const limits = ['lint: package.json scripts, .husky/ and .github/workflows are not read (outside SECURITY.md; waits for the owner).']
  const evidence = []
  const trusted = isTrusted(root)
  const safe = safeRoots(root, scanRoots)
  if (safe.length < scanRoots.length) limits.push(`not read: ${scanRoots.length - safe.length} scan roots lead out of the project (an absolute path, a .. segment or a link)`)
  const bases = [...new Set(['', ...safe.filter((r) => r && r !== '.')])]
  const linters = [], ignores = [], twPackages = new Set()
  for (const base of bases) {
    const at = (f) => (base ? `${base}/${f}` : f)
    const exists = (f) => isFile(root, at(f))
    const found = [...LS.lintersIn(exists), ...LS.OXLINT_CONFIGS.filter(exists).slice(0, 1).map((file) => ({ name: 'oxlint', file }))]
    // (O1999) package.json `eslintConfig` and `stylelint`: a linter with no config file of its own. Its block is read in
    // place (the rest of package.json blanked), so each rule keeps its own line
    const pkgText = readText(root, at('package.json')), pkg = parseJson(pkgText)
    for (const [name, key] of [['ESLint', 'eslintConfig'], ['Stylelint', 'stylelint']]) {
      if (!found.some((l) => l.name === name) && pkg?.[key] && typeof pkg[key] === 'object') found.push({ name, file: 'package.json', key })
    }
    for (const p of TW_PACKAGES) if (pkg && [pkg.dependencies, pkg.devDependencies].some((d) => d && typeof d === 'object' && Object.hasOwn(d, p))) twPackages.add(p)
    for (const { name, file: f, key } of found) {
      const file = at(f), text = key ? onlyBlock(pkgText, key) : readText(root, file)
      if (text == null) { linters.push({ name, file, rules: null }); limits.push(`not read: ${file}${key ? ` (${key})` : ''}: not a regular file of at most 1 MB`); continue }
      if (/\.ya?ml$/.test(f)) { linters.push({ name, file, rules: null }); limits.push(`not read: ${file}: a YAML config's rules are not read (the audit has no YAML parser), so its rules on and off are not known`); continue }
      const c = readConfig(file, text, base)
      if (c.tooLarge) { linters.push({ name, file, rules: null }); limits.push(`not read: ${file} (too large: over ${MAX_TOKENS} tokens or ${MAX_KEYS} rules and ignore lists)`); continue }
      evidence.push({ file, text: 'lint config: rules, overrides and ignore lists, read as text (never run)' })
      if (c.notRead.length) limits.push(`not read: ${file}: the rules or ignore list at line ${c.notRead.join(', ')} hold a spread, a name or a call, and a config is never run or imported${trusted ? '' : ' (the project is not trusted, so nothing of it runs)'}`)
      const noLine = listed(c.rules).filter((r) => r.line == null).length
      if (noLine) limits.push(`${file}: ${noLine} rules have no line (line null): the read did not find the rule's own key`)
      if (c.rules.some((e) => e.rules && !e.certain)) limits.push(`${file}: a config it brings in by a name or a spread after its own rules is not read, so no rule before that counts as off`)
      linters.push({
        name, file,
        // null: one rules object was not a literal, so the full set of rules on and off is not known;
        // literal_rules still lists the objects that are literals (an override block beside a spread)
        rules: c.rules.some((e) => !e.rules) ? null : listed(c.rules),
        ...(c.rules.some((e) => !e.rules) ? { literal_rules: listed(c.rules) } : {}),
        entries: c.rules, base,
      })
      ignores.push(...c.ignores)
    }
    for (const [f, name] of IGNORE_FILES) {
      const file = at(f), text = readText(root, file)
      if (text == null) continue
      evidence.push({ file, text: `ignored paths for ${name}, read as text` })
      const lines = text.split(/\r?\n/).map((l, i) => [l.trim(), i + 1]).filter(([l]) => l && !l.startsWith('#'))
      // limit: a negated line (!x) re-includes a path; rather than apply the order, the file's lines are not used
      if (lines.some(([l]) => l.startsWith('!'))) { limits.push(`not used: ${file}: it has a negated line (!…), and the order of its lines is not applied`); continue }
      for (const [pattern, n] of lines) ignores.push({ pattern, source: `${file}:${n}`, base, style: 'gitignore' })
    }
  }
  // a client pattern the glob matcher refuses (too long, too many wildcards) is left out, never matched slowly
  // limit: past MAX_IGNORES patterns the rest are not read (a findings × patterns cap); upgrade: one combined matcher
  if (ignores.length > MAX_IGNORES) { limits.push(`not read: ${ignores.length - MAX_IGNORES} ignore patterns past the first ${MAX_IGNORES}`); ignores.splice(MAX_IGNORES) }
  const refused = ignores.filter((i) => !glob(i))
  for (const i of refused) limits.push(`not read: the ignore pattern at ${i.source}: over ${MAX_GLOB} characters or ${MAX_WILD} wildcards`)
  ignores.splice(0, ignores.length, ...ignores.filter((i) => glob(i)))
  const sup = suppressions(root, scanRoots)
  const byRule = {}
  for (const s of sup) byRule[s.rule ?? '(every rule)'] = (byRule[s.rule ?? '(every rule)'] ?? 0) + 1
  const b = bulk(root)
  if (b.value) evidence.push({ file: 'oxlint-suppressions.json', text: 'bulk suppressions per file and rule, read as text' })
  if (b.limit) limits.push(b.limit)

  // the design-lint state, from lintState: did validate-design-system.sh run it this time (its health report says)?
  const named = LS.OXLINT_CONFIGS.find((f) => isFile(root, f)) ?? null
  const wiredConfig = named && LS.wired([readText(root, named) ?? '']) ? named : null
  let designLint = null
  // which install ran (spec part c): the client's, the pinned opt-in one (--with-design-lint: checksRun
  // "design-lint 0.2.0 (pinned opt-in: <config>)"), or none
  const checks = health?.summary?.checksRun ?? []
  const pinned = checks.map((c) => /^(design-lint \S+) \(pinned opt-in: (.*)\)$/.exec(c)).find(Boolean)
  // limit: every design-lint rule name starts with no- except token-constraints; no regex kind does
  const dlFindings = () => (health.findings ?? []).filter((f) => /^no-|^token-constraints$/.test(f.kind)).length
  // LINT_OK_PINNED: lintState's LINT_OK, for the pinned install (the project's own may be missing; lintState reads only that)
  const pinnedSays = pinned && `${pinned[1]} ran with ${pinned[2]} from the per-user cache (the pinned opt-in, --with-design-lint) and reported ${dlFindings()} design findings.`
  if (!wiredConfig) {
    limits.push('design-lint: no oxlint.config.ts or .mts names @evilmartians/design-lint, so it has no design-lint state.')
    if (pinned) designLint = { state: 'LINT_OK_PINNED', config: `${pinned[2]} (per-user cache)`, says: pinnedSays, install: 'pinned opt-in' }
  } else if (pinned) {
    designLint = { state: 'LINT_OK_PINNED', config: wiredConfig, says: pinnedSays, install: 'pinned opt-in' }
  } else {
    const failed = (health?.findings ?? []).find((f) => f.kind === 'design-lint-failed')
    const ran = failed ? { error: failed.message } : checks.some((c) => /^design-lint\b/.test(c)) ? { findings: dlFindings() } : null
    // a design-lint that ran is installed, whatever the folder layout says; else resolve as Node does (pnpm)
    const missing = ran && !ran.error ? [] : LS.missingLintPackages(root)
    const s = LS.lintState({ exists: (f) => isFile(root, f), wiredConfig, otherConfig: null, missing, trusted: ran != null, ran })
    // (pre-release 8 test) installed means the packages are there, not that it ran: an untrusted run of a repo that has
    // design-lint must not suggest installing it
    const install = (ran && !ran.error) || !missing.length ? 'client' : 'none'
    designLint = { state: s.state, config: s.config, says: s.says, install, ...(install === 'none' ? { install_line: s.installLine } : installedRules(root, readText(root, wiredConfig) ?? '')) }
  }
  // the design findings that facts/values.json does not keep (a kind outside grades.mjs VALUES), so its design-lint
  // records can be fewer than the count above
  const kept = {}
  for (const f of health?.findings ?? []) if (/^no-|^token-constraints$/.test(f.kind) && !VALUES.has(f.kind)) kept[f.kind] = (kept[f.kind] ?? 0) + 1
  const dropped = Object.values(kept).reduce((a, b) => a + b, 0)
  if (designLint && dropped) limits.push(`design-lint: ${dropped} of its ${dlFindings()} design findings are no facts/values.json record, because their kind is not a value kind (grades.mjs VALUES): ${Object.entries(kept).map(([k, n]) => `${k} ${n}`).join(', ')}.`)
  return {
    lint: {
      linters: linters.map(({ entries, base, ...l }) => l), design_lint: designLint, tw_packages: [...twPackages],
      suppressions: sup, suppressions_by_rule: byRule, bulk_suppressions: b.value,
      ignores: ignores.map(({ pattern, source }) => ({ pattern, source })),
    },
    // what allowedBy() reads, kept out of the fact: each config's rules objects with their certainty, each pattern's base and style
    configs: linters.filter((l) => l.entries).map((l) => ({ file: l.file, base: l.base, entries: l.entries })),
    ignores,
    evidence, limits,
  }
}

// Our finding kind → the client rule names that report the same thing. Only certain pairs:
// - a design-lint finding keeps its rule name (fromOxlint drops `design(`): kind no-raw-color is rule design/no-raw-color.
// - the regex kind raw-color is the twin of design-lint's no-raw-color and no-style-color (grades.mjs HARD_CODED puts
//   all four in one signal), and palette-class of no-spectral-color (grades.mjs STOCK).
// - the other regex kinds (raw-type, raw-radius, raw-spacing, raw-size, raw-offset) also read CSS that design-lint never
//   reads: no rule. A suppression or an ignore that names no rule still applies to them.
/**
 * What a guard line may name for the repo's own design-lint: the rule prefix its config uses (design-lint's
 * plugin is `design`, so a config writes `design/no-raw-color`), and the rules its installed version exports, read as
 * text from node_modules/@evilmartians/design-lint (the keys of src/rules/index.js). rules is null when that text is not
 * read (a link out of the project, another layout), and rules_unread says why. Nothing is loaded.
 */
function installedRules(root, config) {
  const prefix = [...config.matchAll(/["'`]([\w-]+)\/([\w-]+)["'`]/g)].find((m) => DESIGN_RULES.has(m[2]))?.[1] ?? 'design'
  const dir = 'node_modules/@evilmartians/design-lint'
  if (!inside(root, dir) && isLink(root, 'node_modules')) return { rule_prefix: prefix, rules: null, rules_unread: 'node_modules is a link outside the project, so the installed design-lint is not read' }
  let version = null
  try { version = JSON.parse(readText(root, `${dir}/package.json`) ?? 'null')?.version ?? null } catch { /* not JSON */ }
  const keys = /export const rules\s*=\s*\{([^}]*)\}/.exec(readText(root, `${dir}/src/rules/index.js`) ?? '')?.[1]
  const rules = keys ? [...keys.matchAll(/["']([\w-]+)["']\s*:/g)].map((m) => m[1]) : []
  return rules.length ? { rule_prefix: prefix, version, rules } : { rule_prefix: prefix, version, rules: null, rules_unread: `the rule list of the installed design-lint${version ? ` ${version}` : ''} was not found` }
}
const isLink = (root, rel) => { try { return lstatSync(join(root, rel)).isSymbolicLink() } catch { return false } }
const DESIGN_RULES = new Set(['no-arbitrary-radius', 'no-arbitrary-typography', 'no-component-color-override', 'no-dark-variant', 'no-opacity-modifier', 'no-raw-color', 'no-spectral-color', 'no-style-color', 'no-undefined-token', 'no-useless-hover', 'token-constraints'])
export const clientRules = (kind) => (DESIGN_RULES.has(kind) ? [`design/${kind}`] : kind === 'raw-color' ? ['design/no-raw-color', 'design/no-style-color'] : kind === 'palette-class' ? ['design/no-spectral-color'] : [])
// (O1840) a repo's own plugin rule for colours, on in some block: a plugin/rule name of ESLint, oxlint or Biome whose
// rule part says colour, token or palette (`acme/no-color-literals`, `acme/theme-token-roles`). It is the repo's own
// gate for raw colours: its suppression comments allow a raw-color finding. Biome's own rule groups and design/ are not plugins.
const NOT_PLUGIN = new Set(['shadcn', 'better-tailwindcss', 'tailwindcss', 'design', 'a11y', 'complexity', 'correctness', 'nursery', 'performance', 'security', 'style', 'suspicious', 'source'])
export const ownColourRules = (linters) => [...new Set((Array.isArray(linters) ? linters : [])
  .filter((l) => ['ESLint', 'oxlint', 'oxlint JSON', 'Biome'].includes(l?.name))
  .flatMap((l) => [...(l.rules ?? []), ...(l.literal_rules ?? [])])
  .filter((r) => r?.state === 'on' && /^[@\w][\w@.-]*\/[\w-]+$/.test(String(r.rule)) && !NOT_PLUGIN.has(r.rule.split('/')[0]) && /colou?r|token|palette/i.test(r.rule.split('/').pop()))
  .map((r) => r.rule))]
const LINTED = /\.(tsx?|jsx?|mjs|cjs|mts|cts)$/

/** Is `rule` off for `file`, for sure? A literal "off" that applies, after which no read or unread entry turns it on. */
function offFor({ entries, base }, rule, file) {
  // a refused pattern in a block's own ignores counts as covering the file, so the block is not sure to apply
  const out = (e) => (e.ignores ?? []).some((pattern) => { const g = glob({ pattern, base }); return !g || g.test(file) })
  const applies = (e) => (e.files == null || matches(e.files, file, base)) && !out(e)
  const i = entries.findLastIndex((e) => e.rules?.[rule] === 'off' && e.certain && applies(e))
  return i >= 0 && !entries.slice(i + 1).some((e) => e.rules == null || (e.rules[rule] === 'on' && applies(e))) ? entries[i] : null
}

/**
 * Why the client's lint already allows a finding, or null. The first of: a path the client ignores, a suppression
 * comment that covers its line (one that names no rule, or names a rule of clientRules(kind) or, for raw-color, of
 * ownColourRules), a rule the client turned off for that file (every rule of clientRules(kind), or every one of the
 * repo's own colour rules, and only in a file oxlint or ESLint reads).
 * `cl` is what clientLint() returns.
 */
const IGNORED = new WeakMap() // clientLint() result → file → the ignore entry that covers it (kept off the result, which is written to the fact)
export function allowedBy(f, cl) {
  if (!cl || typeof f?.file !== 'string' || !f.file) return null
  // one ignore look-up per file: findings repeat files, and a file × patterns match is the costly part
  if (!IGNORED.has(cl)) IGNORED.set(cl, new Map())
  const seen = IGNORED.get(cl)
  if (!seen.has(f.file)) seen.set(f.file, cl.ignores.find((p) => glob(p)?.test(f.file)) ?? null)
  const ig = seen.get(f.file)
  if (ig) return { kind: 'ignore', ref: ig.pattern, source: ig.source }
  const own = f.kind === 'raw-color' ? ownColourRules(cl.lint.linters) : [], rules = [...clientRules(f.kind), ...own]
  if (Number.isInteger(f.line)) {
    const s = cl.lint.suppressions.find((x) => x.file === f.file && f.line >= x.covers[0] && f.line <= (x.covers[1] ?? Infinity) && (x.rule == null || rules.includes(x.rule)))
    if (s) return { kind: 'suppression', ref: `${s.file}:${s.line}`, rule: s.rule }
  }
  // the design-lint twins, or the repo's own colour rules: every rule of one group off for this file
  for (const group of [clientRules(f.kind), own]) {
    if (!group.length || !LINTED.test(f.file)) continue
    const off = group.map((r) => cl.configs.map((c) => [c, offFor(c, r, f.file)]).find(([, e]) => e))
    if (off.every(Boolean)) return { kind: 'rule-off', ref: group.join(' + '), source: [...new Set(off.map(([c, e]) => `${c.file}:${e.line}`))].join(', ') }
  }
  return null
}
