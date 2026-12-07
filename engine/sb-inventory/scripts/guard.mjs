// guard.mjs — the count guard (GLOSSARY; option A of the linters answer): one baseline of the task counts, committed
// in the repo, and a run that fails when a count rises. It is static (no project code runs), so it works on any stack
// and in CI with no trust step. Per-rule lint guards stay in each task's Guard lines.
//   ds-audit guard <project> --baseline write   run the audit, write .design-audit-baseline.json: commit it
//   ds-audit guard <project>                    run the audit, exit 1 if a task count is above the baseline
//   ds-audit guard <project> --allow-new-keeps  the same, but a task whose kept count rose passes (a reviewed keep)
//   ds-audit guard <project> --baseline tighten  (O1988) the compare, then, when nothing rose, write the lower counts
// (O1988) the count guard tightens: a count below the baseline fails too, until the pull request that fixed it commits
// the lower baseline (`--baseline tighten`). Else a fixed count could grow back to the old baseline and still pass.
// the baseline also holds the kept findings per task (the colour plan's keep rows count in kept like the keep file's; the
// committed .design-audit-colour-plan.json gives CI the same plan as the person's machine). A new finding plus a new keep
// for it leaves the open count flat, so guard fails when a kept count rose.
// The baseline also holds kept_keys: the kept findings per identity (keep.mjs keepKey). A keep on a finding the baseline
// did not keep fails even when a stale keep leaves the task's kept count flat (a swapped keep).
// limit: it compares counts per task, so a new finding that replaces a fixed one in the same task passes;
// upgrade: compare finding ids (kind, file, value) when lines move less.
import { join, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { counts } from './compare.mjs'
import { runKept } from './report-page.mjs'
import { pluginInfo } from './doctor.mjs'
import { readSafe, reportOf, writeSafe } from './safe-write.mjs'
import { keptKeys, keyText, oneLine, runFindings } from './keep.mjs'
import { PROJECT_PLAN, approvedKeeps } from './plan.mjs'

export const BASELINE = '.design-audit-baseline.json'
const HERE = dirname(fileURLToPath(import.meta.url))
// check in its own process, as compare.mjs does: check-run.mjs imports audit.mjs, which is running this
const checkFails = (dir, root) => {
  const r = spawnSync(process.execPath, [join(HERE, 'check-run.mjs'), dir, '--project', root, '--json'], { encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })
  try { return JSON.parse(r.stdout).fails ?? ['check gave no result'] } catch { return ['check gave no result'] }
}

/** The tasks whose count is above the baseline's (a task the baseline lacks counts from 0). */
export function rose(now, base) {
  return Object.entries(now).filter(([id, n]) => n > (base[id] ?? 0)).map(([id, n]) => ({ id, was: base[id] ?? 0, now: n }))
}

/** The tasks whose count is below the baseline's (a task this run lacks counts as 0). */
export function fell(now, base) {
  return Object.entries(base).filter(([id, n]) => (now[id] ?? 0) < n).map(([id, n]) => ({ id, was: n, now: now[id] ?? 0 }))
}

/** (O1927, O1920) The task counts guard holds: Agent setup A6 ("Written rules have a guard") is left out of the agent-setup
 * count. A6 passes once git tracks this baseline, so the baseline would hold a count its own commit changes (a fall after
 * the first commit, a rise after `git rm`). The other A items stay held. */
export function guardCounts(dir) {
  const now = counts(dir)
  let a6 = null
  try { a6 = JSON.parse(readSafe(join(reportOf(dir), 'facts', 'harness.json'), { max: 64 << 20 }) ?? 'null').checklist?.find((c) => c?.id === 'A6')?.state } catch { /* no harness fact */ }
  if (a6 === 'fail' && now['agent-setup'] > 0) { if (--now['agent-setup'] === 0) delete now['agent-setup'] }
  return now
}

/** (F14) The baseline is repo text: its task ids and fact names reach log lines, so control characters go out of each key
 * (keep.mjs oneLine). kept_keys need none: guard prints them through keyText. */
export const cleanKeys = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [oneLine(k, 80), v]))

// `audit` is audit.mjs audit(): the CLI passes it, as guard.mjs cannot import the module that is running it
export async function guard(project, { audit, write = false, tighten = false, allowNewKeeps = false, timeout = 900, log = console.log }) {
  if (write && tighten) throw new Error('--baseline takes write or tighten, not both')
  const root = realpathSync(resolve(project)), file = join(root, BASELINE)
  const base = write ? null : readSafe(file, { max: 1_000_000, inside: root })
  if (!write && base === null) { log(`guard: no ${BASELINE} in the project. Run \`ds-audit guard <project> --baseline write\` and commit the file.`); return 2 }
  // a baseline that is not JSON is said before a full audit runs
  let old, was, oldKept, oldKeys
  let built
  if (!write) try { const b = JSON.parse(base); old = cleanKeys(b.counts ?? {}); was = cleanKeys(b.measured ?? {}); built = b.plugin_version ?? null; oldKept = b.kept; oldKeys = b.kept_keys } catch { log(`guard: ${BASELINE} is not JSON`); return 2 }
  // another build counts tasks differently (a task added, a false finding dropped), so
  // its baseline would read those changes as rises or fixes: the baseline is written again with this build first
  const build = pluginInfo().version
  if (!write && built !== build) { log(`guard: ${BASELINE} was written by ${built ? `plugin ${oneLine(built, 80)}` : 'a build that recorded no version'}, and this is ${build ?? 'a build with no version'}. A new build counts some tasks differently, so run \`ds-audit guard <project> --baseline write\` once with this build and commit the file.`); return 2 }
  // a baseline of this build always holds kept; one without it cannot say whether a keep is new
  if (!write && (!oldKept || typeof oldKept !== 'object' || Array.isArray(oldKept))) { log(`guard: ${BASELINE} holds no kept counts, so a new keep would pass unseen. Run \`ds-audit guard <project> --baseline write\` once and commit the file.`); return 2 }
  // a baseline without kept_keys cannot tell a swapped keep from the one it replaced
  if (!write && (!oldKeys || typeof oldKeys !== 'object' || Array.isArray(oldKeys))) { log(`guard: ${BASELINE} holds no kept findings by identity, so a keep swapped for another would pass unseen. Run \`ds-audit guard <project> --baseline write\` once and commit the file.`); return 2 }
  if (!write) oldKept = cleanKeys(oldKept)
  // the per-stage limit (default 900, audit.mjs STAGE_TIMEOUT): a mid-size monorepo needs more than 300 s for inventory
  const r = await audit({ project: resolve(project), scopes: [], timeout, staticOnly: true }) // as given: the run hides that spelling of the path
  // (O1918) the colour plan's keep rows count as kept. With no committed project file, the run took them from an approved
  // plan in another run folder under .ui-audit/ (keep.mjs newestPlan), which git ignores: CI, on a fresh clone, would not
  // have them, so the same commit would count differently there. guard reads only the committed plan
  const plan = r.meta?.colour_plan
  let planKeeps = 0
  if (plan && plan.from !== PROJECT_PLAN) { try { planKeeps = approvedKeeps(JSON.parse(readSafe(join(root, plan.snapshot ?? ''), { max: 64 << 20, inside: root }) ?? 'null'))?.size ?? 1 } catch { planKeeps = 1 } }
  // a run-folder plan with no keep rows changes no count: only one with keeps is refused
  if (planKeeps) { log(`guard: the colour plan with keep rows (${planKeeps}) is in the run folder .ui-audit/${plan.from}, which git ignores, so CI would count without its keeps. Commit the approved plan first: run \`ds-audit plan <newest run>\`, record the person's approval there (it writes ${PROJECT_PLAN}), commit that file, then run guard again.`); return 2 }
  const fails = checkFails(r.out, root)
  if (fails.length) { log(`guard: the run's check failed, so no count is read:\n${fails.slice(0, 10).join('\n')}`); return 2 }
  // a stage that failed or timed out drops its tasks from the counts, so a count of 0 would read as
  // a fix: guard refuses such a run instead of passing it
  const failed = (r.meta.stages ?? []).filter((st) => st.status === 'failed').map((st) => st.name)
  if (r.meta.status === 'failed' || failed.length) { log(`guard: the run failed (${failed.join(', ') || oneLine(r.meta.export_error, 500) || 'pipeline'}), so its counts prove nothing; see ${r.out}`); return 2 }
  const measured = Object.fromEntries(Object.entries(r.meta.capabilities ?? {}).map(([f, c]) => [f, c?.status ?? null]))
  const now = guardCounts(r.out), kept = runKept(r.out), keys = keptKeys(runFindings(reportOf(r.out)))
  if (write) {
    writeSafe(file, `${JSON.stringify({ made_at: new Date().toISOString(), run: r.meta.run_id, plugin_version: pluginInfo().version, counts: now, kept, kept_keys: keys, measured }, null, 2)}\n`, { within: root })
    log(`guard: wrote ${BASELINE} with ${Object.keys(now).length} task counts. Commit it, then run \`ds-audit guard <project>\` in CI.`)
    return 0
  }
  // a fact the baseline measured that this run did not measure: its tasks have no count now, which is no 0
  const lost = Object.entries(was).filter(([f, st]) => ['measured', 'partial'].includes(st) && !['measured', 'partial'].includes(measured[f])).map(([f]) => f)
  if (lost.length) { log(`guard: not measured now, so not held: ${lost.join(', ')} (measured in the baseline); see ${r.out}`); return 2 }
  const up = rose(now, old), down = fell(now, old), s = (n) => (n === 1 ? '' : 's')
  const kUp = rose(kept, oldKept), kDown = fell(kept, oldKept)
  // a kept finding whose identity the baseline did not keep: a new keep, even when the task's kept
  // count stayed flat because a stale keep left it
  const kNew = rose(keys, oldKeys), hidden = allowNewKeeps ? [] : kUp, unseen = allowNewKeeps ? [] : kNew
  for (const u of up) log(`guard: ${u.id} rose from ${u.was} to ${u.now}`)
  // a fall is said too, and fails until the lower count is committed (O1988); else a fix is held nowhere
  // a fall a new keep explains is no fix: said beside it
  const newly = (id) => Math.max(0, (kept[id] ?? 0) - (oldKept[id] ?? 0))
  for (const d of down) log(`guard: ${d.id} fell from ${d.was} to ${d.now}${newly(d.id) ? ` (${Math.min(newly(d.id), d.was - d.now)} newly kept, not fixed)` : ''}`)
  // a kept count that rose fails unless the person reviewed the new keeps (--allow-new-keeps); one that fell is said
  for (const u of kUp) log(`guard: ${u.id} kept rose from ${u.was} to ${u.now} ${allowNewKeeps ? '(allowed by --allow-new-keeps)' : '(a new keep hides a finding; review it, then run with --allow-new-keeps or write the baseline again)'}`)
  for (const d of kDown) log(`guard: ${d.id} kept fell from ${d.was} to ${d.now}`)
  for (const k of kNew) log(`guard: new keep: ${keyText(k.id)} (kept ${k.was} in the baseline, ${k.now} now) ${allowNewKeeps ? '(allowed by --allow-new-keeps)' : '(a keep the baseline does not have hides this finding; review it, then run with --allow-new-keeps or write the baseline again)'}`)
  const worse = up.length + hidden.length + unseen.length
  // (O1988) tighten: write the lower counts only when nothing rose; a rise or an unreviewed keep is never written
  if (tighten) {
    if (worse) { log(`guard: FAIL (not tightened: ${[up.length && `${up.length} task count${s(up.length)} rose`, hidden.length && `${hidden.length} kept count${s(hidden.length)} rose`, unseen.length && `${unseen.length} new keep${s(unseen.length)}`].filter(Boolean).join(', ')}; the run is ${r.out})`); return 1 }
    writeSafe(file, `${JSON.stringify({ made_at: new Date().toISOString(), run: r.meta.run_id, plugin_version: pluginInfo().version, counts: now, kept, kept_keys: keys, measured }, null, 2)}\n`, { within: root })
    log(`guard: tightened ${BASELINE} (${down.length} task count${s(down.length)} fell, none rose). Commit it with the fix.`)
    return 0
  }
  const bad = worse + down.length
  if (bad) log(`guard: FAIL (${[up.length && `${up.length} task count${s(up.length)} rose`, hidden.length && `${hidden.length} kept count${s(hidden.length)} rose`, unseen.length && `${unseen.length} new keep${s(unseen.length)}`, down.length && `${down.length} task count${s(down.length)} fell below the baseline: run \`ds-audit guard <project> --baseline tighten\` and commit ${BASELINE} with the fix, so the lower count${down.length === 1 ? ' holds' : 's hold'}`].filter(Boolean).join(', ')}; the run is ${r.out})`)
  else if (kUp.length || kNew.length) log(`guard: PASS (${[kUp.length && `${kUp.length} kept count${s(kUp.length)} rose`, kNew.length && `${kNew.length} new keep${s(kNew.length)}`].filter(Boolean).join(', ')}, allowed by --allow-new-keeps; no task count rose). To hold the new counts, run \`ds-audit guard <project> --baseline tighten\` and commit ${BASELINE}.`)
  else log('guard: PASS (no task count changed since the baseline)')
  return bad ? 1 : 0
}
