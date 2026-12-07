// written-rules.mjs — the client's own written rules, checked against what the audit measured.
//
// A written rule is a line in the client's agent or design docs that says how UI code must be written ("never
// hardcode hex values"). The docs are read as text, never run. A line is judged only when it has a rule word AND names
// something a fact measures; the verdict comes from that fact's records, never from a model:
//   raw colours    values, kinds raw-color / no-raw-color / no-style-color
//   palette classes values, kinds palette-class / no-spectral-color
//   raw sizes      values, kinds raw-spacing / raw-size / raw-type / raw-offset / raw-radius and design-lint's arbitrary rules
//   native tags    raw-tags (not judged when raw-tags was not measured)
//   a component    families: "use <Button>" is broken while the Button family has a copy
// DESIGN.md colour claims: a hex the doc names that no declared token holds (judged only when some token holds a hex).
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { HARD_CODED, HARD_CODED_COLOUR, STOCK } from './grades.mjs'
import { inside } from './client-lint.mjs'
import { EXACT, deltaE, parseColour } from './colour-map.mjs'

export const DOCS = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'DESIGN.md', 'CONVENTIONS.md', '.github/copilot-instructions.md', '.cursorrules']
const MAX = 1_000_000, MAX_RECORDS = 400
const RULE_WORD = /\b(?:never|don['’]t|do not|avoid|instead of|must(?: not)?|always|only use|not allowed|forbidden|prefer)\b/i
const SIZE_KINDS = new Set([...HARD_CODED].filter((k) => !HARD_CODED_COLOUR.has(k)))
// what a line names → which records break it. Words only: a hex value in a line is a colour ("Ink (#2a2419): never
// pure black"), not a rule about raw colours.
export const TERMS = [
  { kind: 'raw-colour', re: /\bhex(?:adecimal)? (?:values?|codes?|colou?rs?|literals?)\b|\bhard-?cod(?:e|ed|ing)(?: \w+)? (?:colou?rs?|hex)\b|\braw colou?rs?\b|\b(?:literal|inline) colou?rs?\b/i, fact: 'values', match: (r) => HARD_CODED_COLOUR.has(r.kind) },
  { kind: 'palette-class', re: /\bpalette class(?:es)?\b|\btailwind(?:'s)? (?:default |stock )?colou?rs?\b|\b(?:bg|text|border)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d{2,3}\b/i, fact: 'values', match: (r) => STOCK.has(r.kind) },
  { kind: 'raw-size', re: /\bmagic numbers?\b|\barbitrary values?\b|\bhard-?cod(?:e|ed|ing) (?:sizes?|spacing|values?|pixels?)\b|\braw (?:px|pixel|spacing|sizes?)\b/i, fact: 'values', match: (r) => SIZE_KINDS.has(r.kind) },
  { kind: 'native-tag', re: /<(?:button|a|input|select|dialog)\b[^>]*>|\bnative (?:html )?(?:buttons?|tags?|elements?)\b|\braw (?:html )?(?:tags?|elements?)\b/i, fact: 'raw-tags', match: () => true },
]
const USE_PART = /\buse\s+(?:the\s+)?`?<?([A-Z][A-Za-z0-9]+)>?`?/g
// a forbidding word before the term, in the same clause: "never hardcode hex", "avoid palette classes", "tokens instead
// of hex". "Prefer native <dialog>" and "always use hex in tokens.css" ask FOR the thing, so they are not judged as bans.
const NEG = /\b(?:never|don['’]t|do not|avoid|no|not|must not|not allowed|forbidden|instead of|without)\b/i
const clauseBefore = (line, at) => line.slice(0, at).split(/[;.!?]|\bbut\b/).pop()
const forbids = (line, re) => { const m = re.exec(line); return Boolean(m && NEG.test(clauseBefore(line, m.index))) }
/** The part a line tells you to use: the first "use X" whose own clause has no forbidding word ("Don't use A; use B" → B). */
const usePart = (line) => [...line.matchAll(USE_PART)].find((m) => !NEG.test(clauseBefore(line, m.index)))?.[1] ?? null

// a colour after a negation on its line ("never `#000`", "Nothing is `#fff`", "was `#000`") is a forbidden or old
// colour, not a claim (astro6-react DESIGN.md, 2026-11-26)
export const NOT = /\b(?:never|not|no|nothing|don['’]t|do not|avoid|instead of|was|were|used to)\b/i
// a 6-digit hex, a 3-digit one in quotes or backticks ("#123" after "issue" is an issue number), or a colour function
export const COLOUR = /#[0-9a-f]{6}\b|(?<=[`'"])#[0-9a-f]{3}(?=[`'"])|\b(?:rgba?|hsla?|oklch|oklab)\([^)]*\)/gi
/** Text of a regular project file, or null: a link, a huge file or a path out of the project is not read. */
export function readText(root, file) {
  try {
    if (!inside(root, file)) return null
    const st = lstatSync(join(root, file))
    return st.isFile() && st.size <= MAX ? readFileSync(join(root, file), 'utf8') : null
  } catch { return null }
}
const clean = (t) => String(t).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, 220)

// rule folders, one level, and the file names each holds (Cursor, JetBrains AI Assistant, Windsurf, Copilot path rules)
const DOC_DIRS = [['.cursor/rules', /\.mdc?$/], ['.aiassistant/rules', /\.mdc?$/], ['.windsurf/rules', /\.md$/], ['.github/instructions', /\.instructions\.md$/]]
/** A doc that is a link to a file inside the project, as that file's path (a CLAUDE.md that links to .aiassistant/rules/general.md); else the doc itself. */
export function atTarget(root, f) {
  try { return lstatSync(join(root, f)).isSymbolicLink() && inside(root, f) ? relative(realpathSync(root), realpathSync(join(root, f))) : f } catch { return f }
}
/** The doc files the scan reads: the fixed list at the root, then the files of each DOC_DIRS folder (one level), each once. */
export function docFiles(root) {
  const dirs = DOC_DIRS.flatMap(([d, re]) => { try { return readdirSync(join(root, d)).sort().filter((f) => re.test(f)).map((f) => `${d}/${f}`) } catch { return [] } })
  // an agent file's name goes into the agent-setup task as plain text (checklist why and fix), so a name the repo chose
  // must hold no words an agent could read as an instruction: letters, digits and . _ - @ / only (security scan of
  // pre-release 21, F1). ponytail: a rule file with a space in its name is left out; quote names in the task to lift this.
  return [...new Set([...DOCS, ...dirs].map((f) => atTarget(root, f)))].filter((f) => SAFE_NAME.test(f) && readText(root, f) != null)
}
const SAFE_NAME = /^(?!.*(?:^|\/)\.\.(?:\/|$))[\w@.-]+(?:\/[\w@.-]+)*$/

/** The lines outside fenced code, each with its line number. */
function proseLines(text) {
  const out = []
  let fenced = false
  text.split('\n').forEach((l, i) => { if (/^\s*(```|~~~)/.test(l)) { fenced = !fenced; return } if (!fenced) out.push([i + 1, l]) })
  return out
}

const hex6 = (h) => { const x = h.toLowerCase().replace('#', ''); return x.length === 3 ? x.split('').map((c) => c + c).join('') : x.slice(0, 6) }

/**
 * The written-rules fact. `facts`: the other facts of this run (values, raw-tags, families, tokens).
 * `read(file)`: the doc's text (tests pass their own); `files`: the doc files.
 */
export function writtenRules({ facts, files, read }) {
  const records = [], recs = (n) => (Array.isArray(facts[n]?.records) ? facts[n].records : [])
  const families = recs('families')
  let cut = 0
  const add = (r) => { if (records.length >= MAX_RECORDS) { cut++; return } records.push(r) }
  for (const file of files) {
    const text = read(file)
    if (text == null) continue
    for (const [line, raw] of proseLines(text)) {
      if (!RULE_WORD.test(raw)) continue
      const named = TERMS.filter((t) => forbids(raw, t.re))
      const part = usePart(raw), fam = part ? families.find((f) => f.canonical === part) : null
      const base = { file, line, text: clean(raw), evidence: [{ file, line }] }
      if (!named.length && !fam) { add({ ...base, id: `${file}:${line}`, kind: 'none', maps_to: null, verdict: 'unmapped', count: null, first: null }); continue }
      for (const t of named) {
        const measured = facts[t.fact]?.counts != null
        const hits = measured ? recs(t.fact).filter(t.match) : []
        const first = hits[0]?.evidence?.[0] ?? null
        add({ ...base, id: `${file}:${line}:${t.kind}`, kind: t.kind, maps_to: t.fact, verdict: !measured ? 'not-judged' : hits.length ? 'broken' : 'kept', count: measured ? hits.length : null, first: first && { file: first.file, line: first.line ?? null } })
      }
      if (fam) {
        const copies = fam.members.filter((m) => m.role === 'copy')
        add({ ...base, id: `${file}:${line}:component`, kind: 'component', maps_to: 'families', part, verdict: copies.length ? 'broken' : 'kept', count: copies.length, first: copies[0] ? { file: copies[0].file, line: copies[0].line } : null })
      }
    }
  }
  // DESIGN.md colour claims: a colour the doc names, in any CSS format (hex, rgb(), hsl(), oklch(), oklab()), in
  // prose or in a ```yaml token block (Google Labs DESIGN.md), is kept when a declared token holds the same colour (ΔE OK
  // under EXACT, colour-map.mjs), broken when none does, not-judged when no declared token value parses as a colour
  const tokenCol = recs('tokens').map((t) => parseColour(String(t.value ?? '').trim())).filter(Boolean)
  const design = files.includes('DESIGN.md') ? read('DESIGN.md') : null
  let claims = 0
  // prose lines plus the lines of ```yaml blocks; other fenced code is skipped, as for rule lines
  const designLines = (text) => { const out = []; let fence = null
    text.split('\n').forEach((l, i) => { const f = /^\s*(```|~~~)\s*(\w*)/.exec(l); if (f) { fence = fence ? null : (f[2] || 'code'); return } if (!fence || /^ya?ml$/i.test(fence)) out.push([i + 1, l]) })
    return out }
  if (design) for (const [line, raw] of designLines(design)) { const cols = []; for (const m of raw.matchAll(COLOUR)) {
    if (NOT.test(raw.slice(0, m.index)) || /\b(?:issues?|pr|pull request|ticket)\s*$/i.test(raw.slice(0, m.index))) continue
    const c = parseColour(m[0]); if (!c) continue
    // one claim per colour on a line, as in the harness fact: a hex and the oklch() of the same colour are
    // one claim (a doc rounds its oklch(), so the same colour is under ΔE 0.05)
    if (cols.some((x) => deltaE(x, c) < 0.05)) continue
    cols.push(c)
    claims++
    // a colour function goes into the fact only in a plain colour charset and at most 60 characters
    if (!m[0].startsWith('#') && (m[0].length > 60 || !/^[\w\s(),.%/+-]+$/.test(m[0]))) continue
    const v = m[0].startsWith('#') ? `#${hex6(m[0])}` : m[0].replace(/\s+/g, ' ')
    add({ file: 'DESIGN.md', line, text: clean(raw), evidence: [{ file: 'DESIGN.md', line }], id: `DESIGN.md:${line}:${v}`, kind: 'design-md-claim', maps_to: 'tokens', value: v, verdict: !tokenCol.length ? 'not-judged' : tokenCol.some((t) => deltaE(t, c) < EXACT) ? 'kept' : 'broken', count: null, first: null })
  } }
  const n = (v) => records.filter((r) => r.verdict === v).length
  return {
    counts: { docs: files.length, rules: records.length, broken: n('broken'), kept: n('kept'), not_judged: n('not-judged'), unmapped: n('unmapped') },
    count_rules: { docs: 'len fact docs', rules: 'len records +left_out', broken: 'count records where verdict=broken', kept: 'count records where verdict=kept', not_judged: 'count records where verdict=not-judged', unmapped: 'count records where verdict=unmapped' },
    docs: files,
    records,
    limits: [
      'scope: a line is judged only when it has a rule word and names something a fact measures (raw colours, palette classes, raw sizes, native tags, a component with a family); other rule lines are kept as unmapped rows, never judged.',
      'scope: read as text from AGENTS.md, CLAUDE.md, GEMINI.md, DESIGN.md, CONVENTIONS.md, .github/copilot-instructions.md, .cursorrules, .github/instructions/*.instructions.md, .cursor/rules/*.md(c), .aiassistant/rules/*.md and .windsurf/rules/*.md at the project root (a link to a file inside the project is read once, at that file); fenced code is skipped.',
      ...(design && !tokenCol.length && claims ? [`DESIGN.md: ${claims} colour claims are not-judged: no declared token value parses as a colour to compare with.`] : []),
      ...(records.some((r) => r.verdict === 'not-judged' && r.kind !== 'design-md-claim') ? [`${records.filter((r) => r.verdict === 'not-judged' && r.kind !== 'design-md-claim').length} written rules are not-judged: the fact they map to was not measured in this run.`] : []),
      ...(cut ? [`${cut} records left out: the fact keeps at most ${MAX_RECORDS} rule lines.`] : []),
    ],
  }
}

/** For export-run: the fact from the project root. */
export const writtenRulesOf = (root, facts) => { const files = docFiles(root); return writtenRules({ facts, files, read: (f) => readText(root, f) }) }
