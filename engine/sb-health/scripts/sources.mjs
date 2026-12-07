// sb-tokens theme source: the CSS files that BOTH the app and the Storybook preview import and that
// declare custom properties. Found by following imports from the preview entry, so the editor writes
// exactly the files the app runs. `.storybook/workbench.json → tokens.sources` overrides the search.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { declarations } from './css.mjs'
// the Workbench settings reader: beside this file in the addon; the Design System Audit ships without it
const { workbenchSettings } = await import('./workbench-settings.mjs').catch(() => ({ workbenchSettings: () => ({}) }))

/**
 * A regular file's text, or null: not a FIFO or a device (a link to /dev/zero reads forever), at most `max` bytes, and
 * its real path inside `root`. Like safe-write.mjs readSafe, which the addon cannot
 * import (it is installed on its own), except that a link whose target is a regular file inside the project is read:
 * the panel writes a theme source through such a link, so the reader must see it too.
 */
export function readSafe(path, root, max = 4 << 20) {
  try {
    const st = statSync(path)
    return st.isFile() && st.size <= max && inside(path, root) ? readFileSync(path, 'utf8') : null
  } catch { return null }
}

/** Is `path`'s real path `root`'s real path or under it? False when either does not exist (safe-write.mjs within). */
export function inside(path, root) {
  try { const real = realpathSync(path), top = realpathSync(root); return real === top || real.startsWith(top + sep) } catch { return false }
}

const PREVIEW_NAMES = ['preview.tsx', 'preview.ts', 'preview.jsx', 'preview.js', 'preview.mjs']

const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

/** Relative or root-absolute `.css` paths a JS/TS module imports (bare package imports are skipped). */
function jsCssImports(code) {
  return [...stripComments(code).matchAll(/import\s+(?:[^'";]+?\s+from\s+)?['"]([^'"]+\.css)['"]/g)].map((m) => m[1])
}

/** `@import` targets of a CSS file: `@import './x.css'`, `@import url("./x.css") layer(…)`. */
function cssImports(code) {
  return [...stripComments(code).matchAll(/@import\s+(?:url\(\s*)?['"]?([^'")\s;]+)/g)].map((m) => m[1])
}

/**
 * `paths` from the root tsconfig and the files it references, as [prefix, folder] pairs. A Vite app
 * often keeps them only in `tsconfig.app.json`.
 * limit: reads `"@/*": ["./x/*"]` shapes with a regex, because a tsconfig is JSONC. An alias set
 * only in the Vite config is not seen; `tokens.sources` in workbench.json covers that case.
 */
export function pathAliases(root) {
  const read = (f) => readSafe(join(root, f), root) ?? ''
  const rootConfig = read('tsconfig.json')
  const files = ['tsconfig.json', ...[...rootConfig.matchAll(/"path"\s*:\s*"([^"]+)"/g)].map((m) => (m[1].endsWith('.json') ? m[1] : `${m[1]}/tsconfig.json`).replace(/^\.\//, '')), 'tsconfig.app.json']
  const pairs = []
  for (const f of new Set(files)) {
    for (const m of read(f).matchAll(/"([^"\s]+)\/\*"\s*:\s*\[\s*"([^"*]+)\/\*"/g)) if (!pairs.some(([p]) => p === `${m[1]}/`)) pairs.push([`${m[1]}/`, m[2]])
  }
  return pairs
}

/** A local import resolved to a file inside the project, or null for a package / missing file. */
function resolveLocal(spec, fromFile, root, aliases = []) {
  const alias = aliases.find(([prefix]) => spec.startsWith(prefix))
  if (alias) spec = `/${join(alias[1], spec.slice(alias[0].length))}`
  if (!spec.startsWith('.') && !spec.startsWith('/')) return null // package import (tailwindcss/theme …)
  const file = spec.startsWith('/') ? join(root, spec) : resolve(dirname(fromFile), spec)
  const path = file.endsWith('.css') ? file : `${file}.css`
  if (!existsSync(path)) return null
  const rel = relative(root, path)
  return rel.startsWith('..') || isAbsolute(rel) ? null : path
}

const readSettings = (root, configDir) => workbenchSettings(root, configDir)

/**
 * The theme-source files, as paths relative to `root`, in import order.
 * @returns {{ files: string[], via: 'settings' | 'imports', preview: string | null }}
 */
export function resolveThemeSources(root = process.cwd(), configDir = '.storybook') {
  const settings = readSettings(root, configDir)
  const listed = settings.tokens?.sources
  if (Array.isArray(listed) && listed.length) {
    // the setting is trusted only for files inside the project
    const files = listed.map((f) => resolve(root, f)).filter((f) => readSafe(f, root) !== null)
    return { files: files.map((f) => relative(root, f)), via: 'settings', preview: null }
  }

  const previewName = PREVIEW_NAMES.find((n) => existsSync(join(root, configDir, n)))
  if (!previewName) return { files: [], via: 'imports', preview: null }
  const preview = join(root, configDir, previewName)
  const darkSelectors = settings.figma?.darkSelectors

  const aliases = pathAliases(root)
  const seen = new Set()
  const files = []
  const entries = []
  const visit = (file) => {
    if (seen.has(file)) return
    seen.add(file)
    const css = readSafe(file, root)
    if (css === null) return
    if (declarations(css, darkSelectors).length) files.push(relative(root, file))
    for (const spec of cssImports(css)) {
      const next = resolveLocal(spec, file, root, aliases)
      if (next) visit(next)
    }
  }
  for (const spec of jsCssImports(readSafe(preview, root) ?? '')) {
    const file = resolveLocal(spec, preview, root, aliases)
    if (file) { entries.push(relative(root, file)); visit(file) }
  }
  return { files, entries, via: 'imports', preview: relative(root, preview) }
}

/**
 * designLint throws unless a token file defines --color-* in a Tailwind v4 `@theme` block, and a throw
 * stops oxlint on every file. sb-health then runs oxlint instead of its fallback, so writing a config
 * here would remove the check that works (measured on a `:root` sheet and on an empty list).
 * limit: follows one level of relative @import; a deeper chain is refused, and the printed lines
 * say how to write the config by hand.
 */
export function hasThemeBlock(root, files) {
  const read = (f) => readSafe(f, root) ?? ''
  return files.some((f) => {
    const path = join(root, f)
    const css = read(path)
    if (css.includes('@theme')) return true
    return [...css.matchAll(/@import\s+["'](\.[^"']+)["']/g)].some((m) => read(join(dirname(path), m[1])).includes('@theme'))
  })
}

/**
 * The files design-lint reads. Tailwind's own `text-sm` is known only through `@import "tailwindcss"`,
 * and that line sits in a CSS entry, which `resolveThemeSources` leaves out because it declares no
 * token. Without it the defaults read as undefined.
 */
export function lintTokenFiles(root, { files = [], entries = [] }) {
  const read = (f) => readSafe(join(root, f), root) ?? ''
  const entry = entries.find((f) => /@import\s+["']tailwindcss/.test(read(f)))
  if (!entry) return files
  const reached = new Set([...read(entry).matchAll(/@import\s+["'](\.[^"']+)["']/g)].map((m) => relative(root, resolve(root, dirname(entry), m[1]))))
  return [entry, ...files.filter((f) => f !== entry && !reached.has(f))]
}
