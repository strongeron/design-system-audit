// One pass over a finished health report, whichever rule wrote each row. Pure except for the CLI at the end.
//
//   node finding-meta.mjs <report.json> [--extra rows]   rewrites the report in place; the extra rows are
//                                                        kind, severity, file, line, message, fix, per line
//
// The fields are optional for every reader of this JSON. A check that did not judge something says so.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { declarations } from './css.mjs'
import { SEP } from './lint-source.mjs'
import { fitsProp, kindOfName, layerOf } from './roles.mjs'
import { readSafe, resolveThemeSources } from './sources.mjs'

const COLOR_LITERAL = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\([^)]*\)/g
const COLOR_KINDS = new Set(['raw-color', 'no-raw-color'])
// These messages hold a count that moves by itself, and the row is the same row.
const COUNT_IN_MESSAGE = new Set(['stale-inventory', 'icon-consistency'])
const UNDEFINED_KINDS = new Set(['undefined-token', 'no-undefined-token'])

/** A name built at run time has no fixed spelling, so "nothing declares it" would be a guess. */
function dynamicName(finding) {
  if (!UNDEFINED_KINDS.has(finding.kind)) return null
  const message = String(finding.message ?? '')
  const name = message.match(/--[\w-]*-(?![\w-])/)?.[0] ?? (message.includes('${') ? message.match(/\S*\$\{\S*/)?.[0] : null)
  return name ?? null
}

/** What a row is about, in a form that a whitespace edit or a moved line does not change. */
function valueOf(f) {
  const message = String(f.message ?? '').trim().replace(/\s+/g, ' ')
  if (COLOR_KINDS.has(f.kind)) {
    const found = String(f.value ?? message).match(COLOR_LITERAL)
    if (found) return found.map((c) => c.toLowerCase().replace(/\s+/g, '')).sort().join(' ')
  }
  if (f.value) return String(f.value).trim().replace(/\s+/g, ' ')
  return COUNT_IN_MESSAGE.has(f.kind) ? message.replace(/\d+/g, 'N') : message
}

/** A row's identity: file, kind and value, and no line number. The same value twice gives the same id. */
export function findingId(f, cwd = '') {
  const file = String(f.file ?? '').replace(/^\.\//, '').replace(cwd && `${cwd}/`, '')
  return createHash('sha256').update([file, f.kind, valueOf(f)].join('\0')).digest('hex').slice(0, 16)
}

/** Hex, rgb() or hsl() as { r, g, b, a }. Anything else is null, and a null is not judged. */
export function parseColor(text) {
  const c = String(text).trim().toLowerCase()
  const hex = c.match(/^#([0-9a-f]{3,8})$/)?.[1]
  if (hex) {
    if (![3, 4, 6, 8].includes(hex.length)) return null
    const full = hex.length < 6 ? [...hex].map((h) => h + h).join('') : hex
    const n = (i) => parseInt(full.slice(i, i + 2), 16)
    return { r: n(0), g: n(2), b: n(4), a: full.length === 8 ? round(n(6) / 255) : 1 }
  }
  const fn = c.match(/^(rgb|hsl)a?\(([^)]*)\)$/)
  if (!fn) return null
  const parts = fn[2].split(/[\s,/]+/).filter(Boolean)
  if (parts.length < 3 || parts.length > 4 || parts.some((p) => !/^-?[\d.]+(%|deg)?$/.test(p))) return null
  const a = parts[3] === undefined ? 1 : round(parseFloat(parts[3]) / (parts[3].endsWith('%') ? 100 : 1))
  if (fn[1] === 'rgb') {
    const [r, g, b] = parts.slice(0, 3).map((p) => (p.endsWith('%') ? parseFloat(p) * 2.55 : parseFloat(p)))
    return { r: Math.round(r), g: Math.round(g), b: Math.round(b), a }
  }
  const [h, s, l] = [parseFloat(parts[0]), parseFloat(parts[1]) / 100, parseFloat(parts[2]) / 100]
  const f = (n) => {
    const k = (n + h / 30) % 12
    return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
  }
  return { r: f(0), g: f(8), b: f(4), a }
}
const round = (n) => Math.round(n * 1000) / 1000

// A colour token with one of these holds no colour, so a literal cannot equal it.
const NO_HUE = /^(transparent|currentcolor|inherit|initial|unset|none)$/i

/**
 * The project's colour tokens, resolved through var() links. `unread` counts the ones written in a form
 * parseColor does not take: with those present, "no token has this colour" would be a guess.
 */
export function tokenTable(root) {
  const declared = new Map()
  for (const file of resolveThemeSources(root).files) {
    for (const d of declarations(readSafe(join(root, file), root) ?? '')) {
      if (d.scope !== 'dark' && !declared.has(d.name)) declared.set(d.name, d.value)
    }
  }
  const resolve = (value, hops = 0) => {
    const link = value.match(/^var\(\s*(--[\w-]+)\s*\)$/)?.[1]
    return link && hops < 10 && declared.has(link) ? resolve(declared.get(link), hops + 1) : value
  }
  const colors = []
  let unread = 0
  for (const [name, value] of declared) {
    const final = resolve(value)
    const color = parseColor(final)
    if (color) colors.push({ name, ...color })
    else if (kindOfName(name) === 'color' && !NO_HUE.test(final)) unread++
  }
  return { colors, unread }
}

// limit: 12 RGB units by eye on one demo, on no measured judgement. A person can move it if a near row is wrong.
const NEAR = 12
const LAYER_RANK = { semantic: 0, scale: 1, raw: 2 }
const kebab = (prop) => String(prop ?? '').replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)

/** Among tokens that fit equally: the property's family first, then the semantic layer over the raw one. */
const best = (tokens, prop) => [...tokens].sort((a, b) =>
  Number(fitsProp(prop, b.name)) - Number(fitsProp(prop, a.name)) || LAYER_RANK[layerOf(a.name)] - LAYER_RANK[layerOf(b.name)])[0]

const distance = (a, b) => Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b)

/** One literal against the tokens: exact, near, novel, or null when it cannot be judged. */
export function relationOf(literal, prop, { colors, unread }) {
  const color = parseColor(literal)
  if (!color) return { relation: null, reason: `${literal} is not hex, rgb() or hsl()` }
  const same = colors.filter((t) => distance(t, color) === 0)
  const exact = same.filter((t) => t.a === color.a)
  if (exact.length) {
    const { name } = best(exact, prop)
    return { relation: 'exact', token: name }
  }
  if (same.length) {
    const { name } = best(same, prop)
    return { relation: 'near', token: name, otherAlpha: true }
  }
  const near = colors.map((t) => ({ ...t, d: distance(t, color) })).filter((t) => t.d <= NEAR)
  if (near.length) {
    const low = Math.min(...near.map((t) => t.d))
    const token = best(near.filter((t) => t.d === low), prop)
    return { relation: 'near', token: token.name, ...(token.a === color.a ? {} : { otherAlpha: true }) }
  }
  if (unread) return { relation: null, reason: `${unread} colour token(s) use a form this check cannot read, so it cannot say that ${literal} is new` }
  return { relation: 'novel' }
}

const WORST = ['novel', 'near', 'exact']

/**
 * A raw colour row with its relation. The severity stays. Only a row with one colour that equals a token gets
 * new fix text: in 6 sessions with the colour on the edited line, it took 4, 5, 5 turns against 7, 6, 6, as it
 * names the token. The same test on near and novel rows showed no gain, so those keep the text they had.
 */
function withRelation(f, table) {
  const literals = String(f.value ?? f.message ?? '').match(COLOR_LITERAL) ?? []
  const prop = f.prop ? kebab(f.prop) : String(f.message ?? '').match(/\{\s*([a-z-]+)\s*:/)?.[1] ?? 'color'
  const results = literals.map((l) => relationOf(l, prop, table))
  const open = results.find((r) => !r.relation)
  if (!literals.length || open) {
    return { row: { ...f, relation: 'not-judged' }, reason: open?.reason ?? 'this colour is a name, and not hex, rgb() or hsl()' }
  }
  const worst = results.sort((a, b) => WORST.indexOf(a.relation) - WORST.indexOf(b.relation))[0]
  const fix = worst.relation === 'exact' && results.length === 1 ? { fix: `Use var(${worst.token}). This value equals that token.` } : {}
  return { row: { ...f, relation: worst.relation, ...(worst.token ? { token: worst.token } : {}), ...(worst.otherAlpha ? { otherAlpha: true } : {}), ...fix } }
}

/** The same report with the fields added and the counts made true. A second pass adds nothing twice. */
export function annotate(report, { cwd = '', table = { colors: [], unread: 0 } } = {}) {
  const findings = []
  const notJudged = [...(report.notJudged ?? [])]
  for (const f of report.findings ?? []) {
    const name = dynamicName(f)
    if (name) notJudged.push({ kind: f.kind, file: f.file, line: f.line, name, reason: `${name} is a name built at run time, so no rule can say if it is declared` })
    else if (COLOR_KINDS.has(f.kind) && !f.relation) {
      const { row, reason } = withRelation(f, table)
      // it stays in findings: a colour this cannot read must still stop an agent
      if (reason) notJudged.push({ kind: f.kind, file: f.file, line: f.line, kept: true, reason })
      findings.push({ ...row, id: findingId(f, cwd) })
    } else findings.push({ ...f, id: findingId(f, cwd) })
  }
  const count = (severity) => findings.filter((f) => f.severity === severity).length
  return {
    ...report,
    findings,
    notJudged,
    summary: { ...report.summary, total: findings.length, errors: count('error'), warnings: count('warning'), info: count('info'), notJudged: notJudged.length },
  }
}


// Symlink-proof, for the reason wire-lint.mjs records: every skill is installed as a symlink.
const isEntry = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (isEntry()) {
  const [path, flag, extraPath] = process.argv.slice(2)
  if (!path) { console.error('usage: node finding-meta.mjs <report.json> [--extra rows]'); process.exit(2) }
  const report = JSON.parse(readFileSync(path, 'utf8'))
  if (flag === '--extra' && existsSync(extraPath)) {
    for (const row of readFileSync(extraPath, 'utf8').split('\n')) {
      const p = row.split(SEP)
      if (p.length < 5) continue
      const [kind, severity, file, line, message, fix] = p
      report.findings = [...(report.findings ?? []), { kind, severity, file, line, message, fix }]
    }
  }
  const needsTable = report.findings?.some((f) => COLOR_KINDS.has(f.kind) && !f.relation)
  const next = annotate(report, { cwd: process.cwd(), table: needsTable ? tokenTable(process.cwd()) : undefined })
  writeFileSync(`${path}.meta`, JSON.stringify(next, null, 2))
  renameSync(`${path}.meta`, path)
}
