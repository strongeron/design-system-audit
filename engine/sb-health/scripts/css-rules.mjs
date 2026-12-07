#!/usr/bin/env node
// The source rules for .css files: raw colours, raw spacing, size, type, offset and radius, a var() nothing declares. design-lint does
// not read CSS (its README lists this as a limit) and our regex steps read TSX, so a `.card { color:
// #f0f }` had no check at all. This reads declarations with the same walker the panel
// writes through, so a comment or a nested @media is handled the way the writer handles it.
//
//   node css-rules.mjs <root> <file-or-dir> ...   prints kind, severity, file, line, message, fix, value
//
// Warnings for one release: a broad new rule must not turn an existing project's build red on upgrade.
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { styleDeclarations } from './css.mjs'
import { row } from './lint-source.mjs'
import { inside, readSafe } from './sources.mjs'

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'storybook-static', '.next', '.git', '.turbo', 'sb-shared'])
// `coverage/` is a test report only at the project's top, as in file_scope.py: src/pages/admin/coverage/ is a page
const isReport = (root, f) => /^coverage\//.test(relative(root, f))
const COLOR_PROP = /^(color|background(-color)?|border(-(top|right|bottom|left|block|inline))?(-color)?|outline(-color)?|fill|stroke|caret-color|accent-color|box-shadow|text-shadow|text-decoration(-color)?)$/
// Each family is its own kind, as in the TSX steps of validate-design-system.sh. A corner is a radius,
// not spacing. The `font` shorthand holds a type size (`font: 600 14px/1.2 sans-serif`), and a unitless line-height is
// a type value too (`line-height: 1.45`), as the .astro <style> scan already reads it.
const LENGTH_KINDS = [
  ['raw-spacing', 'spacing', /^((margin|padding)(-.+)?|(row-|column-)?gap)$/],
  ['raw-radius', 'radius', /^border(-.+)?-radius$/],
  ['raw-type', 'type', /^(font|font-size|letter-spacing|line-height)$/],
  ['raw-size', 'size', /^((min-|max-)?(width|height|inline-size|block-size))$/],
  ['raw-offset', 'offset', /^(top|right|bottom|left|inset(-.+)?|outline-offset)$/],
]
const RAW_COLOR = /#[0-9a-fA-F]{3,8}\b|\b(rgba?|hsla?|oklch|oklab|lab|lch)\(\s*[0-9.]/
// limit: the common names, not all 148. A rarer one passes until someone hits it.
const NAMED = /(^|\s)(red|blue|green|yellow|orange|purple|pink|black|white|gray|grey|brown|cyan|magenta|teal|navy|silver|gold)(\s|$)/i
// the colour a raw-colour finding paints, for its value: the colour plan groups raw colours by value.
// (O1907) literal channels, then an alpha after `/` that may hold two levels of brackets: oklch(0 0 0 / calc(0.08 * var(--d))).
// Each repeat starts with a bracket or a non-bracket, never both, so the match is linear in the value's length.
const COLOUR_TEXT = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\([^()/]*(?:\/(?:[^()]|\((?:[^()]|\([^()]*\))*\))*)?\)/
// A percentage is a hand-picked proportion (`width: 22%`), as `left-[27%]` is in a class; 0%, 50% and 100% are the
// layout words (none, half, all). limit: `ch` is read, other font-relative units (ex, cap, lh) are not.
const RAW_LENGTH = /(^|[\s(,])-?(\d*\.)?\d+(px|rem|em|ch|%)(?![\w-])/g
const UNITLESS = /^-?(\d*\.)?\d+$/
// Tailwind declares these itself, so a sheet that imports it can read them with no declaration of its own.
// Its colour family is only the palette, so var(--color-typo) still counts as undefined.
// limit: the other families are matched by prefix, so a typo in var(--text-…) passes in a Tailwind project.
const TAILWIND_OWN = /^--(tw-|spacing$|text-|font-|radius-|shadow-|ease-|animate-|container-|breakpoint-|leading-|tracking-|blur-|perspective-|aspect-|inset-|default-|color-(white|black|(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d+)$)/

const isZero = (m) => /^-?(0*\.)?0+(px|rem|em|ch|%)$|^(50|100)%$/.test(m.trim().replace(/^[(,]/, ''))
/** `var(--x, 12px)` of a declared --x is the token: its fallback is not the value. An undeclared one paints the fallback. */
function withoutFallbacks(value, declared) {
  let out = value
  for (let i = out.indexOf('var('); i >= 0; i = out.indexOf('var(', i + 4)) {
    const m = /^var\(\s*(--[a-zA-Z0-9_-]+)\s*,/.exec(out.slice(i))
    if (!m || !declared.has(m[1])) continue
    let depth = 0, j = i + 3
    for (; j < out.length; j++) { if (out[j] === '(') depth++; else if (out[j] === ')' && --depth === 0) break }
    out = `${out.slice(0, i)}var(${m[1]})${out.slice(j + 1)}`
  }
  return out
}
const lineOf = (css, offset) => css.slice(0, offset).split('\n').length

/** Every name a sheet or a component assigns: `--x:` anywhere, comments stripped. Not every mention (S7). */
export function declaredIn(text) {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, '')
  return [...clean.matchAll(/(--[a-zA-Z0-9_-]+)["']?\s*:/g)].map((m) => m[1])
}

/** The findings in one sheet. `theme` is a token source: its literals ARE the design system. */
export function cssFindings(css, file, { declared = new Set(), tailwind = false, theme = false, prefix = '' } = {}) {
  const out = []
  const add = (kind, line, message, fix, value) => out.push({ kind, severity: 'warning', file, line, message, fix, ...(value ? { value } : {}) })
  for (const d of styleDeclarations(css)) {
    if (d.name.startsWith('--')) continue
    const where = `${d.selector} { ${d.name}: ${d.value} }`
    if (!theme) {
      const value = withoutFallbacks(d.value, declared)
      if (COLOR_PROP.test(d.name) && (RAW_COLOR.test(value) || NAMED.test(value))) {
        const colour = COLOUR_TEXT.exec(value)?.[0] ?? NAMED.exec(value)?.[2]
        // the line the colour is on, from its offset in the sheet: a multi-line value (`linear-gradient(` then one stop
        // per line, or `box-shadow:` with the value on the next line) and the evidence line must name the colour
        const at = colour ? d.value.indexOf(colour) : -1
        add('raw-color', at >= 0 ? lineOf(css, d.start + at) : d.line, `Raw colour in CSS: ${where}`, 'Replace it with var(--color-…)', colour)
      }
      const length = LENGTH_KINDS.find(([, , re]) => re.test(d.name))
      const unitless = d.name === 'line-height' && UNITLESS.test(value.trim()) && !/^-?0*\.?0+$/.test(value.trim())
      if (length && (unitless || [...value.matchAll(RAW_LENGTH)].some((m) => !isZero(m[0])))) {
        add(length[0], d.line, `Raw ${length[1]} in CSS: ${where}`, 'Replace it with var(--space-…), var(--radius-…), var(--size-…) or a type token')
      }
    }
    // var(--x, fallback) of an undeclared --x is broken too: the fallback paints, not the token. The TSX and .astro
    // step reports it, so a sheet must as well, or a fix of that task leaves the sheet's lines behind.
    for (const m of d.value.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*[,)]/g)) {
      if (!declared.has(m[1]) && !(tailwind && TAILWIND_OWN.test(m[1])) && !(prefix && m[1].startsWith(prefix))) {
        add('undefined-token', d.line, `References ${m[1]} but nothing declares it: ${where}`, `Declare ${m[1]}, or use a token that exists`)
      }
    }
  }
  return out
}

// The repo is untrusted: a root given as a link (src -> ..) is walked only if its real path stays in the
// project. Below it no link is followed; each file is read through readSafe, so a device or a huge file is not read.
function filesUnder(path, keep, root) {
  const stat = statSync(path, { throwIfNoEntry: false })
  if (!stat || !inside(path, root)) return []
  if (stat.isFile()) return keep(path) ? [path] : []
  if (!stat.isDirectory()) return []
  return readdirSync(path, { withFileTypes: true }).flatMap((e) =>
    (SKIP_DIRS.has(e.name) || e.isSymbolicLink() ? [] : filesUnder(join(path, e.name), keep, root)))
}

const SOURCE = (f) => /\.(css|tsx|jsx|ts|js)$/.test(f) && !/\.(stories|test)\./.test(f)

/** What the whole project declares, read from its source dirs, however few files were asked about. */
export function projectFacts(root) {
  const dirs = ['src', 'app', 'styles', '.storybook'].map((d) => join(root, d)).filter(existsSync)
  const files = dirs.flatMap((d) => filesUnder(d, SOURCE, root)).filter((f) => !isReport(root, f))
  const declared = new Set()
  let tailwind = false
  for (const f of files) {
    const text = readSafe(f, root) ?? ''
    for (const n of declaredIn(text)) declared.add(n)
    if (f.endsWith('.css') && /@import\s+["']tailwindcss|@theme\b|@tailwind\b/.test(text)) tailwind = true
  }
  return { declared, tailwind }
}

// The sheets the app loads from outside the scan roots: `<link href="/css/x.css">`, served from public/, or
// `import "../styles/x.css"`. The same rule, regex and one hop as token-usage.py's _read_all, so the values and the
// tokens facts read the same sheets. limit: one hop, from scanned files only; a sheet another loaded sheet
// @imports is not followed.
const LOADED = /(?:href=|import\s+|@import\s+(?:url\()?)["']([^"'\s]+\.css)["']/g
export function loadedSheets(root, sources) {
  const out = []
  for (const f of sources) {
    for (const [, ref] of (readSafe(f, root) ?? '').matchAll(LOADED)) {
      const cands = ref.startsWith('/') ? [join(root, 'public', ref), join(root, ref)] : [resolve(dirname(f), ref)]
      // a sheet linked in from outside the project, or a link to a device, is not read
      const hit = cands.find((c) => readSafe(c, root) !== null)
      if (hit && !out.includes(hit)) out.push(hit)
    }
  }
  return out
}

export function scan(root, paths) {
  const { declared, tailwind } = projectFacts(root)
  // sb-health passes names declared outside CSS: Astro's fonts API, a <style> block, setProperty
  for (const n of (process.env.SB_CSS_DECLARED ?? '').split('\n')) if (n) declared.add(n)
  const keep = (f) => f.endsWith('.css') && !f.includes('/stories/') && !isReport(root, f)
  const files = paths.flatMap((p) => filesUnder(resolve(root, p), keep, root))
  const sources = paths.flatMap((p) => filesUnder(resolve(root, p), (f) => /\.(css|tsx|jsx|ts|js|astro|html)$/.test(f) && !/\.(stories|test)\./.test(f) && !isReport(root, f), root))
  for (const f of loadedSheets(root, sources)) if (keep(f) && !files.includes(f)) files.push(f)
  // a CSS module that only stories import is the catalogue's, not the app's (a storyLayout.module.css)
  const stories = paths.flatMap((p) => filesUnder(resolve(root, p), (f) => /\.(stories|story)\.[jt]sx?$/.test(f), root))
  const mentions = (list, base) => list.some((f) => (readSafe(f, root) ?? '').includes(base))
  for (let i = files.length - 1; i >= 0; i--) {
    const base = basename(files[i])
    if (/\.module\.css$/.test(base) && !mentions(sources.filter((f) => f !== files[i]), base) && mentions(stories, base)) files.splice(i, 1)
  }
  // every sheet this scan reads declares its own names, a loaded sheet in public/ too (adonis landing-page/index.css)
  for (const f of files) for (const n of declaredIn(readSafe(f, root) ?? '')) declared.add(n)
  const prefix = process.env.SB_CSS_DECLARED_PREFIX ?? ''
  return files.flatMap((f) => {
    const file = relative(root, f)
    // A token file by its name keeps its literals. An app sheet that also declares tokens (globals.css, app.css)
    // is not one: its custom properties are tokens, its other literals are values.
    const theme = /(^|\/)[^/]*(tokens?|theme)[^/]*\.css$/.test(file)
    return cssFindings(readSafe(f, root) ?? '', file, { declared, tailwind, theme, prefix })
  })
}

// Symlink-proof, for the reason wire-lint.mjs records: every skill is installed as a symlink.
const isEntry = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (isEntry()) {
  const [root = '.', ...paths] = process.argv.slice(2)
  if (root === '--help' || root === '-h') { console.log('usage: node css-rules.mjs <root> <file-or-dir> ...'); process.exit(0) }
  const rows = scan(resolve(root), paths.length ? paths : ['src'])
    .map((f) => row([f.kind, f.severity, f.file, f.line, f.message, f.fix, f.value ?? '']))
  if (rows.length) process.stdout.write(`${rows.join('\n')}\n`)
}
