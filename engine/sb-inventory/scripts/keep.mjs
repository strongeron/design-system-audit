// keep.mjs — the reviewed keep file, .design-audit-keep.json at the project root.
// A person (or an agent with the person's reason) writes it with `ds-audit keep add`; a run never does.
//
//   { "version": 1, "keeps": [ { fact, kind, file, name | value, count, reason, by, date, source? } ] }
//
// Identity (keepKey): fact + kind + file + the finding's name or value, never a line, so a keep survives line moves. One
// rule per fact (FINDINGS): values use `value` (the record's value, else the class or value text its message shows:
// "Raw size class (max-w-[300px]) — …" → max-w-[300px]); every other fact uses `name`: a part, export, file or package
// (unused), a token or class (tokens), Component.prop (props), the tag (raw-tags), "fg on bg (theme)" (contrast).
// `count` is the number of matches at review time: matches past it stay open. States per entry: active (matches ≤
// count), over (more: the extra stay open), stale (no match: a warning, never a check fail), revived (stale in the
// earlier run, matches again: open until a person renews the entry).
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { readSafe, reportOf, writeSafe } from './safe-write.mjs'
import { PROJECT_PLAN, approvedKeeps, planIds, readPlanFile } from './plan.mjs'

export const KEEP_FILE = '.design-audit-keep.json'
const MAX_BYTES = 1 << 20, MAX_KEEPS = 5000
const KEYS = new Set(['fact', 'kind', 'file', 'name', 'value', 'count', 'reason', 'by', 'date', 'source'])
const text = (v, n) => typeof v === 'string' && v.trim() !== '' && v.length <= n && !/[\x00-\x1f]/.test(v)
export const sha256 = (t) => createHash('sha256').update(t).digest('hex')

/** The literal a values record shows: its value, else the class or value text of its message, else the message. */
export const literal = (r) => r.value ?? /\((.*)\) — /.exec(r.message ?? '')?.[1] ?? /\{([^{}]*)\}\s*$/.exec(r.message ?? '')?.[1]?.trim() ?? r.message ?? r.kind
const names = (l) => (l ?? []).map((x) => (typeof x === 'string' ? x : x?.name)).filter(Boolean)

// A finding is a record (allowed_by on the record) or a part of one (props: one prop; raw-tags: one file), marked in the
// record's `kept` list. `set(ab)` marks or clears it. `id` is the handle `keep add` takes and tasks.md shows; `rid` is the
// record's own `id` field (a values id is file + kind + value, no line), else null.
const whole = (fact, r, i, f) => ({ fact, id: `${fact}:${i}`, rid: r.id ?? null, ...f, allowed_by: r.allowed_by ?? null, set: (ab) => { if (ab) r.allowed_by = ab; else delete r.allowed_by } })
const part = (fact, r, i, key, at, f) => ({ fact, id: `${fact}:${i}:${at}`, rid: r.id ?? null, ...f, allowed_by: r.kept?.find((k) => k[key] === at)?.allowed_by ?? null,
  set: (ab) => { const rest = (r.kept ?? []).filter((k) => k[key] !== at); if (ab) rest.push({ [key]: at, allowed_by: ab }); if (rest.length) r.kept = rest; else delete r.kept } })
const firstLine = (r, file) => r.evidence?.find((e) => e.file === file && Number.isInteger(e.line))?.line ?? null
export const FINDINGS = {
  values: (F) => F.records.map((r, i) => whole('values', r, i, { kind: r.kind, file: r.file, line: r.line, value: literal(r) })),
  unused: (F) => F.records.map((r, i) => whole('unused', r, i, { kind: r.kind, file: r.file, line: r.line, name: r.name ?? r.file })),
  tokens: (F) => F.records.flatMap((r, i) => { const kind = r.status === 'orphan' ? 'orphan-token' : r.kind === 'unknown-utility' ? 'unknown-utility' : null, e = r.evidence?.[0]
    return kind && e?.file ? [whole('tokens', r, i, { kind, file: e.file, line: e.line ?? null, name: r.name })] : [] }),
  // the props the props task lists: declared_but_unused names that are in the part's props list (report-page propsBy)
  props: (F) => F.records.flatMap((r, i) => { const own = new Map((r.props ?? []).map((x) => [x.name, x.line]))
    return [...new Set(names(r.declared_but_unused))].filter((p) => own.has(p)).map((p) => part('props', r, i, 'name', p, { kind: 'unused-prop', file: r.file, line: own.get(p) ?? null, name: `${r.name}.${p}` })) }),
  'raw-tags': (F) => F.records.flatMap((r, i) => Object.keys(r.files ?? {}).map((f) => part('raw-tags', r, i, 'file', f, { kind: 'raw-tag', file: f, line: firstLine(r, f), name: r.tag }))),
  contrast: (F) => F.records.flatMap((r, i) => (r.wcag_aa === 'fail' && r.confidence === 'measured' && r.evidence?.[0]?.file
    ? [whole('contrast', r, i, { kind: 'contrast-fail', file: r.evidence[0].file, line: r.evidence[0].line ?? null, name: `${r.fg} on ${r.bg} (${r.theme}${r.state && r.state !== 'default' ? `, ${r.state}` : ''})` })] : [])),
}
const SUB = new Set(['props', 'raw-tags']) // findings marked in the record's `kept` list, counted with `sum len records kept`

/** The identity of a finding or a keep entry (no line): add and match use this one key. */
export const keepKey = (fact, f) => JSON.stringify([fact, f.kind, f.file, f.name ?? null, f.value ?? null])
/** Every finding a keep can name, per fact of `facts` (fact name → its file's object). */
export const findingsOf = (facts) => Object.fromEntries(Object.keys(FINDINGS).filter((f) => Array.isArray(facts[f]?.records)).map((f) => [f, FINDINGS[f](facts[f])]))

/** The keeps of a keep file's text, validated. Throws a plain message: a bad file never applies nothing silently. */
export function parseKeep(t) {
  let j
  // (F10) V8 quotes the bytes around the error, escape sequences too: oneLine before the message reaches a terminal
  try { j = JSON.parse(t) } catch (e) { throw new Error(`${KEEP_FILE} is not valid JSON (${oneLine(e.message)})`) }
  if (!j || typeof j !== 'object' || Array.isArray(j) || j.version !== 1 || !Array.isArray(j.keeps)) throw new Error(`${KEEP_FILE} must be { "version": 1, "keeps": [ … ] }`)
  if (j.keeps.length > MAX_KEEPS) throw new Error(`${KEEP_FILE} has ${j.keeps.length} keeps; at most ${MAX_KEEPS}`)
  j.keeps.forEach((e, i) => {
    const at = `${KEEP_FILE} keeps[${i}]`
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw new Error(`${at} is not an object`)
    const extra = Object.keys(e).filter((k) => !KEYS.has(k))
    if (extra.length) throw new Error(`${at} has an unknown key ${JSON.stringify(extra[0]).slice(0, 40)} (keys: ${[...KEYS].join(', ')})`)
    if (!Object.hasOwn(FINDINGS, e.fact)) throw new Error(`${at}: fact ${JSON.stringify(e.fact ?? null).slice(0, 40)} is not one a keep can name (${Object.keys(FINDINGS).join(', ')})`)
    for (const k of ['reason', 'by', 'date']) if (!text(e[k], 1000)) throw new Error(`${at} has no ${k}: each keep needs a reason, by and date`)
    if (!/^\d{4}-\d\d-\d\d$/.test(e.date)) throw new Error(`${at}: date must be YYYY-MM-DD`)
    if (!text(e.kind, 80)) throw new Error(`${at} has no kind`)
    if (!text(e.file, 1000) || isAbsolute(e.file) || e.file.split(/[\\/]/).includes('..')) throw new Error(`${at}: file must be a path inside the project`)
    const field = e.fact === 'values' ? 'value' : 'name', other = field === 'value' ? 'name' : 'value'
    if (!text(e[field], 1000) || other in e) throw new Error(`${at}: a ${e.fact} keep names its finding by ${field}, and has no ${other}`)
    if (!Number.isInteger(e.count) || e.count < 1) throw new Error(`${at}: count must be a whole number of 1 or more (the matches when it was reviewed)`)
    if ('source' in e && !text(e.source, 80)) throw new Error(`${at}: source must be a short text`)
  })
  return j.keeps
}

/** The project's keep file: null when there is none, else { text, sha256, keeps }. Throws on a link, a device, a huge or a
 * malformed file (the run's export stage fails with that message). */
export function readKeep(root) {
  const p = join(root, KEEP_FILE)
  try { lstatSync(p) } catch { return null }
  const t = readSafe(p, { max: MAX_BYTES, inside: root })
  if (t === null) throw new Error(`${KEEP_FILE} is a link, a device or larger than 1 MB: the audit reads only a regular file in the project`)
  return { text: t, sha256: sha256(t), keeps: parseKeep(t) }
}

const FIELDS = ['fact', 'kind', 'file', 'name', 'value', 'count', 'reason', 'by', 'date', 'source']
const entryOf = (e) => Object.fromEntries(FIELDS.filter((k) => k in e).map((k) => [k, e[k]]))
const same = (a, b) => JSON.stringify(entryOf(a)) === JSON.stringify(entryOf(b))
/** Per entry, its state in the earlier run when the same entry (every field equal) was stale or revived there, else null.
 * An entry a person changed (renewed) has no equal entry, so it starts over. */
export const wasOf = (keeps, earlier) => keeps.map((e) => { const x = (earlier?.entries ?? []).find((y) => same(y, e)); return ['stale', 'revived'].includes(x?.state) ? x.state : null })

/**
 * Applies the keeps to the facts in place: up to `count` open findings of each entry get allowed_by
 * { kind: 'keep', ref: '.design-audit-keep.json#<index>', reason }, and each keepable fact that is measured gets a `kept`
 * count with its rule. Entries with one identity act as one (the largest count; the first entry is the ref). `was`: wasOf.
 * Returns the keeps block summary.json holds: { file, sha256, counts, entries }.
 */
export function applyKeeps(facts, keeps, { sha256: sha = null, was = [] } = {}) {
  const all = findingsOf(facts), open = new Map()
  for (const [fact, fs] of Object.entries(all)) for (const f of fs) if (!f.allowed_by) { const k = keepKey(fact, f); (open.get(k) ?? open.set(k, []).get(k)).push(f) }
  const groups = new Map()
  keeps.forEach((e, i) => { const k = keepKey(e.fact, e); (groups.get(k) ?? groups.set(k, []).get(k)).push(i) })
  const entries = keeps.map((e, i) => ({ index: i, ...entryOf(e), state: null, matches: 0, kept: 0, was: was[i] ?? null }))
  // limit: entries with one identity (two branches merged) act as one: the largest count, the first entry's ref and
  // reason; the other reasons stay in the file and in the keeps block. Upgrade: list every reason on the kept finding.
  for (const [k, ix] of groups) {
    const fs = open.get(k) ?? [], count = Math.max(...ix.map((i) => keeps[i].count))
    const revived = fs.length > 0 && ix.every((i) => entries[i].was !== null)
    const state = !fs.length ? 'stale' : revived ? 'revived' : fs.length > count ? 'over' : 'active'
    const n = state === 'active' || state === 'over' ? Math.min(fs.length, count) : 0
    for (const f of fs.slice(0, n)) f.set({ kind: 'keep', ref: `${KEEP_FILE}#${ix[0]}`, reason: keeps[ix[0]].reason })
    for (const i of ix) Object.assign(entries[i], { state, matches: fs.length, kept: n })
  }
  keptCounts(facts)
  const n = (s) => entries.filter((e) => e.state === s).length
  return { file: KEEP_FILE, sha256: sha, counts: { entries: entries.length, active: n('active'), over: n('over'), stale: n('stale'), revived: n('revived'), kept: entries.reduce((a, e, i) => a + (groups.get(keepKey(e.fact, e))[0] === i ? e.kept : 0), 0) }, entries }
}

/** Each keepable fact that is measured gets its `kept` count (keep file and colour plan alike) with its rule. Read from the
 * marks now on the records, so it runs after every apply. */
function keptCounts(facts) {
  for (const fact of Object.keys(findingsOf(facts))) {
    const F = facts[fact]
    if (!F.counts || Object.values(F.counts).every((v) => v == null)) continue
    F.counts.kept = FINDINGS[fact](F).filter((f) => f.allowed_by?.kind === 'keep').length
    ;(F.count_rules ??= {}).kept = SUB.has(fact) ? 'sum len records kept' : 'count records where allowed_by.kind=keep'
  }
}

// the colour plan's keeps: a run copies the newest approved plan of the project to raw/colour-plan.json and
// marks each open values record whose plan rows all have decision keep. They share the `kept` count; `source` says which.
export const PLAN_FILE = 'plan/colour-plan.json', PLAN_SNAPSHOT = 'colour-plan.json'
/**
 * Applies an approved plan's keeps to facts.values in place (after applyKeeps: a record the keep file keeps stays its).
 * `plan` is the parsed plan; an unapproved or stale one keeps nothing. Returns the block summary.json holds as
 * plan_keeps: { file, from, sha256, rows: [{ id, reason, kept }], kept }, or null when the plan keeps nothing.
 */
export function applyPlanKeeps(facts, plan, { sha256: sha = null, from = null } = {}) {
  const rows = approvedKeeps(plan), recs = facts.values?.records
  if (!rows || !Array.isArray(recs)) return null
  const n = new Map()
  for (const r of recs) {
    if (r.allowed_by) continue
    const ids = planIds(r)
    if (!ids?.length || !ids.every((id) => rows.has(id))) continue
    r.allowed_by = { kind: 'keep', ref: `${PLAN_FILE}#${ids[0]}`, source: 'colour-plan', reason: rows.get(ids[0]) }
    n.set(ids[0], (n.get(ids[0]) ?? 0) + 1)
  }
  keptCounts(facts)
  const out = [...rows].map(([id, reason]) => ({ id, reason, kept: n.get(id) ?? 0 }))
  return { file: PLAN_FILE, from, sha256: sha, rows: out, kept: out.reduce((a, r) => a + r.kept, 0) }
}

/** The project's approved colour plan: the committed project file (.design-audit-colour-plan.json) when there is one,
 * else (a plan approved with pre-release 19 or earlier) the newest approved, not stale plan of the project's other runs (run ids
 * sort by time): { from, text, sha256, plan }, or null. A malformed project file throws (the export stage fails with its
 * message, as for the keep file); a run plan that is not JSON is skipped. */
export function newestPlan(root, runId) {
  const file = readPlanFile(root)
  if (file) return { from: PROJECT_PLAN, ...file }
  const base = join(root, '.ui-audit')
  let ids = []
  try { ids = readdirSync(base).filter((d) => /^[\w-]+$/.test(d) && d !== runId).sort().reverse() } catch { return null }
  for (const id of ids) {
    const run = join(base, id), t = readSafe(join(run, PLAN_FILE), { max: 64 << 20, inside: run })
    if (t === null) continue
    let plan
    try { plan = JSON.parse(t) } catch { continue }
    if (approvedKeeps(plan)) return { from: id, text: t, sha256: sha256(t), plan }
  }
  return null
}

/** Clears every keep mark (check replays the keeps on a clean copy). */
export function stripKeeps(facts) {
  for (const fs of Object.values(findingsOf(facts))) for (const f of fs) if (f.allowed_by?.kind === 'keep') f.set(null)
}
/** Every keep mark of the facts as text, in finding order: two runs of applyKeeps agree when these lists are equal. */
export const keepMarks = (facts) => Object.values(findingsOf(facts)).flat().filter((f) => f.allowed_by?.kind === 'keep').map((f) => `${f.id}=${JSON.stringify(f.allowed_by)}`)
/** The kept findings, each with its entry, for the page and tasks.md. */
export const keptFindings = (facts) => Object.values(findingsOf(facts)).flat().filter((f) => f.allowed_by?.kind === 'keep')
/** Kept findings per identity (keepKey, no line), for the guard baseline. A kept count per task stays flat when a stale
 * keep is swapped for a keep on a new finding; the new finding's identity is a key the baseline does not have. */
export function keptKeys(findings) {
  const out = {}
  for (const f of findings) if (f.allowed_by?.kind === 'keep') { const k = keepKey(f.fact, f); out[k] = (out[k] ?? 0) + 1 }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}
/** One keep identity as a line: `values raw-color #123456 in src/Card.tsx`. */
// repo text (a path, a value): control characters out and the length capped, as the renderers do, before it reaches a log line
export const oneLine = (v, max = 160) => { const t = String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t }
export const keyText = (k) => { try { const [fact, kind, file, name, value] = JSON.parse(k); return oneLine(`${fact} ${kind} ${name ?? value} in ${file}`, 300) } catch { return oneLine(k, 300) } }

/** Writes the keep file (a regular file at the project root, no link). */
export const writeKeep = (root, keeps) => writeSafe(join(root, KEEP_FILE), JSON.stringify({ version: 1, keeps }, null, 2) + '\n', { within: root })

/** The keeps block of an earlier run of the project (its summary.json), or null. */
export function earlierKeeps(root, id) {
  if (!/^[\w-]+$/.test(id ?? '')) return null
  const dir = join(root, '.ui-audit', id, 'report')
  try { return JSON.parse(readSafe(join(dir, 'summary.json'), { max: 64 << 20, inside: dir }) ?? 'null')?.keeps ?? null } catch { return null }
}

/** The keepable facts of a run folder (report/facts/<fact>.json), read with no link, device or huge file. */
export function runFindings(report) {
  const dir = join(report, 'facts'), facts = {}
  for (const f of Object.keys(FINDINGS)) { const t = readSafe(join(dir, `${f}.json`), { max: 256 << 20, inside: dir }); if (t !== null) facts[f] = JSON.parse(t) }
  return Object.values(findingsOf(facts)).flat()
}

/**
 * `keep add`: writes (or renews) the entry for one finding of a run that passed check (the caller checks). `id` is
 * <fact>:<n> (record n of facts/<fact>.json, from 0; props and raw-tags add :<prop> or :<file>), <file>:<line>, or a
 * record's own `id` (refused with the choices when it names more than one finding). The entry
 * gets count = the run's matches now, the person's reason, `by` and today's date. An entry with the same identity is
 * replaced in place (a renewal: a revived keep is active again). Never called by a run.
 */
export function addKeep(report, root, id, { reason, by, today = new Date().toISOString().slice(0, 10) } = {}) {
  if (!text(reason, 1000)) throw new Error('a keep needs the reason the person gave: --reason "…" (one line)')
  if (!text(by, 100)) throw new Error('a keep needs who reviewed it: --by <name> (git has no user.name to use)')
  const all = runFindings(reportOf(resolve(report)))
  let f = all.find((x) => x.id === id)
  if (!f) {
    // a record id names every finding of its records: one value twice in a file is two findings, never a guess
    const byRid = all.filter((x) => x.rid != null && x.rid === id)
    if (byRid.length > 1) throw new Error(`${id} names ${byRid.length} findings; name one: ${byRid.slice(0, 10).map((x) => `${x.file}${Number.isInteger(x.line) ? `:${x.line}` : ''} (${x.id})`).join(', ')}. A keep matches the value in that file, so the entry keeps all ${byRid.length} with count ${byRid.length}.`)
    f = byRid[0]
  }
  if (!f) {
    const m = /^(.+):(\d+)$/.exec(id ?? ''), at = m ? all.filter((x) => x.file === m[1] && x.line === Number(m[2])) : []
    if (at.length > 1) throw new Error(`${id} holds ${at.length} findings; name one: ${at.slice(0, 10).map((x) => `${x.id} (${x.kind} ${x.value ?? x.name})`).join(', ')}`)
    f = at[0]
  }
  if (!f) throw new Error(`no finding ${String(id).slice(0, 200)} in this run: give the handle its tasks.md line shows (<fact>:<n>, record n of facts/<fact>.json, from 0; props and raw-tags add :<prop> or :<file>), <file>:<line>, or a record's id`)
  if (f.allowed_by && f.allowed_by.kind !== 'keep') throw new Error(`${id} is allowed by your lint already (${f.allowed_by.kind}), so no task counts it`)
  const key = keepKey(f.fact, f)
  const count = all.filter((x) => keepKey(x.fact, x) === key && (!x.allowed_by || x.allowed_by.kind === 'keep')).length
  const entry = { fact: f.fact, kind: f.kind, file: f.file, [f.fact === 'values' ? 'value' : 'name']: f.value ?? f.name, count, reason, by, date: today }
  parseKeep(JSON.stringify({ version: 1, keeps: [entry] })) // the entry the run will read: refused here, not at the next run
  const keeps = readKeep(root)?.keeps ?? [], at = keeps.findIndex((e) => keepKey(e.fact, e) === key)
  const next = at < 0 ? [...keeps, entry] : keeps.flatMap((e, i) => (i === at ? [entry] : keepKey(e.fact, e) === key ? [] : [e]))
  writeKeep(root, next)
  return { file: join(root, KEEP_FILE), entry, index: at < 0 ? next.length - 1 : at, renewed: at >= 0 }
}

/** `keep --prune`: the entries that were stale in `block` (the newest completed run's summary.json keeps) and are still
 * in the keep file unchanged; removed with `yes`. */
export function pruneKeeps(root, block, { yes = false } = {}) {
  const cur = readKeep(root)
  if (!cur) return { stale: [], removed: false, none: true }
  const isStale = (e) => (block?.entries ?? []).some((x) => x.state === 'stale' && same(x, e))
  const stale = cur.keeps.flatMap((e, index) => (isStale(e) ? [{ index, entry: e }] : []))
  if (yes && stale.length) writeKeep(root, cur.keeps.filter((e) => !isStale(e)))
  return { stale, removed: yes && stale.length > 0, none: false }
}
