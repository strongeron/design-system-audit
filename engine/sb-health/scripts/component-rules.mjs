#!/usr/bin/env node
// Did this file use the index? Two checks a token linter cannot make, because they are about the
// project's own components: a native element where the project has a component for it, and a new
// component that repeats one that exists. Warnings: a native <a> can be the right call.
//
//   node component-rules.mjs <root> <file> ...   prints kind, severity, file, line, message, fix
//
// limit: a regex over comment-stripped source, not an AST. It can read a tag inside a string. The
// upgrade is an oxlint JS plugin, once a false alarm shows up in a real run.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { row } from './lint-source.mjs'

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'storybook-static', '.next', 'coverage', '.git', '.turbo', 'sb-shared', 'stories'])
// The fallback, used when no contract says which component stands for a native element.
const NATIVE = { button: ['Button'], input: ['Input', 'TextField'], select: ['Select'], textarea: ['Textarea', 'TextArea'], dialog: ['Dialog', 'Modal'], a: ['Link'], table: ['Table'] }
const TAGS = Object.keys(NATIVE)

/**
 * The native-element map, from the contracts first. A contract says it stands for a native
 * element only when its `## Also known as` lists the tag (`<button>`): an explicit claim, never inferred from the
 * name. A tag no contract claims keeps the fallback above.
 */
export function nativeMap(contracts = []) {
  const map = { ...NATIVE }
  const claimed = {}
  for (const c of contracts) {
    for (const a of c.aliases ?? []) {
      const tag = /^<([a-z]+)>$/.exec(String(a).trim())?.[1]
      if (tag && TAGS.includes(tag)) (claimed[tag] ??= []).push(c.title ?? c.id)
    }
  }
  return { ...map, ...claimed }
}

/**
 * The alternatives a contract names in `## When not to use`: a Markdown link to a contract file or a code span
 * `components/<id>` that resolves. A bullet that names a part (`Use StatusBadge`, `ui/status-badge.tsx`) with no
 * contract is a gap: the alternative exists, and nothing says what it is for.
 */
export function whenNotToUse(contract, known = new Set()) {
  const section = (contract.sections ?? []).find((s) => /^when not to use$/i.test(s.heading))
  if (!section) return []
  return section.markdown.split('\n').map((l) => /^\s*[-*] +(.+?)\s*$/.exec(l)?.[1]).filter(Boolean).map((text) => {
    const ids = [...text.matchAll(/\]\((?:\.\.\/)*components\/([a-z0-9-]+)\.md\)/g), ...text.matchAll(/`components\/([a-z0-9-]+)`/g)].map((m) => m[1]).filter((id) => known.has(id))
    const part = /\bUse ([A-Z][A-Za-z0-9]+)/.exec(text)?.[1] ?? /`[^`]*\/([a-z0-9-]+)\.[jt]sx`/.exec(text)?.[1] ?? null
    return { text, alternatives: [...new Set(ids)], part: ids.length ? null : part }
  })
}
// PascalCase or kebab-case files (`Button.tsx`, `ui/status-badge.tsx`): a Rails + Inertia app names its 285 files in kebab-case,
// and a PascalCase-only test saw 9 of them (H35)
const IS_COMPONENT = /(^|\/)([A-Z][A-Za-z0-9]*|[a-z][a-z0-9]*(-[a-z0-9]+)*)\.(tsx|jsx)$/
const IS_TEST = /\.(stories|test|spec)\./

/** The project's components, read from disk, so that one written a minute ago counts. */
export function componentsIn(root) {
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isSymbolicLink() || SKIP_DIRS.has(e.name)) return []
    const p = join(dir, e.name)
    return e.isDirectory() ? walk(p) : IS_COMPONENT.test(p) && !IS_TEST.test(p) ? [relative(root, p)] : []
  })
  const dirs = ['src', 'app'].filter((d) => statSync(join(root, d), { throwIfNoEntry: false })?.isDirectory())
  return dirs.flatMap((d) => walk(join(root, d)))
}

/** A file's component name: `status-badge.tsx` → `StatusBadge`; an `index` file takes its folder's name. */
const nameOf = (file) => {
  const parts = file.split('/')
  const base = basename(file).replace(/\.[^.]+$/, '')
  const word = base === 'index' && parts.length > 1 ? parts[parts.length - 2] : base
  return word.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')
}
// Button2, ButtonV2, NewButton, ButtonCopy: one component under a name that hides it
const stem = (name) => name.replace(/^(New|My|Custom)(?=[A-Z])/, '').replace(/(V?\d+|New|Copy|Alt|Old)$/, '').toLowerCase()

export function componentFindings(source, file, components = [], contracts = []) {
  const others = components.filter((c) => c !== file)
  const own = nameOf(file)
  const out = []
  const native = nativeMap(contracts)
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|\s)\/\/.*$/gm, '$1')
  clean.split('\n').forEach((text, i) => {
    for (const m of text.matchAll(/<(button|input|select|textarea|dialog|a|table)(?=[\s/>]|$)/g)) {
      const have = others.find((c) => native[m[1]].includes(nameOf(c)))
      if (have && !native[m[1]].includes(own)) {
        out.push({ kind: 'component-not-reused', severity: 'warning', file, line: i + 1,
          message: `<${m[1]}> where the project has ${nameOf(have)} (${have})`, fix: `Use ${nameOf(have)}, or say why the native element is right here` })
      }
    }
  })
  // a part this file renders whose contract names alternatives: one reminder per part, for the reviewer to
  // check the situation against the contract (the situation itself is not something a regex can see)
  const known = new Set(contracts.map((c) => c.id))
  for (const c of contracts) {
    const name = c.title ?? c.id
    if (!new RegExp(`<${name}[\\s/>.]`).test(clean)) continue
    const alts = [...new Set(whenNotToUse(c, known).flatMap((b) => b.alternatives))]
    if (alts.length) {
      out.push({ kind: 'when-not-used', severity: 'info', file, line: 1,
        message: `${name} is used here; its contract names ${alts.map((a) => `components/${a}`).join(', ')} for the cases it is not for`,
        fix: `Read ${c.file ?? 'its contract'} "When not to use" against this use` })
    }
  }
  const twin = others.find((c) => stem(nameOf(c)) === stem(own))
  if (twin) {
    out.push({ kind: 'duplicate-component', severity: 'warning', file, line: 1,
      message: `${own} repeats ${nameOf(twin)} (${twin})`, fix: `Extend ${nameOf(twin)}, or name what makes this one different` })
  }
  return out
}

const isEntry = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (isEntry()) {
  const [root = '.', ...files] = process.argv.slice(2)
  if (root === '--help' || root === '-h') { console.log('usage: node component-rules.mjs <root> <file> ...'); process.exit(0) }
  const abs = resolve(root)
  const components = componentsIn(abs)
  const cj = join(abs, '.storybook/contracts.json')
  let contracts = []
  try { contracts = existsSync(cj) ? (JSON.parse(readFileSync(cj, 'utf8')).contracts ?? []) : [] } catch { /* no contracts: the fallback map */ }
  const rows = files.filter((f) => /\.(tsx|jsx)$/.test(f) && !IS_TEST.test(f)).flatMap((f) => {
    const rel = relative(abs, resolve(abs, f))
    return componentFindings(readFileSync(join(abs, rel), 'utf8'), rel, components, contracts)
  }).map((f) => row([f.kind, f.severity, f.file, f.line, f.message, f.fix]))
  if (rows.length) process.stdout.write(`${rows.join('\n')}\n`)
}
