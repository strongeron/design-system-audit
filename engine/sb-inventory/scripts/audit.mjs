#!/usr/bin/env node
// Client entry point over the precision-tested extractors; no third-party runtime dependencies.
import './node-floor.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { constants, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, realpathSync, lstatSync, rmSync, openSync, closeSync } from 'node:fs'
import { readSafe, reportOf, writeSafe } from './safe-write.mjs'
import { basename, dirname, join, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { CHECK_JS, RUN_ID, againstRun, buildCompare, checkJs, checkLine, completed, storedCheck } from './compare.mjs'
import { exportRun, scrubPaths } from './export-run.mjs'
import { renderRun, runPrs, esc, CSS } from './render-run.mjs'
import { PARTS_FILE, keptParts, nextOf, runStatus, runTasks, runTrust, statusLine } from './report-page.mjs'
import { runPlan } from './plan.mjs'
import { isTrusted } from './parse.mjs'
import { KNIP_PIN } from './unused-code.mjs'
import { THEME_PARSER_PIN } from './theme-read.mjs'
import { pluginInfo, trustCommand } from './doctor.mjs'
import { KEEP_FILE, PLAN_SNAPSHOT, addKeep, earlierKeeps, newestPlan, oneLine, pruneKeeps, readKeep, wasOf } from './keep.mjs'
// contrast ships only when contrast-run.mjs is in the build (design-system-audit 0.1 has none)
const CONTRAST_PIN = await import('./contrast-run.mjs').then((m) => m.CONTRAST_PIN, () => null)
export const NO_CONTRAST = !CONTRAST_PIN || process.env.SBW_NO_CONTRAST === '1'

const HERE = dirname(fileURLToPath(import.meta.url)), PLUGIN = resolve(HERE, '../..')
// (O1840) the per-stage limit: 300 s failed a mid-size monorepo (inventory took 451 s); 900 s gives that run twice its time
export const STAGE_TIMEOUT = 900
/** a stage timeout in words, with the --timeout value to try next (double, at most the 3600 s cap) */
export const timeoutReason = (s) => (Number.isInteger(s) && s < 3600 ? `timed out after ${s} s; run again with --timeout ${Math.min(3600, s * 2)}` : `timed out after ${s ?? '?'} s (--timeout, at most 3600)`)
const HELP = `Design System Audit — facts first, no Storybook needed
Usage: ds-audit <project> [--out <empty-directory>] [--scope <relative-path>]... [--static-only] [--fail-on-partial] [--with-knip] [--with-design-lint] [--with-parser]${NO_CONTRAST ? '' : ' [--with-contrast]'} [--timeout <seconds>] [--against <run id or run>/report]
  ds-audit doctor <project> [--json]        read-only: which fact runs at which tier, and the action that raises it
  ds-audit check <run> [--project <path>] [--json] [--verbose]   check a report before reading or sending it (<run>: .ui-audit/<id> or its report/)
  ds-audit run <project> ...                same as ds-audit <project>
  ds-audit plan <run> [--check] [--decisions <file>] [--against <newer run>]   the colour plan (plan/plan.html; <run>: .ui-audit/<id> or its report/)
  ds-audit trust <project>                  for a PERSON at a terminal: trust the project (doctor prints the same command)
  ds-audit guard <project> [--baseline write|tighten] [--timeout <s>]   fail when a task count moves from the committed baseline (.design-audit-baseline.json); tighten writes the lower counts
                [--allow-new-keeps]              or when a task's kept count rises, unless a person reviewed the new keeps
  ds-audit prune <project> [--keep N] [--yes]   list (or, with --yes, delete) old run folders; keeps the N newest
                                                 (default 3) and the earlier run the newest one compares with
  ds-audit keep add <run> <handle> --reason "<the person's reason>" [--by <name>] [--project <path>]
                                                 keep one reviewed finding (<handle>: the one its tasks.md line shows,
                                                 <file>:<line>, or a record's id): writes .design-audit-keep.json (commit it in a
                                                 pull request); the next run leaves it out of the task counts
  ds-audit keep --prune <project> [--yes]       list (or, with --yes, remove) the keeps that matched nothing in the newest run

Requires Node.js 22+, bash, python3 and git. No dependency installation or trust changes.
Each run keeps its files in <project>/.ui-audit/<run>/ (git-ignored): report/, raw/discovery/ (the stage JSON), raw/logs/.
Outside .ui-audit/, the run changes no project file. Default report: <project>/.ui-audit/<run>/report/index.html
--scope may repeat; otherwise the detected project profile is used. --static-only disables project tool loading.
--timeout is the per-stage timeout in seconds (default ${STAGE_TIMEOUT}; 60–3600). A stage that times out names the value to try next.
--against names the earlier run that "Since the earlier run" compares with (a run id, .ui-audit/<id> or its report/). Default:
the newest earlier run that passes check, one at another commit first (a run at the same clean commit shows no change).
--with-knip (trusted projects only) runs the project's own Knip, else Knip ${KNIP_PIN} through npx from a cache outside the
project; it may use the network and writes nothing to the project.
--with-parser (no trust needed) reads the colour roles of a theme object in code (StyleX, MUI, Stitches, a styled-components or
Emotion theme, Panda tokens) with @babel/parser ${THEME_PARSER_PIN} through npx from a cache outside the project; it parses
text, runs no project code, may use the network and writes nothing to the project.
--with-design-lint (trusted projects only), when the project's own design-lint did not run, runs design-lint, oxlint and
@tailwindcss/node at exact pins (design-lint-run.mjs) through npx from a cache outside the project, on Tailwind 4.1.18+ with
a CSS token file only; it may use the network and writes nothing to the project.
${NO_CONTRAST ? '' : `--with-contrast computes WCAG 2 and APCA for the contrast pairs with colorjs.io ${CONTRAST_PIN} through npx from the same\nper-user cache; it needs no trusted project, because only colour strings reach it and no project code runs.\n`}Without these ${NO_CONTRAST ? "three" : "four"} flags a run makes no network call.
The run ends with check, stored in audit.json: "check: PASS", or "check: FAIL — do not use these numbers" and no Next line.
When check passes and a colour task has findings, the run also writes the colour plan (.ui-audit/<id>/plan/plan.html).
Exit 0: report produced, possibly partial; 1: pipeline failed, see audit.json; 2: invalid invocation;
3: with --fail-on-partial, a fact was not measured in full (the Partial line names them).
The audit reads source files only: it renders no page, so no runtime accessibility or computed-style check runs.
`
// package.json and the stage outputs: a link to /dev/zero or a huge file is not read
const READ_MAX = 256 << 20
const read = p => { try { return JSON.parse(readSafe(p, { max: READ_MAX })) } catch { return null } }
const inside = (root, p) => { const r = relative(root, p); return r === '' || (!r.startsWith('..' + '/') && r !== '..' && !isAbsolute(r)) }

/** a missing path is said in words, not as a raw Node error (ENOENT: …, lstat '…'). */
export const plainError = (e) => (e?.code === 'ENOENT' && e.path ? `no such file or folder: ${e.path}` : e?.message ?? String(e))

export function parseArgs(args) {
  const o = { scopes: [], timeout: STAGE_TIMEOUT, staticOnly: false }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--help' || a === '-h') return { help: true }
    if (a === '--static-only') { o.staticOnly = true; continue }
    if (a === '--fail-on-partial') { o.failOnPartial = true; continue }
    if (a === '--with-knip') { o.withKnip = true; continue }
    if (a === '--with-design-lint') { o.withDesignLint = true; continue }
    if (a === '--with-parser') { o.withParser = true; continue }
    if (a === '--with-contrast') { if (NO_CONTRAST) throw new Error('--with-contrast is not in this version; it comes in a later one'); o.withContrast = true; continue }
    if (['--out', '--scope', '--timeout', '--against'].includes(a)) {
      const v = args[++i]
      if (!v || v.startsWith('-')) throw new Error(`${a} needs a value`)
      if (a === '--scope') o.scopes.push(v)
      else if (a === '--timeout') { o.timeout = Number(v); if (!Number.isFinite(o.timeout) || o.timeout < 60 || o.timeout > 3600) throw new Error('--timeout must be 60–3600 seconds (the MCP tool takes the same range)') }
      else if (a === '--against') o.against = v
      else o.out = v
    } else if (a.startsWith('-') || o.project) throw new Error(`unexpected argument: ${a}`)
    else o.project = a
  }
  if (!o.project) throw new Error('project is required')
  return o
}

/** Every file under `dir` as path → size:mtime (empty when there is no folder). Links are listed, not followed. */
function fingerprint(dir, rel = '', out = new Map()) {
  let entries = []
  try { entries = readdirSync(join(dir, rel), { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const p = join(rel, e.name)
    if (e.isDirectory()) fingerprint(dir, p, out)
    else { const st = lstatSync(join(dir, p)); out.set(p, `${st.size}:${st.mtimeMs}`) }
  }
  return out
}
const changedFiles = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).sort()

export function storybookStatus(root) {
  // Workspaces may declare the dependency at the repository root and configure it at the scan root. The repository root
  // is the nearest folder up from root with a .git entry, found on disk: the repo's own git config (core.worktree=/) must
  // not widen the walk to every folder above the project
  let ancestor = root
  for (let p = root; ; p = dirname(p)) { if (existsSync(join(p, '.git'))) { ancestor = p; break } if (dirname(p) === p) break }
  const dirs = [root]
  if (inside(ancestor, root)) for (let p = dirname(root); p !== root && inside(ancestor, p); p = dirname(p)) { dirs.push(p); if (p === ancestor) break }
  const manifests = [], configs = [], dependencies = {}, scripts = {}
  for (const dir of dirs) {
    const pkg = read(join(dir, 'package.json'))
    if (pkg) {
      manifests.push(relative(root, join(dir, 'package.json')))
      for (const [k, v] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) if (k === 'storybook' || k.startsWith('@storybook/') || k.startsWith('@storybook-astro/')) dependencies[k] = v
      for (const [k, v] of Object.entries(pkg.scripts ?? {})) if (/storybook/.test(k + ' ' + v)) scripts[k] = v
    }
    // Only the scan root's config establishes this scanned workspace as configured.
    if (dir === root) for (const name of ['main.ts', 'main.js', 'main.mjs', 'main.cjs', 'main.mts', 'main.cts']) if (existsSync(join(dir, '.storybook', name))) configs.push(`.storybook/${name}`)
  }
  return { configured: Boolean(configs.length && (Object.keys(dependencies).length || Object.keys(scripts).length)), configs, manifests, dependencies, scripts, build: 'not run', limits: ['Configuration presence does not establish a working Storybook build. Installed packages alone do not count as configuration.'] }
}

function execute(command, args, root, log, timeout, env) {
  return new Promise(resolveResult => {
    // (rc scan) a fresh log in a fresh folder: an exclusive create that follows no link a local user planted there
    const fd = openSync(log, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    let child, timer, timedOut = false, interrupted = false
    try { child = spawn(command, args, { cwd: root, env, detached: process.platform !== 'win32', stdio: ['ignore', fd, fd] }) }
    catch (e) { closeSync(fd); resolveResult({ exit: null, error: e.message }); return }
    closeSync(fd)
    const kill = signal => { try { process.platform === 'win32' ? child.kill(signal) : process.kill(-child.pid, signal) } catch {} }
    const interrupt = () => { interrupted = true; kill('SIGKILL') }
    process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt)
    timer = setTimeout(() => { timedOut = true; kill('SIGKILL') }, timeout * 1000)
    child.once('error', e => { clearTimeout(timer); resolveResult({ exit: null, error: e.message }) })
    child.once('close', (exit, signal) => {
      clearTimeout(timer); process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt)
      // the stage log says why it stops here, so raw/logs names the kill, not only audit.json
      if (timedOut || interrupted) try { const a = openSync(log, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW); writeFileSync(a, `\n[ds-audit] ${timedOut ? `stopped: ${timeoutReason(timeout)}` : 'stopped: interrupted'}\n`); closeSync(a) } catch { /* the log is gone */ }
      resolveResult({ exit, signal, timed_out: timedOut, interrupted, ...(timedOut ? { timeout_s: timeout } : {}) })
    })
  })
}

// A gap line says this run lost records: a count left out, a part not measured, not judged or not read, or a stage failed.
// Every other limits line states what the rule counts (its scope), which holds on every run and so is no gap.
// limit: matched on the wording export-run writes; a tagged limit kind at each producer is the upgrade if wording drifts.
/** Put the coverage panel into index.html. The panel quotes tool errors (a Knip load error names the project path), so it is scrubbed like the JSON. */
export function addPanel(index, panel, ...roots) {
  const html = existsSync(index) ? readFileSync(index, 'utf8').replace('<main id="main" tabindex="-1">', `<main id="main" tabindex="-1">${panel}`)
    : `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>Audit failed</title><style>${CSS}</style><body><main id="main"><h1>Audit failed</h1>${panel}</main></body></html>`
  writeSafe(index, scrubPaths(html, ...roots), { within: dirname(index) })
}

/** The audit coverage panel that addPanel puts at the top of main. Built from audit.json alone, so a run can be re-rendered. */
export function coveragePanel(meta, runId) {
  const lines = (a) => a.length > 1 ? `<ul class="lines">${a.map(l => `<li>${esc(l)}</li>`).join('')}</ul>` : a.map(esc).join('')
  const st = (v) => `<span class="st st-${esc(v)}">${esc(v)}</span>`
  return `<section id="audit-coverage"><h2>Audit coverage and execution</h2>`
    + `<dl class="facts"><div><dt>Pipeline</dt><dd>${st(meta.status)}</dd></div></dl>`
    + `<h3>Stages</h3><ul class="stages">${meta.stages.map(s => `<li>${esc(s.name)} ${st(s.status)} <span class="muted">exit ${esc(s.exit ?? 'none')}</span></li>`).join('')}</ul>`
    + `<table class="data"><caption>Capability coverage</caption><thead><tr><th scope="col">Capability</th><th scope="col">Status</th><th scope="col">Gaps in this run</th><th scope="col">What the rule counts</th></tr></thead><tbody>${Object.entries(meta.capabilities).map(([name, c]) => `<tr><th scope="row">${esc(name)}</th><td data-label="Status">${st(c.status)}</td><td data-label="Gaps">${lines(c.reasons) || '<span class="muted">None reported.</span>'}</td><td data-label="Rule counts">${lines(c.scope ?? []) || '<span class="muted">Not stated.</span>'}</td></tr>`).join('')}</tbody></table>`
    + `<details class="fold"><summary>How to read this panel</summary><p>Measured describes extraction, not verified accuracy or complete framework coverage. Partial means this run lost records (a gap); measured means no gap was reported, not verified accuracy. Unavailable or failed checks are not zero findings.</p><p>The discovery reports this run read are kept in the project at .ui-audit/${esc(runId)}/raw/discovery/. No application source was edited by this run. Project tools run only under the existing trust policy.</p></details>`
    + `<p class="meta"><a href="audit.json">Execution manifest</a>. Stage logs hold raw tool output, so they stay in the project at .ui-audit/${esc(runId)}/raw/logs/ and are not part of this report.</p></section>`
}

export { nextOf } // in report-page.mjs, beside runPrs, so the MCP server reads the same rule

/** check-run.mjs on a run folder in its own process (it imports audit.mjs, which is running this): its JSON, or null. */
const runCheck = (out, root) => {
  const r = spawnSync(process.execPath, [join(HERE, 'check-run.mjs'), out, '--project', root, '--json'], { encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })
  try { return JSON.parse(r.stdout) } catch { return null }
}

/** The CLI's closing lines: the check line, the Trust line (pre-release 16), the status, and the Next line; Trust and Next
 * only when check passed. */
export const closing = (check, status, next, trust = () => null) => [checkLine(check), ...(check.status === 'pass' ? [trust()].filter(Boolean) : []), status, ...(check.status === 'pass' ? [next()] : [])].join('\n')

/** The CLI's last line: the first open pull request of tasks.md (runPrs, the same order as the page), with its
 * findings to do (proved) and to check (pattern). A note says how far it fell since the earlier run (compare.json). */
export function nextLine(run) {
  const prs = runPrs(run) // a split pull request counts once per part
  if (!prs.length) return 'Next: tasks.md — no pull request; step 0 says how to complete the report'
  const { next } = nextOf(prs)
  if (!next) return `Next: none — all ${prs.length} pull request${prs.length === 1 ? '' : 's'} in tasks.md are done (no finding left that is neither kept nor allowed)`
  // the parts of a split pull request share their task ids, so compare.json cannot say how far one part fell
  const c = read(join(run, 'compare.json')), rows = c?.comparable === true && Array.isArray(c.rows) ? c.rows : []
  const mine = next.folders ? [] : rows.filter((r) => next.tasks.some((t) => t.id === r.id) && Number.isInteger(r.was) && Number.isInteger(r.now))
  const was = mine.reduce((a, r) => a + r.was, 0), now = mine.reduce((a, r) => a + r.now, 0)
  // (O1840) a keep takes a finding out of the count, but it is no fix: say so, as guard and the Status line do
  const kept = Math.min(was - now, mine.reduce((a, r) => a + Math.max(0, (r.kept ?? 0) - (r.was_kept ?? 0)), 0))
  const fell = was - now > kept ? `fell from ${was} to ${now}${kept ? ` (${kept} newly kept, not fixed)` : ''}` : `${was - now} newly kept, not fixed (${was} to ${now})`
  return `Next: ${next.title} (branch ${next.branch}) — ${next.to_do} to do, ${next.to_check} to check; pull request ${next.n} of ${prs.length} in tasks.md${was > now ? `. Since the earlier run: ${next.title} ${fell}` : ''}`
}

/** true when a live process holds the lock. A lock whose pid is not running is stale (a run that
 * was killed before its cleanup); an empty or unreadable lock may be a run that is starting, so it counts as live. */
export function lockHeld(lock) {
  let pid
  try { pid = JSON.parse(readSafe(lock, { max: 4096 }) ?? 'null')?.pid } catch { return true }
  if (!Number.isInteger(pid) || pid <= 0) return true
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

/** Why a failed stage failed, in words: run.json, audit.json and the report's not-measured row name it. */
export function stageReason(s, allowsFindings = false) {
  if (s.timed_out) return timeoutReason(s.timeout_s)
  if (s.interrupted) return 'interrupted'
  if (s.error) return `did not start: ${s.error}`
  if (s.changed) return `wrote into .storybook/ (${s.changed.length} file${s.changed.length === 1 ? '' : 's'})`
  if (s.signal) return `killed by ${s.signal}`
  if (s.exit !== 0 && !(allowsFindings && s.exit === 1)) return `exit ${s.exit}`
  if (s.too_large_mb) return `wrote a ${s.too_large_mb} MB report, over the ${READ_MAX >> 20} MB the audit reads`
  return 'wrote no valid report'
}

export const GAP = /\b\d+ records? left out\b|\bnot measured\b|\bnot-judged\b|\bnot read by\b|\bfailed\b/i
export function capability(fact, failed) {
  const reasons = fact.limits ?? []
  const gaps = reasons.filter(l => GAP.test(l)), scope = reasons.filter(l => !GAP.test(l))
  if (failed) return { status: 'failed', reasons: [failed, ...gaps], scope }
  // A fact whose every count is null was not measured (export-run's contract), even when it has a limits line.
  if (fact.counts === null || Object.values(fact.counts).every(v => v === null)) return { status: 'unavailable', reasons: gaps.length ? gaps : reasons, scope: gaps.length ? scope : [] }
  // Measured means no gap was reported; it is extraction, not verified accuracy (the truth scores measure that).
  return { status: gaps.length ? 'partial' : 'measured', reasons: gaps, scope }
}

export async function audit(o) {
  const root = realpathSync(resolve(o.project))
  if (!lstatSync(root).isDirectory()) throw new Error('project must be a directory')
  for (const scope of o.scopes) if (isAbsolute(scope) || !existsSync(join(root, scope)) || !inside(root, realpathSync(join(root, scope)))) throw new Error(`scope must exist inside project: ${scope}`)
  const sb = join(root, '.storybook')
  if (existsSync(sb) && (lstatSync(sb).isSymbolicLink() || !lstatSync(sb).isDirectory())) throw new Error('.storybook must be a real directory')
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
  // a named earlier run is checked before the scan, so a wrong name costs no run
  const against = o.against ? againstRun(root, runId, o.against) : null
  const base = join(root, '.ui-audit'), raw = join(base, runId, 'raw')
  if (existsSync(base) && (lstatSync(base).isSymbolicLink() || !lstatSync(base).isDirectory())) throw new Error('.ui-audit must be a real directory')
  const out = resolve(o.out ?? join(base, runId, 'report'))
  // paths the written files may quote: the project (and its realpath), the output folder and this plugin
  const named = [o.project, root, [out, '<out>'], [PLUGIN, '<plugin>']]
  // Raw tool output can hold a boot error with a secret, so logs stay in the project, never in the shared report.
  const logs = join(raw, 'logs')
  // The report cannot sit in .storybook/ (the run puts that folder back as it was) or in this run's raw/.
  if (inside(out, root) || inside(sb, out) || inside(raw, out) || out === base) throw new Error('output cannot be the project, an ancestor, .ui-audit, .storybook or inside it')
  // Resolve existing output ancestors before creating anything, including paths through symlinks.
  let ancestor = out
  while (!existsSync(ancestor)) ancestor = dirname(ancestor)
  const physical = resolve(realpathSync(ancestor), relative(ancestor, out))
  if (inside(physical, root) || inside(sb, physical) || physical === base) throw new Error('output resolves to a protected project directory')
  if (existsSync(out) && (!lstatSync(out).isDirectory() || lstatSync(out).isSymbolicLink() || readdirSync(out).length)) throw new Error('output must be a new or empty real directory; previous runs are preserved')
  for (const tool of ['bash', 'python3', 'git']) if (spawnSync(tool, ['--version'], { stdio: 'ignore' }).status !== 0) throw new Error(`required tool unavailable: ${tool}`)
  mkdirSync(base, { recursive: true })
  // Written once so git never lists the folder: runs are kept (no pruning), and a run is evidence, not source.
  // 'wx' fails on any existing entry, a dangling link too, so a planted .gitignore link creates nothing
  try { writeFileSync(join(base, '.gitignore'), '*\n', { flag: 'wx' }) } catch (e) { if (e.code !== 'EEXIST') throw e }
  const lock = join(base, '.lock')
  let lockFd
  // the pid goes in at once, so the lock is never empty for long, and only the run
  // whose pid it holds removes it
  const take = () => { try { lockFd = openSync(lock, 'wx'); writeFileSync(lockFd, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() })); return true } catch { return false } }
  const mine = () => { try { return JSON.parse(readSafe(lock, { max: 4096 }) ?? 'null')?.pid === process.pid } catch { return false } }
  const drop = () => { try { closeSync(lockFd) } catch {} if (mine()) rmSync(lock, { force: true }) }
  if (!take()) {
    const seen = readSafe(lock, { max: 4096 })
    if (!existsSync(lock) || lockHeld(lock)) throw new Error(`another audit may be running: ${lock}; remove only after confirming its owner stopped`)
    // the pid in the lock is not running: a run stopped before its cleanup left it, so this run takes it and says so.
    // Read again right before the remove: a run that took it meanwhile wrote its own pid, and that lock stays
    if (readSafe(lock, { max: 4096 }) !== seen) throw new Error(`another audit may be running: ${lock}; remove only after confirming its owner stopped`)
    console.log(`Stale lock: ${lock} names a process that is not running; this run takes it.`)
    rmSync(lock, { force: true })
    if (!take()) throw new Error(`another audit may be running: ${lock}; remove only after confirming its owner stopped`)
  }
  // one handler for the whole run: a SIGINT or SIGTERM (an MCP cancel) while a stage runs stops
  // that stage (execute) and the run ends through finally. A signal between stages stops the next stage. The tail after
  // the last stage (export, render) is synchronous, so a signal there is handled only after finally: the run ends as it
  // was (pre-release 13 audit). onStop covers a signal while the event loop runs outside a stage.
  let inStage = false, onStop = null
  const stop = (sig) => { if (!inStage) onStop?.(sig) }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
  const discovery = join(raw, 'discovery')
  try {
    mkdirSync(out, { recursive: true }); mkdirSync(logs, { recursive: true }); mkdirSync(discovery, { recursive: true })
    const started = new Date().toISOString(), began = Date.now(), storybook = storybookStatus(root)
    const rev = spawnSync('git', ['-C', PLUGIN, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
    const dirty = spawnSync('git', ['-C', PLUGIN, 'status', '--porcelain', '--', '.'], { encoding: 'utf8' })
    const meta = { command: ['node', ...process.argv.slice(1)], project: basename(root), run_id: runId, started_at: started, cli: { revision: rev.status === 0 ? rev.stdout.trim() : null, dirty: dirty.status === 0 ? Boolean(dirty.stdout.trim()) : null, node: process.version }, logs, discovery, scopes: o.scopes, static_only: o.staticOnly || process.env.SB_STATIC_ONLY === '1', storybook, stages: [], capabilities: {} }
    onStop = (sig) => {
      meta.status = 'failed'; meta.interrupted = true; meta.reason = `interrupted by ${sig} outside a stage`
      try { writeSafe(join(out, 'audit.json'), scrubPaths(JSON.stringify(meta, null, 2), ...named) + '\n', { within: out }) } catch { /* the lock goes anyway */ }
      drop()
      console.error(`Pipeline: failed (${meta.reason}); the lock is removed.`)
      process.exit(130)
    }
    // An untrusted project runs static: a stage script that does not read the trust list itself (validate-design-system.sh
    // runs a project's own oxlint config when it names design-lint) still sees SB_STATIC_ONLY and skips project code.
    const trusted = !o.staticOnly && isTrusted(root)
    // --with-knip reaches unused-code.mjs through inventory-project.sh, --with-design-lint reaches design-lint-run.mjs through
    // validate-design-system.sh; each refuses an untrusted project (SB_STATIC_ONLY makes isTrusted false)
    const env = { ...process.env, ...(trusted ? {} : { SB_STATIC_ONLY: '1' }), ...(o.withKnip ? { SBW_WITH_KNIP: '1' } : {}), ...(o.withDesignLint ? { SBW_WITH_DESIGN_LINT: '1' } : {}), ...(o.withContrast ? { SBW_WITH_CONTRAST: '1' } : {}) }
    meta.trusted = trusted
    meta.with_knip = Boolean(o.withKnip)
    meta.with_design_lint = Boolean(o.withDesignLint)
    meta.with_parser = Boolean(o.withParser)
    meta.with_contrast = Boolean(o.withContrast)
    // Repo layout: <plugin>/shared/scripts/audit.mjs. Installed layout: <plugin>/skills/sb-inventory/scripts/audit.mjs (build.sh vendors it).
    const S = existsSync(join(HERE, '..', 'SKILL.md')) ? resolve(HERE, '../..') : join(PLUGIN, 'skills'), steps = [
      ['inventory', 'bash', [join(S, 'sb-inventory/scripts/inventory-project.sh'), ...o.scopes], 'project-inventory.json', true],
      ['usage', 'bash', [join(HERE, 'extract-component-usage.sh'), ...o.scopes], 'component-usage.json', false],
      ['health', 'bash', [join(S, 'sb-health/scripts/validate-design-system.sh'), '--no-stylelint', ...o.scopes], 'design-system-health.json', true],
      ['flows', 'bash', [join(S, 'sb-flows/scripts/extract-flows.sh'), ...o.scopes], 'flows.json', true],
      ['app-graph', process.execPath, [join(HERE, 'flows-to-app-graph.mjs'), root], 'app-graph.json', false],
      ['component-pages', 'python3', [join(HERE, 'build-component-pages.py'), root], 'component-pages.json', false],
      // (O1964) the theme object in code, read with a pinned parser; it always writes themes.json (a reason when it could not read)
      ...(o.withParser ? [['themes', process.execPath, [join(HERE, 'theme-read.mjs'), root, '--with-parser'], 'themes.json', false]] : []),
    ]
    // The stages write their reports to SBW_REPORTS, this run's raw/discovery/, never into the client's .storybook/ (they
    // default to .storybook/ when run as Workbench skills). The fingerprint below proves a run left .storybook/ as it was.
    env.SBW_REPORTS = discovery
    // and they read no Storybook Workbench settings (.storybook/workbench.json): Workbench is out of the audit's scope
    // export-run runs in this process, so the flag is set here too
    env.SBW_AUDIT = process.env.SBW_AUDIT = '1'
    const sbBefore = fingerprint(sb)
    for (const [name, command, args, report, allowsFindings] of steps) {
      console.log(`Scanning ${name}…`)
      inStage = true
      const t = Date.now(), result = await execute(command, args, root, join(logs, `${name}.log`), o.timeout, env)
      inStage = false
      const valid = read(join(discovery, report))
      // (O1973) a report over the read limit is not "no valid report": it says so. (O1980) twenty's component-pages.json
      // was 277 MB until fileIndex named each page by its file
      if (!valid) { try { const size = lstatSync(join(discovery, report)).size; if (size > READ_MAX) result.too_large_mb = Math.round(size / 2 ** 20) } catch {} }
      const ok = Boolean(valid) && !result.timed_out && !result.error && (result.exit === 0 || (allowsFindings && result.exit === 1))
      if (!ok) rmSync(join(discovery, report), { force: true })
      meta.stages.push({ name, ...result, status: ok ? 'completed' : 'failed', ...(ok ? {} : { reason: stageReason(result, allowsFindings) }), findings_exit: ok && result.exit === 1, elapsed_ms: Date.now() - t, log: `${name}.log`, report })
      if (result.interrupted) { meta.interrupted = true; meta.reason = `interrupted during the ${name} stage`; break }
    }
    // a stage that still wrote into .storybook/ is a bug of this plugin: the run names the files and fails
    meta.storybook_changed = changedFiles(sbBefore, fingerprint(sb))
    if (meta.storybook_changed.length) meta.stages.push({ name: 'storybook-untouched', status: 'failed', reason: stageReason({ changed: meta.storybook_changed }), log: null, report: null, changed: meta.storybook_changed })
    const failed = meta.stages.filter(s => s.status === 'failed')
    const producers = { families: ['inventory', 'usage'], 'written-rules': ['inventory', 'usage'], harness: ['inventory', 'usage'], states: ['inventory', 'usage', 'flows', 'component-pages'], detection: ['inventory'], components: ['inventory', 'usage'], graph: ['inventory', 'usage', 'flows', 'component-pages'], pages: ['flows'], props: ['usage'], 'raw-tags': ['usage'], tokens: ['inventory'], icons: ['inventory'], unused: ['inventory'], contrast: ['inventory'], values: ['health'] }
    // the keep file is a recorded input: read and validated once, copied to raw/keep.json with its sha256 in
    // audit.json, and applied from that copy; check replays the copy, so a later edit of the live file changes no old run
    let keep = null, plan = null
    const exportAll = (was) => {
      const exported = exportRun(root, out, { reports: discovery, keep: keep && { ...keep, was }, plan })
      for (const [name, fact] of Object.entries(exported.facts)) {
        const failure = failed.filter(s => producers[name]?.includes(s.name)).map(s => `${s.name} failed: ${s.reason}${s.log ? `; inspect .ui-audit/${runId}/raw/logs/${s.log}` : ''}`).join('; ')
        meta.capabilities[name] = capability(fact, failure)
      }
      const run = read(join(out, 'run.json'))
      run.command = ['ds-audit', root, '--out', out, ...o.scopes.flatMap(s => ['--scope', s]), ...(o.staticOnly ? ['--static-only'] : []), ...(o.withKnip ? ['--with-knip'] : []), ...(o.withDesignLint ? ['--with-design-lint'] : []), ...(o.withParser ? ['--with-parser'] : []), ...(o.withContrast ? ['--with-contrast'] : []), ...(against ? ['--against', against.id] : [])].join(' ')
      run.started_at = started
      // the plugin build that made this run: compare.mjs names it when two runs come from different builds
      run.plugin = pluginInfo()
      // a failed stage is named in run.json too, with its reason; an empty list says every stage completed
      run.failed_stages = failed.map(s => ({ name: s.name, reason: s.reason, log: s.log }))
      writeSafe(join(out, 'run.json'), scrubPaths(JSON.stringify(run, null, 2), ...named) + '\n', { within: out })
      renderRun(out)
    }
    try {
      writeSafe(join(out, 'run.json'), '{}\n', { within: out }) // Mark this CLI-owned run; exporter refuses arbitrary nonempty output folders.
      keep = readKeep(root) // a malformed keep file throws here: the export stage fails with its message, never applies nothing
      if (keep) { writeSafe(join(raw, 'keep.json'), keep.text, { within: raw }); meta.keep = { file: KEEP_FILE, snapshot: `.ui-audit/${runId}/raw/keep.json`, sha256: keep.sha256, entries: keep.keeps.length } }
      // the newest approved colour plan of the project is a recorded input too: copied to raw/colour-plan.json,
      // applied from the copy, replayed by check
      plan = newestPlan(root, runId)
      if (plan) { writeSafe(join(raw, PLAN_SNAPSHOT), plan.text, { within: raw }); meta.colour_plan = { from: plan.from, snapshot: `.ui-audit/${runId}/raw/${PLAN_SNAPSHOT}`, sha256: plan.sha256 } }
      exportAll([])
    } catch (e) { meta.export_error = e.message }
    meta.status = failed.length || meta.export_error ? 'failed' : 'completed'
    meta.elapsed_ms = Date.now() - began
    writeSafe(join(out, 'audit.json'), scrubPaths(JSON.stringify(meta, null, 2), ...named) + '\n', { within: out })
    // run comparison: written before the last render, so the page and tasks.md show was/now
    if (!meta.export_error) {
      let c = buildCompare(root, out, meta, { against })
      // a keep that was stale in the earlier run compare.json names and matches again is revived: its findings count
      // open. The earlier run is known only now, so the facts are exported again (rare: only when such an entry exists)
      const was = keep && c.earlier ? wasOf(keep.keeps, earlierKeeps(root, c.earlier.run_id)) : []
      if (was.some(Boolean)) try {
        exportAll(was)
        c = buildCompare(root, out, meta, { against: { id: c.earlier.run_id, dir: join(base, c.earlier.run_id, 'report') }, passes: () => true })
      } catch (e) { meta.export_error = e.message; meta.status = 'failed' }
      writeSafe(join(out, 'compare.json'), scrubPaths(JSON.stringify(c, null, 2), ...named) + '\n', { within: out })
    }
    // the sizes split, kept from the earlier run compare.json names, so part ids and folders stay
    const kept = meta.export_error ? null : keptParts(out, root)
    if (kept) writeSafe(join(out, PARTS_FILE), scrubPaths(JSON.stringify(kept, null, 2), ...named) + '\n', { within: out })
    const index = join(out, 'index.html')
    // The page reads audit.json itself (Run details), so it is rendered again now that audit.json exists. The
    // coverage panel stays for the one case with no page: the export failed before index.html was written.
    if (!meta.export_error && existsSync(index)) { renderRun(out); for (const f of [index, join(out, 'tasks.md')]) writeSafe(f, scrubPaths(readSafe(f, { max: 256 << 20, inside: out }) ?? '', ...named), { within: out }) }
    else addPanel(index, coveragePanel(meta, runId), ...named)
    // check is the last stage: it reads the finished run, then audit.json gets its result. check reads
    // only run_id and capabilities from audit.json and the page shows no `check`, so a later check of this run still passes
    if (!meta.export_error) {
      const t = Date.now()
      meta.check = { ...storedCheck(runCheck(out, root)), elapsed_ms: Date.now() - t }
      writeSafe(join(out, 'audit.json'), scrubPaths(JSON.stringify(meta, null, 2), ...named) + '\n', { within: out })
      // (pre-release 16) the page shows the stored check from check.js, written from audit.json as stored (scrubbed); check fails
      // when the two differ
      writeSafe(join(out, CHECK_JS), checkJs(JSON.parse(readSafe(join(out, 'audit.json'), { max: 64 << 20, inside: out })).check), { within: out })
    }
    // (O1905) the colour plan, when check passed and a colour task has findings: plan/ sits next to report/, which check
    // re-renders, so nothing check reads changes. Only in the run's own folder: with --out, plan/ would land beside it
    const planLine = !meta.export_error && meta.check?.status === 'pass' && runTasks(out).some((t) => (t.id === 'colours' || t.id === 'palette') && t.count > 0)
      ? (o.out ? 'Colour plan: not written (--out); run ds-audit plan <run>/report' : (() => { try { const p = runPlan(out, { project: root, fromRun: true }); return `Colour plan: ${p.html} (${p.rows} source${p.rows === 1 ? '' : 's'}${p.since ? `; ${p.since.new + p.since.changed} new or changed since the approved plan, ${p.since.applied} applied${p.approved ? ', approval carried' : ''}` : ''})` } catch (e) { return `Colour plan: not written (${plainError(e)})` } })())
      : null
    // (F10) export_error can quote a repo file's bytes (a JSON.parse message): oneLine before the terminal
    console.log(`Report: ${index}\nPipeline: ${meta.status}${failed.length ? ` (${failed.map(s => `${s.name} ${s.reason}`).join('; ')})` : ''}${meta.export_error ? ` (export: ${oneLine(meta.export_error, 500)})` : ''}; capability limits are in the report.`)
    if (planLine) console.log(planLine) // before the closing block: the CLI ends with the Next line
    // an opt-in the run refused (not trusted) is said here, not only in audit.json
    const refused = meta.trusted ? [] : [o.withKnip && '--with-knip', o.withDesignLint && '--with-design-lint', o.withContrast && '--with-contrast'].filter(Boolean)
    if (refused.length) console.log(`Refused: ${refused.join(', ')}: the project is not trusted, so ${refused.length > 1 ? 'they' : 'it'} did not run. A person runs this at a terminal (an agent must not), then runs the audit again: ${trustCommand(root)}`)
    if (!meta.export_error) console.log(closing(meta.check, statusLine(runStatus(out)), () => nextLine(out), () => runTrust(out))) // the status block's words (report-page statusOf)
    // a CI job that reads only the exit code sees a partial run with --fail-on-partial: exit 3
    const partial = Object.entries(meta.capabilities ?? {}).filter(([, c]) => c?.status && c.status !== 'measured').map(([n]) => n)
    if (o.failOnPartial && partial.length && meta.status !== 'failed') console.log(`Partial: ${partial.join(', ')} not measured in full (--fail-on-partial: exit 3)`)
    return { out, meta, refused, exit: meta.status === 'failed' ? 1 : o.failOnPartial && partial.length ? 3 : 0 }
  } finally {
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop)
    drop()
  }
}

// old run folders, newest first: each run writes a full folder (about 5 MB), so they pile up. Keeps the `keep`
// newest and the earlier run the newest one's compare.json names (its was counts are rechecked from that folder). Only a
// real folder named like a run id, inside <project>/.ui-audit, is ever removed; a symlink or any other name is left alone.
// Lists by default; deletes only with `yes`. Refuses while an audit holds the lock.
export function pruneRuns(project, { keep = 3, yes = false } = {}) {
  if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep must be a whole number of 1 or more')
  const base = join(realpathSync(resolve(project)), '.ui-audit')
  if (!existsSync(base)) return { base, kept: [], removed: [], skipped: [], deleted: false }
  // a planted symlink .ui-audit would point the delete at another folder: the audit's own guard
  if (lstatSync(base).isSymbolicLink() || !lstatSync(base).isDirectory()) throw new Error(`${base} must be a real directory, not a link`)
  if (existsSync(join(base, '.lock')) && lockHeld(join(base, '.lock'))) throw new Error(`an audit may be running: ${join(base, '.lock')}`)
  const all = readdirSync(base).filter((n) => RUN_ID.test(n) && lstatSync(join(base, n)).isDirectory()).sort().reverse()
  // only a full run (report/facts) is ranked: a run with --out leaves a raw-only folder here, which is neither
  // kept in place of a full run nor read for compare.json; it is listed as skipped and left alone
  const full = (n) => existsSync(join(base, n, 'report', 'facts'))
  const runs = all.filter(full), skipped = all.filter((n) => !full(n))
  // only a completed run takes a keep place: a failed or interrupted run never pushes out
  // the last good one, and it can be deleted
  const done = runs.filter((n) => completed(join(base, n, 'report')))
  const keepSet = new Set(done.slice(0, keep))
  // compare.json may be a committed link to /dev/zero: readSafe reads no link, device or huge file
  if (done.length) try { const c = JSON.parse(readSafe(join(base, done[0], 'report', 'compare.json'), { max: 1 << 20, inside: join(base, done[0]) })); if (RUN_ID.test(c?.earlier?.run_id ?? '')) keepSet.add(c.earlier.run_id) } catch {}
  const removed = runs.filter((n) => !keepSet.has(n))
  if (yes) for (const n of removed) { const d = join(base, n); if (dirname(realpathSync(d)) === base) rmSync(d, { recursive: true, force: true }) }
  return { base, kept: runs.filter((n) => keepSet.has(n)), removed, skipped, deleted: yes }
}

/** The newest completed run of a project (audit.json completed, check not failed) that applied a keep file: its keeps block. */
export function newestKeeps(root) {
  const base = join(root, '.ui-audit')
  let ids = []
  try { ids = readdirSync(base).filter((n) => RUN_ID.test(n)).sort().reverse() } catch { return null }
  for (const id of ids) { const dir = join(base, id, 'report'); if (completed(dir)) return { id, block: earlierKeeps(root, id) } }
  return null
}

/** `ds-audit keep add <run> <handle> --reason "…" [--by <name>] [--project <path>]` and `keep --prune <project> [--yes]`. */
export function keepCli(a) {
  const val = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined }
  const pos = a.filter((x, i) => !x.startsWith('--') && !['--reason', '--by', '--project'].includes(a[i - 1]))
  try {
    if (a.includes('--prune')) {
      const root = realpathSync(resolve(pos[0] ?? '.')), n = newestKeeps(root)
      if (!n) { console.error('ds-audit keep --prune: no completed run of this project; run the audit first'); return 2 }
      if (!n.block) { console.log(`The newest run (${n.id}) applied no keep file: nothing to prune.`); return 0 }
      const r = pruneKeeps(root, n.block, { yes: a.includes('--yes') })
      if (r.none) { console.log(`${KEEP_FILE}: none in this project.`); return 0 }
      console.log(`Stale keeps in ${KEEP_FILE} (no match in run ${n.id}): ${r.stale.length}`)
      for (const { index, entry: e } of r.stale) console.log(`  #${index} ${e.fact} ${e.kind} ${e.value ?? e.name} in ${e.file} (by ${e.by}, ${e.date}): ${e.reason}`)
      console.log(r.removed ? 'removed. Commit the keep file in a pull request.' : r.stale.length ? 'Run again with --yes to remove them.' : 'Nothing to remove.')
      return 0
    }
    if (pos[0] !== 'add' || pos.length !== 3) { console.error('usage: ds-audit keep add <run> <handle> --reason "<the person\'s reason>" [--by <name>] [--project <path>]\n       ds-audit keep --prune <project> [--yes]'); return 2 }
    const report = reportOf(resolve(pos[1]))
    if (!existsSync(join(report, 'facts'))) { console.error(`ds-audit keep: not a run folder (no facts/): ${report}`); return 2 }
    const p = val('--project'), root = p ? realpathSync(resolve(p)) : basename(report) === 'report' && basename(dirname(dirname(report))) === '.ui-audit' ? dirname(dirname(dirname(report))) : null
    if (!root) { console.error('ds-audit keep: this run is not in <project>/.ui-audit/<id>/report; pass --project'); return 2 }
    if (!/\S/.test(val('--reason') ?? '')) { console.error('ds-audit keep: a keep needs the reason the person gave: --reason "…"'); return 2 }
    // the finding must come from a run that passes check: a kept count is a number a person will rely on
    const c = runCheck(report, root)
    if (!c?.ok) { console.error(`ds-audit keep: check FAILED for ${report}, so no keep is written from it:\n  ${(c?.fails ?? ['check gave no result']).slice(0, 10).join('\n  ')}`); return 1 }
    const by = val('--by') ?? (spawnSync('git', ['config', '--global', 'user.name'], { encoding: 'utf8' }).stdout ?? '').trim()
    const r = addKeep(report, root, pos[2], { reason: val('--reason'), by })
    const e = r.entry
    console.log(`${r.renewed ? 'Renewed' : 'Kept'}: ${e.fact} ${e.kind} ${e.value ?? e.name} in ${e.file} (count ${e.count}), entry #${r.index} of ${KEEP_FILE}.\nCommit the keep file in a pull request; the next run leaves ${e.count === 1 ? 'this finding' : `these ${e.count} findings`} out of the task counts.`)
    return 0
  } catch (e) { console.error(`ds-audit keep: ${plainError(e)}`); return 2 }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let o
  // `check` runs check-run.mjs in its own process (it imports capability() from here; an in-process import would wait on this
  // module's own top-level await). Its exit is ours: 0 pass, 1 fail, 2 bad arguments.
  // `run` is the plain audit (`<cli> run <repo>` = `<cli> <repo>`); `trust` runs design-check.sh --trust in the project for
  // the PERSON at a terminal (it asks there; an agent must never run it, SECURITY.md T1)
  if (process.argv[2] === 'run') process.argv.splice(2, 1)
  if (process.argv[2] === 'trust') {
    const { CHECK } = await import('./doctor.mjs'), repo = resolve(process.argv[3] ?? '.')
    process.exit(existsSync(CHECK) ? spawnSync('bash', [CHECK, '--trust'], { cwd: repo, stdio: 'inherit' }).status ?? 2 : (console.error(`trust: ${CHECK} not found`), 2))
  }
  if (process.argv[2] === 'guard') {
    const a = process.argv.slice(3), b = a.indexOf('--baseline'), t = a.indexOf('--timeout')
    if (b >= 0 && !['write', 'tighten'].includes(a[b + 1])) { console.error('ds-audit guard: --baseline takes one word: write or tighten'); process.exit(2) }
    // (O1916) guard always runs the static audit: an opt-in such as --with-knip would be dropped without a word, so a CI
    // line that names one would read as if its findings were held. Every flag guard does not take stops it
    const odd = a.filter((x) => x.startsWith('-') && !['--baseline', '--timeout', '--allow-new-keeps'].includes(x))
    if (odd.length) { console.error(`ds-audit guard: ${odd[0]} is not a guard flag (guard takes --baseline write|tighten, --timeout <s>, --allow-new-keeps). Guard always runs the static audit: --with-knip and --with-design-lint findings are held only by the repo's own lint rules (the Lint rules pull request in tasks.md).`); process.exit(2) }
    const timeout = t >= 0 ? Number(a[t + 1]) : STAGE_TIMEOUT
    if (!Number.isFinite(timeout) || timeout < 60 || timeout > 3600) { console.error('ds-audit guard: --timeout must be 60–3600 seconds'); process.exit(2) }
    const { guard } = await import('./guard.mjs')
    try { process.exit(await guard(a.find((x, i) => !x.startsWith('--') && a[i - 1] !== '--baseline' && a[i - 1] !== '--timeout') ?? '.', { audit, write: b >= 0 && a[b + 1] === 'write', tighten: b >= 0 && a[b + 1] === 'tighten', allowNewKeeps: a.includes('--allow-new-keeps'), timeout })) }
    catch (e) { console.error(`ds-audit guard: ${plainError(e)}`); process.exit(2) }
  }
  if (process.argv[2] === 'prune') {
    const a = process.argv.slice(3), k = a.indexOf('--keep')
    try {
      const r = pruneRuns(a.find((x, i) => !x.startsWith('--') && a[i - 1] !== '--keep') ?? '.', { keep: k >= 0 ? Number(a[k + 1]) : 3, yes: a.includes('--yes') })
      console.log(`${r.base}\nkeep (${r.kept.length}): ${r.kept.join(', ') || 'none'}\n${r.skipped.length ? `skipped, not a full run (${r.skipped.length}): ${r.skipped.join(', ')}\n` : ''}${r.deleted ? 'deleted' : 'would delete'} (${r.removed.length}): ${r.removed.join(', ') || 'none'}${!r.deleted && r.removed.length ? '\nRun again with --yes to delete them.' : ''}`)
    } catch (e) { console.error(`ds-audit prune: ${plainError(e)}`); process.exit(2) }
    process.exit(0)
  }
  if (process.argv[2] === 'keep') process.exit(keepCli(process.argv.slice(3)))
  const sub = { check: 'check-run.mjs', doctor: 'doctor.mjs', plan: 'plan.mjs' }[process.argv[2]]
  if (sub) process.exitCode = spawnSync(process.execPath, [join(HERE, sub), ...process.argv.slice(3)], { stdio: 'inherit' }).status ?? 2
  else try { o = parseArgs(process.argv.slice(2)); if (o.help) console.log(HELP); else process.exitCode = (await audit(o)).exit }
  catch (e) { console.error(`ds-audit: ${plainError(e)}`); process.exitCode = 2 }
}
