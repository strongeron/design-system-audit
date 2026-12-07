// compare.mjs — run comparison: each task's count in this run next to its count in the earlier run.
//
// The earlier run is the one `--against` names, else the newest earlier run folder of the same project (one at another
// commit first) (<project>/.ui-audit/<id>/report) whose report
// passes `check` in every part but evidence (its lines belong to its own commit). Its tier (scope, static or trusted) must match, or the comparison says why it is not comparable.
// compare.json names the earlier run and the sha256 of its summary.json; `check` recomputes every `was` from that
// folder and lists the comparison as unchecked when the folder is not there (a report sent alone).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SUPPRESSED, runKept, runTasks, suppressedCount } from './report-page.mjs'
import { gitSafe, readSafe } from './safe-write.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
// a run folder can come from the repo: a link, a device or a huge file is not read
const MAX = 64 << 20
const read = (p) => { try { return JSON.parse(readSafe(p, { max: MAX })) } catch { return null } }
const sha = (p) => { const t = readSafe(p, { max: MAX }); return t === null ? null : createHash('sha256').update(t).digest('hex') }
const ID = /^[\w-]+$/
/** The id audit.mjs gives a run: its start time, then 8 hex digits. */
export const RUN_ID = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{8}$/

/** The paths in a run folder that are neither a folder nor a regular file of at most 64 MiB (a link, a FIFO, a device:
 * a link to /dev/zero reads forever). lstat only: nothing is followed or read. */
export function irregular(dir) {
  const out = []
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f), st = lstatSync(p); if (st.isDirectory()) walk(p); else if (!st.isFile() || st.size > MAX) out.push(relative(dir, p)) } }
  walk(dir)
  return out
}

/** What makes two runs comparable: the scopes, and whether project code ran. An untrusted run and a static-only run
 * both run no project code (audit.mjs sets SB_STATIC_ONLY for an untrusted one), so they compare. */
export const tierOf = (audit) => ({ scopes: [...(audit?.scopes ?? [])].sort(), project_code: Boolean(audit?.trusted) && !audit?.static_only })
const sameTier = (a, b) => JSON.stringify(tierOf(a)) === JSON.stringify(tierOf(b))
const why = (a, b) => {
  const x = tierOf(a), y = tierOf(b), out = []
  if (JSON.stringify(x.scopes) !== JSON.stringify(y.scopes)) out.push(`scope ${x.scopes.join(', ') || '(profile)'} then, ${y.scopes.join(', ') || '(profile)'} now`)
  if (x.project_code !== y.project_code) out.push(`${x.project_code ? 'trusted' : 'untrusted'} then, ${y.project_code ? 'trusted' : 'untrusted'} now`)
  return out.join('; ')
}
// the plugin build of a run (run.json plugin.version, audit.mjs); null for a run made before runs recorded it
// tasks added in the build that started recording plugin.version (pre-release 13): a run without it never had them
const NEW_TASKS = new Set(['agent-setup'])
const pluginOf = (run) => (typeof run?.plugin?.version === 'string' ? run.plugin.version : null)
const sameCommit = (a, b) => Boolean(a?.commit && a.commit === b?.commit && a.dirty === false && b?.dirty === false)
/** Why two runs are not comparable, or '' when they are: the tier (scope, project code), then the plugin build at the
 * same clean commit, where every change in a count comes from the audit, so no fall is "fixed". */
export function notComparable(thenAudit, thenRun, nowAudit, nowRun) {
  if (!sameTier(thenAudit, nowAudit)) return `not comparable: ${why(thenAudit, nowAudit)}`
  const a = pluginOf(thenRun), b = pluginOf(nowRun)
  if (a !== b && sameCommit(thenRun, nowRun)) return `not comparable: plugin ${a ?? '(a build that recorded no version)'} then, ${b ?? '(no version)'} now, at the same commit, so a change in a count comes from the audit, not the code`
  return ''
}
/** A run that `ds-audit guard` made (audit.json command: node audit.mjs guard …; the CLI and the MCP guard tool both
 * start audit.mjs so). It is never a default earlier run: guard runs on every CI job and after each fix, so it would hide
 * the run a person made, and a guard run at the same source makes every row "unchanged". `--against`
 * can still name one. */
export const byGuard = (dir) => read(join(dir, 'audit.json'))?.command?.[2] === 'guard'

/** A run whose audit.json says it completed. A failed or interrupted run (status failed, or no audit.json status: it
 * stopped before the end) can still pass check on the facts it wrote, but its counts miss what did not run, so it is
 * never a default earlier run. `--against` can still name one. A run
 * whose own check failed (audit.json check.status fail) is not completed either; a run made before check was a stage has
 * no `check`, and compare still checks it before use. */
export const completed = (dir) => { const a = read(join(dir, 'audit.json')); return a?.status === 'completed' && a.check?.status !== 'fail' }

// They live here, not in check-run.mjs: audit.mjs imports them, and check-run.mjs imports audit.mjs under a top-level
// await, so a static import of check-run.mjs from audit.mjs would hang check-run's own process
/** the check result a run stores in audit.json `check` and run_audit returns: the first 10 fail lines,
 * and fail_count says how many there were. A check that gave no result (null) is a fail. */
export const storedCheck = (r) => (Array.isArray(r?.fails)
  ? { status: r.ok ? 'pass' : 'fail', fails: r.fails.slice(0, 10), fail_count: r.fails.length, notes: r.notes ?? [], unchecked: r.unchecked?.length ?? 0, unchecked_items: (r.unchecked ?? []).slice(0, 20), counts_recomputed: r.parts?.numbers?.checked ?? 0, evidence: r.parts?.evidence ?? null }
  : { status: 'fail', fails: ['check gave no result'], fail_count: 1, notes: [], unchecked: 0, unchecked_items: [], counts_recomputed: 0, evidence: null })
/** What check recounted, in words: "97 counts recounted from 3316 evidence lines, 0 missing; 2 items unchecked". */
export const checkCounts = (c) => `${c.counts_recomputed ?? 0} counts recounted from ${c.evidence?.lines ?? 0} evidence lines, ${c.evidence?.missing ?? 0} missing; ${c.unchecked ?? 0} item${c.unchecked === 1 ? '' : 's'} unchecked`
/** The CLI line for a stored check: a pass says what it recounted; a fail says the numbers must not be used and lists its first fail lines. */
export const checkLine = (c) => (c.status === 'pass' ? `check: PASS — ${checkCounts(c)}` : ['check: FAIL — do not use these numbers', ...c.fails.map((f) => `  FAIL ${f}`)].join('\n'))
// (pre-release 16) the stored check for the report page. check runs after index.html is written and re-renders it byte for byte,
// so the page cannot hold its own result: the run writes it here after check, the page loads it with <script src> (works
// on file://, unlike fetch), and check fails when this file is not audit.json's check.
export const CHECK_JS = 'check.js'
export const checkJs = (c) => `window.AUDIT_CHECK = ${JSON.stringify(c)}\n`

/** Task id → count, from the run folder's own facts (the same tasks() as the page and tasks.md). */
export const counts = (dir) => Object.fromEntries(runTasks(dir).map((t) => [t.id, t.count]))
// counts plus the status's 'suppressed' count (report-page statusOf). It is not a task, so a compare.json written before
// it (no such row) still passes: only task ids must all be in compare.json.
const withSuppressed = (dir) => { const n = suppressedCount({ values: read(join(dir, 'facts', 'values.json')) }); return { ...counts(dir), ...(n ? { [SUPPRESSED]: n } : {}) } }
// a row says kept (this run) and was_kept (the earlier run) when either is above 0; a row without them
// holds 0 kept in both runs, so a compare.json written before keeps still reads the same
const row = (id, was, now, kept, wasKept) => ({ id, was, now, ...(kept || wasKept ? { kept, was_kept: wasKept } : {}) })

/**
 * The run ids under .ui-audit/ that git tracks, or null when git cannot say (no git, no work tree, a refused or partial
 * repo). gitSafe (safe-write.mjs). The pathspec ignores case: on a case-insensitive disk a
 * committed .UI-AUDIT/ is the folder readdirSync lists. A path with no run id (a gitlink at .ui-audit) is also null.
 */
export function trackedRuns(root) {
  const out = gitSafe(root, ['ls-files', '-z', '--', ':(icase,literal).ui-audit'])
  if (out === null) return null
  const ids = out.split('\0').filter(Boolean).map((f) => f.split('/')[1])
  return ids.some((id) => !id) ? null : new Set(ids)
}

/** The earlier run folders of a project, newest first (run ids start with an ISO time, so they sort by time). */
export function earlierRuns(root, runId) {
  const base = join(root, '.ui-audit')
  let ids = []
  try { ids = readdirSync(base).filter((d) => ID.test(d) && d < runId && existsSync(join(base, d, 'report', 'summary.json'))) } catch { return [] }
  // A run this tool wrote is never in git (.ui-audit/.gitignore is `*`). A run folder the repo commits is the repo's text,
  // so its counts are no `was`. When git cannot say which folders it tracks (a zip, a broken .git),
  // no folder is an earlier run: a shipped folder would pass as one.
  // limit: a project with no git gets no comparison; upgrade: a per-user record of the run ids this tool wrote.
  const tracked = trackedRuns(root)
  if (!tracked) return []
  return ids.filter((id) => !tracked.has(id)).sort().reverse().map((id) => ({ id, dir: join(base, id, 'report') }))
}

/**
 * Does an earlier run folder pass check? Every part must pass except evidence: its lines belong to its own commit, and
 * a fix since then removes them (that is the point of comparing). Numbers, summary, page, tasks and safety still count.
 * check-run runs in its own process, as `ds-audit check` does.
 */
// html and tasks are what the CURRENT renderer makes, so a run made by an older plugin version differs there by design;
// numbers, summary, compare and safety still have to pass (review F10)
export const passesEarlier = (fails) => Array.isArray(fails) && fails.every((f) => /^(?:evidence|html|tasks): /.test(f))
const MAX_EARLIER = 3
const passes = (dir, root) => {
  const r = spawnSync(process.execPath, [join(HERE, 'check-run.mjs'), dir, '--project', root, '--json'], { encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })
  try { return passesEarlier(JSON.parse(r.stdout).fails) } catch { return false }
}

/**
 * The run that `--against` names: a run id, or the folder .ui-audit/<id> or .ui-audit/<id>/report of this project.
 * It must be one of earlierRuns (older, with a summary.json, not tracked by git). Throws with the reason otherwise.
 */
export function againstRun(root, runId, v) {
  let id = v
  if (!ID.test(v)) {
    let p = null
    try { p = realpathSync(resolve(v)) } catch { throw new Error(`--against: ${v} is not a folder`) }
    if (basename(p) === 'report') p = dirname(p)
    let base = null
    try { base = realpathSync(join(root, '.ui-audit')) } catch { /* no runs yet */ }
    if (dirname(p) !== base) throw new Error(`--against: ${v} is not a run of this project (<project>/.ui-audit/<id> or <id>/report)`)
    id = basename(p)
  }
  const e = earlierRuns(root, runId).find((r) => r.id === id)
  if (!e) throw new Error(trackedRuns(root) === null ? `--against: git cannot list the files this project tracks, so no run folder in it counts as an earlier run (a folder the repo ships would pass as one)`
    : `--against: ${id} is not an earlier run of this project with a report/summary.json`)
  return e
}

/**
 * compare.json for this run, and was/now per task id. The earlier run is `against` when the caller names one;
 * otherwise the newest earlier completed run that passes check (never a guard run), preferring one whose source differs from this run: an earlier run
 * at the same clean commit gives every row unchanged, which hides the change since the run before it. When every
 * earlier run is at this commit, the newest of them is still used, so a comparison is not lost.
 */
export function buildCompare(root, out, meta, { against = null, passes: ok = passes } = {}) {
  const nowRun = read(join(out, 'run.json'))
  const sameSource = (e) => sameCommit(read(join(e.dir, 'run.json')), nowRun)
  // an earlier folder with a link, a device or a huge file is skipped before any file of it is read
  // (report-page reads run.json and the facts with no link check)
  const runs = earlierRuns(root, meta.run_id).filter((e) => !irregular(e.dir).length)
  const pool = runs.filter((e) => !byGuard(e.dir) && completed(e.dir))
  const list = against ? [against] : [...pool.filter((e) => !sameSource(e)), ...pool.filter(sameSource)].slice(0, MAX_EARLIER)
  for (const e of list) {
    if (irregular(e.dir).length || !ok(e.dir, root)) continue
    const then = read(join(e.dir, 'audit.json')), run = read(join(e.dir, 'run.json'))
    const base = { earlier: { run_id: e.id, commit: run?.commit ?? null, summary_sha256: sha(join(e.dir, 'summary.json')), plugin_version: pluginOf(run) } }
    const no = notComparable(then, run, meta, nowRun)
    if (no) return { ...base, comparable: false, reason: no, rows: [] }
    const was = withSuppressed(e.dir), now = withSuppressed(out), wk = runKept(e.dir), nk = runKept(out)
    const ids = [...new Set([...Object.keys(now), ...Object.keys(was), ...Object.keys(nk), ...Object.keys(wk)])]
    return { ...base, comparable: true, rows: ids.map((id) => row(id, was[id] ?? 0, now[id] ?? 0, nk[id] ?? 0, wk[id] ?? 0)) }
  }
  return { earlier: null, comparable: false, reason: against ? `the run named with --against (${against.id}) does not pass check` : 'no earlier completed run of this project passes check (a run whose pipeline failed is not compared)', rows: [] }
}

/**
 * check: the earlier run's summary.json is the one compare.json names, and every was and now is what the two run
 * folders give. Returns { fails: [], unchecked: [] }.
 */
const INT = (n) => Number.isInteger(n) && n >= 0
const REASON = /^(?:no earlier (?:completed )?run of this project passes check(?: \(a run whose pipeline failed is not compared\))?|the run named with --against \([\w-]+\) does not pass check|not comparable: [^\n<>`]{1,400})$/
/** The shape compare.json must have, checked on every run, with or without the earlier run folder. */
export function shapeFails(c) {
  const f = []
  if (!c || typeof c !== 'object' || Array.isArray(c)) return ['compare.json is not an object']
  for (const k of Object.keys(c)) if (!['earlier', 'comparable', 'reason', 'rows'].includes(k)) f.push(`compare.json has an unknown key ${JSON.stringify(k).slice(0, 40)}`)
  if (typeof c.comparable !== 'boolean') f.push('compare.json comparable is not true or false')
  if (c.earlier !== null) {
    const e = c.earlier
    if (!e || typeof e !== 'object') f.push('compare.json earlier is not an object or null')
    else {
      for (const k of Object.keys(e)) if (!['run_id', 'commit', 'summary_sha256', 'plugin_version'].includes(k)) f.push(`compare.json earlier has an unknown key ${JSON.stringify(k).slice(0, 40)}`)
      if (!ID.test(e.run_id ?? '')) f.push('compare.json names no valid earlier run id')
      if (!(e.commit === null || /^[0-9a-f]{7,64}$/.test(e.commit ?? ''))) f.push('compare.json earlier commit is not a commit sha')
      if (!/^[0-9a-f]{64}$/.test(e.summary_sha256 ?? '')) f.push('compare.json earlier summary_sha256 is not a sha256')
      if ('plugin_version' in e && !(e.plugin_version === null || /^[\w.+-]{1,60}$/.test(e.plugin_version ?? ''))) f.push('compare.json earlier plugin_version is not a version')
    }
  }
  if (c.comparable ? 'reason' in c : !REASON.test(c.reason ?? '')) f.push('compare.json reason is not one the audit writes')
  if (!Array.isArray(c.rows)) f.push('compare.json rows is not a list')
  else for (const r of c.rows) if (!r || !['id,now,was', 'id,kept,now,was,was_kept'].includes(Object.keys(r).sort().join()) || typeof r.id !== 'string' || !/^[\w-]{1,80}$/.test(r.id) || !INT(r.was) || !INT(r.now) || ('kept' in r && (!INT(r.kept) || !INT(r.was_kept)))) { f.push('compare.json has a row that is not { id, was, now } (and kept, was_kept) with whole numbers'); break }
  if (c.comparable === false && c.rows?.length) f.push('compare.json has rows but is not comparable')
  if (c.comparable === true && !c.earlier) f.push('compare.json is comparable but names no earlier run')
  return f
}

export function verifyCompare(run, root) {
  const c = read(join(run, 'compare.json')), unchecked = []
  if (!c) return { fails: [], unchecked }
  const fails = shapeFails(c)
  if (fails.length) return { fails, unchecked }
  // "now" is this run's own: checked even when the earlier run folder is not here
  const now0 = withSuppressed(run), kept0 = runKept(run)
  for (const r of c.rows) if ((now0[r.id] ?? 0) !== r.now) fails.push(`compare: ${r.id} is ${r.now} now, but this run gives ${now0[r.id] ?? 0}`)
  // kept is this run's own too: every task with a kept finding has a row, and its kept is what the marks give
  for (const r of c.rows) if ((r.kept ?? 0) !== (kept0[r.id] ?? 0)) fails.push(`compare: ${r.id} has ${r.kept ?? 0} kept, but this run gives ${kept0[r.id] ?? 0}`)
  if (c.comparable) for (const id of Object.keys(kept0)) if (!c.rows.some((r) => r.id === id)) fails.push(`compare: task ${id} has ${kept0[id]} kept but no row in compare.json`)
  if (fails.length) return { fails, unchecked }
  if (!c.earlier) return { fails, unchecked }
  const meta = read(join(run, 'audit.json'))
  if (meta?.run_id && !(c.earlier.run_id < meta.run_id)) return { fails: [`compare: the earlier run ${c.earlier.run_id} is not older than this run`], unchecked }
  const dir = root ? join(root, '.ui-audit', c.earlier.run_id, 'report') : null
  if (!dir || !existsSync(join(dir, 'summary.json'))) return { fails, unchecked: [`compare: the earlier run ${c.earlier.run_id} is not in the project, so "was" is not checked`] }
  // the earlier folder is read below (its facts through report-page): a link or a device there is not read
  if (irregular(dir).length) return { fails: [`compare: the earlier run ${c.earlier.run_id} holds a link, a device or a file too large, so it is not read`], unchecked }
  if (sha(join(dir, 'summary.json')) !== c.earlier.summary_sha256) return { fails: [`compare: the earlier run's summary.json is not the one compare.json names`], unchecked }
  const then = read(join(dir, 'audit.json'))
  // a compare.json written before an untrusted and a static-only run compared says "static-only"; it claims no number
  if (!c.comparable && / static-only then|, static-only now/.test(c.reason ?? '')) return { fails, unchecked }
  const thenRun = read(join(dir, 'run.json')), nowRun = read(join(run, 'run.json'))
  if ('plugin_version' in c.earlier && c.earlier.plugin_version !== pluginOf(thenRun)) fails.push('compare: earlier plugin_version is not the earlier run\'s run.json plugin version')
  // a compare.json written before plugin versions counted (no plugin_version key) is judged by the tiers alone
  const no = meta && then ? ('plugin_version' in c.earlier ? notComparable(then, thenRun, meta, nowRun) : sameTier(then, meta) ? '' : `not comparable: ${why(then, meta)}`) : null
  if (no !== null && Boolean(no) === c.comparable) return { fails: [...fails, `compare: comparable is ${c.comparable}, but ${no ? `the two runs are ${no}` : 'the two runs\' tiers match and so do their builds'}`], unchecked }
  if (!c.comparable) {
    if (no !== null && c.reason !== no) fails.push('compare: the reason is not what the two runs give')
    return { fails, unchecked }
  }
  const was = withSuppressed(dir), now = now0, wk = runKept(dir)
  for (const r of c.rows ?? []) {
    if ((was[r.id] ?? 0) !== r.was) fails.push(`compare: ${r.id} was ${r.was}, but the earlier run gives ${was[r.id] ?? 0}`)
    if ((r.was_kept ?? 0) !== (wk[r.id] ?? 0)) fails.push(`compare: ${r.id} had ${r.was_kept ?? 0} kept, but the earlier run gives ${wk[r.id] ?? 0}`)
    if ((now[r.id] ?? 0) !== r.now) fails.push(`compare: ${r.id} is ${r.now} now, but this run gives ${now[r.id] ?? 0}`)
  }
  const ids = new Set((c.rows ?? []).map((r) => r.id))
  // a run made before runs recorded their build (pre-release 12 and older) wrote no row for
  // a task added since: today's renderer counts it in both folders, so a missing row there is not an edit
  const later = pluginOf(nowRun) === null ? NEW_TASKS : new Set()
  for (const id of new Set([...Object.keys(was), ...Object.keys(now), ...Object.keys(wk)])) if (!ids.has(id) && id !== SUPPRESSED && !later.has(id)) fails.push(`compare: task ${id} is in a run but not in compare.json`)
  return { fails, unchecked }
}
