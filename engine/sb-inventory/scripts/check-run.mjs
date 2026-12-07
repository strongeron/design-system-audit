#!/usr/bin/env node
// check-run.mjs — check a finished run folder before anyone reads or sends it.
// It writes nothing. Each part compares the folder with what it says it came from:
//   numbers   every count against its rule in count_rules (the records, or the project's discovery file)
//   summary   summary.json counts are the fact files' counts
//   html      index.html is what render-run makes from these facts (the audit panel aside)
//   tasks     tasks.md is what render-run makes from these facts
//   check.js  the stored check the page shows is audit.json's check (pre-release 16); a run with no check.js shows "not loaded"
//   coverage  audit.json statuses are what capability() gives for these facts
//   evidence  every evidence file is in the project, its line exists, and the line names the record (graph and icons: listed only)
// keeps     the kept findings and keep states are what the run's copy of the keep file (raw/keep.json) gives
//   safety    no absolute path (the project, the run, home, temp, or a known root), no logs/ folder, no secret-looking line
// Exit 0: every check passed (unchecked items are listed). Exit 1: a check failed. Exit 2: bad arguments.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { gitSafe, readSafe, reportOf, routePartBefore } from './safe-write.mjs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { renderHtml, renderTasks } from './render-run.mjs'
import { CHECK_JS, checkJs, irregular, verifyCompare } from './compare.mjs'
import { families } from './families.mjs'
import { writtenRulesOf } from './written-rules.mjs'
import { harnessOf } from './harness.mjs'
import { statesOf } from './states.mjs'
import { inside } from './client-lint.mjs'
import { issuesOf } from './render-issues.mjs'
import { roleTokens } from './grades.mjs'
import { PRECISION_FILE, precisionFails } from './precision.mjs'
import { PLAN_SNAPSHOT, applyKeeps, applyPlanKeeps, earlierKeeps, keepMarks, oneLine, parseKeep, sha256, stripKeeps, wasOf } from './keep.mjs'

// run-folder files: a link, a device or a file over 64 MiB is not read
const read = (p) => { try { return JSON.parse(readSafe(p, { max: 64 << 20 })) } catch { return null } }
const length = (x) => (x == null ? null : Array.isArray(x) ? x.length : typeof x === 'object' ? Object.keys(x).length : null)
// `+left_out=<kind>` reads only the lines of one record kind ("2 records left out (unknown-utility): …"), for a fact that
// holds two kinds of record (tokens)
const leftOut = (limits, kind = null) => (limits ?? []).reduce((n, l) => n + (+((kind ? new RegExp(`^(\\d+) records? left out \\(${kind}\\)`) : /^(\d+) records? left out\b/).exec(l)?.[1] ?? 0)), 0)

/**
 * One count rule, as export-run writes it: `[len|count|sum|sum len] <records|fact|file.json> [path] [+left_out[=kind]] [where k=v]...`.
 * `where k=a|b` keeps a value that is one of a and b; `where k` keeps a set k, `where !k` an unset one.
 * A path step `*` takes every value (a single value is one value). `records` with a path reads that path on each record.
 * Returns the number, or { unchecked: why } when the source is not here.
 */
export function evalRule(rule, fact, files) {
  const w = rule.split(' '), verbs = []
  while (['len', 'count', 'sum'].includes(w[0])) verbs.push(w.shift())
  const src = w.shift()
  let path = null, plus = false
  const where = []
  for (let i = 0; i < w.length; i++) {
    if (w[i] === '+left_out') plus = true
    else if (w[i].startsWith('+left_out=')) plus = w[i].slice('+left_out='.length)
    else if (w[i] === 'where') where.push(w[++i].split('=')) // `where k`: k is set (allowed_by)
    else path = w[i]
  }
  const records = fact.records ?? []
  let list
  if (src === 'records') list = path ? records.map((r) => r[path]) : verbs[0] === 'count' ? records : [records]
  else {
    const base = src === 'fact' ? fact : files(src)
    if (base?.unchecked) return base
    list = [base]
    for (const seg of path ? path.split('.') : []) list = seg === '*' ? list.flatMap((x) => (x && typeof x === 'object' ? Object.values(x) : x == null ? [] : [x])) : list.map((x) => x?.[seg])
  }
  // a dotted key reads a field of a field (`where allowed_by.kind=keep`)
  const at = (x, k) => k.split('.').reduce((o, s) => o?.[s], x)
  for (const [k, v] of where) list = list.filter((x) => (k[0] === '!' ? at(x, k.slice(1)) == null : v === undefined ? at(x, k) != null : v.split('|').includes(String(at(x, k)))))
  const v = verbs.join(' ')
  let n = v === 'count' ? list.length : v === 'len' ? length(list[0]) : v === 'sum' ? list.reduce((a, x) => a + (x ?? 0), 0)
    : v === 'sum len' ? list.reduce((a, x) => a + (length(x) ?? 0), 0) : list[0]
  if (n === undefined) n = null
  return plus && n != null ? n + leftOut(fact.limits, plus === true ? null : plus) : n
}

// What an evidence line must name, per fact: a part, a tag, a token, a value. null: the line is checked to exist only.
const SUBJECT = {
  components: (r) => [r.name], graph: (r) => [r.name], tokens: (r) => [r.name, ...(r.text ? [r.text] : [])], icons: (r) => [r.name], unused: (r) => [r.name],
  values: (r) => [r.value], states: (r) => [r.text], harness: (r) => (r.verdict === 'vendored' ? [r.name, r.text] : [r.name]), 'raw-tags': (r) => [`<${r.tag}`], props: (r) => (r.props ?? []).map((p) => p.name),
}
// Facts whose evidence line is the definition or the use itself: a line that does not name the record fails. graph and
// icons evidence can be a use under another name (an alias, a dotted member, a dynamic import, an import.meta.glob), so
// there a line that does not name it is listed, not failed.
// a dynamic import (`dynamic(() => import("./login-01/page"))`) names the file, not its default export: a graph
// line names its record when it holds the quoted import path of the record's file, relative to the line's file.
// limit: relative paths only, extension dropped; an alias (`@/…`) or a folder import of index.tsx is still listed unnamed
const importsFile = (line, from, file) => {
  const p = relative(dirname(from), file).replace(/\.(?:[cm]?[jt]sx?|astro|svelte|vue)$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // a .svelte or .vue import keeps its extension (`import Button from './button.svelte'`), an .astro one may
  return new RegExp(`["'\`](?:\\./)?${p}(?:\\.(?:astro|svelte|vue))?["'\`]`).test(line)
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// the local names a file exports under `exported`: `export { Local as Exported }`. Read only for a line that names no record.
export const localsOf = (file, ls, exported) => {
  const all = [...ls.join('\n').matchAll(/\bexport\s*\{([^}]*)\}/g)].flatMap((m) => m[1].split(','))
    .map((x) => x.trim().match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/)).filter(Boolean)
  return all.filter((m) => m[2] === exported).map((m) => m[1])
}
const STRICT = new Set(['components', 'tokens', 'unused', 'values', 'raw-tags', 'props', 'harness', 'states'])
// a values record can join several colours from one line ("#58558c #c9c5f4"): each must be on that line
const colours = (v) => String(v).match(/[^\s(]+(?:\([^)]*\))?/g) ?? []
// (O1932) an app URL route is no disk path: the value of a route key ("href": "/workspace/create", plane) is skipped
const ROUTE_KEY = /["'](?:href|route|to|url|pathname|path_pattern|pattern)["']?\s*[:=]\s*["'`]?$/
/** The first absolute path in `text`, or null. `homes`: the folder names under /home on this machine. */
export function firstAbsolute(text, homes = HOMES) {
  const re = absoluteRe(homes)
  for (let m; (m = re.exec(text));) {
    if (!m[0].startsWith('/')) return m // a Windows path
    const before = text.slice(Math.max(0, m.index - 2000), m.index)
    // (O1932) a slash after a route part (`app/(all)/(dashboard)/workspace/`) or an alias (`"@/home/`) is in a relative path
    if (routePartBefore(before)) continue
    // (O1955) a route group that starts the string ("(marketing)/workspace/page.tsx") is a relative path when the next
    // part is a CI root name a route can share (workspace, srv, builds…); a home or temp root after it still fails
    if (/(?:^|[\s"'`<>,=:;])\([^/()\s]{1,80}\)$/.test(before.slice(-90)) && !/^\/(?:Users|home|private|var|tmp|root|opt|usr)\//.test(m[0])) continue
    // (O1940) a home path is never skipped as a route: a route key or a prop's value can hold a real home too
    if (/^\/(?:Users|home)\//.test(m[0])) return m
    if (ROUTE_KEY.test(before.slice(-40))) continue
    // a prop's counted values ("values": { "/workspace/create": 1 }) are strings the code passes, such as routes; the
    // project, home and temp roots are still caught by the known-root test before this pattern
    const v = [...before.matchAll(/"values"\s*:\s*\{/g)].pop()
    if (v && !before.slice(v.index).includes('}') && /"$/.test(before)) continue
    return m
  }
  return null
}
// (O1940) /home/<name>/<more> is a home with a path in it; /home/<name> alone is a route (react-router `/home/recent`,
// outline) unless <name> is a folder under /home on this machine (`homes`, read once). a /Users/you/ path always starts a home.
// (O1932) a `)` `]` `}` `@` `+` before the slash is judged by routePartBefore, not here, so `x)/Users/you/…` still fails.
// limit: a route with two or more parts under /home (`/home/recent/today`) fails as a path; upgrade: the route facts mark
// their values as routes. Each alternative scans one path part from a fixed prefix, so the pattern is linear.
const ROOTS = 'Users|private|var\\/folders|tmp|opt\\/homebrew|root|workspace|srv|mnt|usr\\/src|builds|github\\/workspace|runner'
const HOMES = (() => { try { return readdirSync('/home').filter((n) => /^[\w][\w.-]{0,63}$/.test(n)) } catch { return [] } })()
const absoluteRe = (homes) => new RegExp(`(?<![\\w.~-])\\/(?:(?:${ROOTS})\\/|home\\/[^\\s/"'\`<>\\\\]+\\/[^\\s"'\`<>]${homes.length ? `|home\\/(?:${homes.map((h) => h.replace(/\./g, '\\.')).join('|')})(?![\\w.-])` : ''})|\\b[A-Z]:\\\\{1,2}(?:Users|Documents)\\\\`, 'g')
const SECRETS = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bAKIA[0-9A-Z]{16}\b/, /\bgh[pousr]_[A-Za-z0-9]{36}\b/, /\bsk-[A-Za-z0-9_-]{20,}/, /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /(?:api[_-]?key|secret|password|passwd|auth[_-]?token)\\?["']?\s*[:=]\s*\\?["'][^"'\s\\]{12,}\\?["']/i]

/** The project a default run folder belongs to: <project>/.ui-audit/<id>/report (or, in an older build, <project>/.storybook/audit-runs/<id>). */
const projectOf = (run) => basename(run) === 'report' && basename(dirname(dirname(run))) === '.ui-audit' ? dirname(dirname(dirname(run)))
  : basename(dirname(run)) === 'audit-runs' && basename(dirname(dirname(run))) === '.storybook' ? dirname(dirname(dirname(run))) : null

/** An evidence file's text, or null. It must stay in the project, except a file under the project's own node_modules/
 * whose real path is still in a node_modules/<package>/ folder (a linked or shared install). */
export function readEvidence(root, file) {
  let pkg = false
  if (/^node_modules\//.test(file)) try { pkg = /\/node_modules\/(@[^/]+\/)?[^/]+\//.test(realpathSync(join(root, file))) } catch { /* no file */ }
  return readSafe(join(root, file), { max: 8 << 20, ...(pkg ? {} : { inside: root }) })
}

export async function checkRun(runDir, { project } = {}) {
  const run = reportOf(resolve(runDir)), fails = [], unchecked = [], parts = {}, notes = []
  const fail = (part, msg) => fails.push(`${part}: ${msg}`)
  if (!existsSync(join(run, 'facts'))) throw new Error(`not a run folder (no facts/): ${run}`)
  const root = project ? resolve(project) : projectOf(run)
  // a link, a FIFO or a device in the run folder is refused before any file of it is read: the
  // renderers, issuesOf and the comparison read its files with no link check, and a link to /dev/zero reads forever
  const odd = irregular(run)
  if (odd.length) {
    for (const rel of odd.slice(0, 20)) fail('safety', `${rel} is a link, a device or too large: a run folder holds only regular files, so nothing in it is read`)
    return { run, project: root, ok: false, fails, unchecked, notes, parts: { numbers: { checked: 0, unchecked: 0 }, evidence: { lines: 0, missing: 0, named: 0, unnamed: 0 } }, unnamed: [] }
  }
  // a run folder the repo commits is the repo's text, not a run this tool wrote (its
  // .ui-audit/.gitignore is `*`): a forged folder can be self-consistent, so check refuses it. The pathspec ignores case
  // (a committed .UI-AUDIT/). When git cannot answer (no git, a partial clone) this is listed as unchecked.
  if (root) {
    const folder = projectOf(run) ? dirname(run) : run, rel = relative(root, folder)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      // (commit review of 6f067854) git is asked about the lexical path, so no folder on the way may be a link: a linked
      // .ui-audit/ or run folder would make git answer for another path
      let p = root
      for (const seg of rel.split(/[\\/]/)) { p = join(p, seg); try { if (lstatSync(p).isSymbolicLink()) fail('safety', `${relative(root, p)} is a symlink, so whether the repo commits this run folder cannot be told`) } catch { /* checked below */ } }
      const tracked = gitSafe(root, ['ls-files', '-z', '--', `:(icase,literal)${rel}`, ':(icase,literal).ui-audit'])
      // a repo whose git cannot answer (a partial clone, a broken .git) fails closed. A folder with no .git at all (a zip)
      // cannot be told apart this way and stays unchecked. limit: upgrade is a per-user record of the run ids this tool wrote.
      // a .git in the project or any parent folder (a monorepo app sits below its repo root) means git should answer
      const inRepo = (() => { for (let d = root; ; d = dirname(d)) { if (existsSync(join(d, '.git'))) return true; if (dirname(d) === d) return false } })()
      if (tracked === null) inRepo ? fail('safety', 'git cannot list this project\'s files, so whether the repo commits this run folder is not known') : unchecked.push('tracked: the project has no git, so whether it ships this run folder is not known')
      else if (tracked) fail('safety', `git tracks ${rel}/ (${tracked.split('\0')[0]}): a run folder the repo commits is the repo's text, not a run this tool wrote`)
    }
  }
  if (!root) fail('project', 'no project: this run is not in <project>/.ui-audit/<id>/report, so pass --project; without it no evidence line is read')
  const runJson = read(join(run, 'run.json')) ?? {}, audit = read(join(run, 'audit.json'))
  // ds-audit keeps the discovery files a run read in <project>/.ui-audit/<id>/raw/discovery/; a run made by export-run alone read .storybook/.
  const id = /^[\w-]+$/.test(audit?.run_id ?? '') ? audit.run_id : null
  const reports = id ? `.ui-audit/${id}/raw/discovery` : '.storybook'
  const facts = Object.fromEntries(readdirSync(join(run, 'facts')).filter((f) => f.endsWith('.json')).sort().map((f) => [f.slice(0, -5), read(join(run, 'facts', f))]))

  // the discovery file a rule names, only when it is the one this run read (same generatedAt)
  const cache = {}
  const files = (name) => cache[name] ??= (() => {
    if (!root) return { unchecked: 'no project given (--project)' }
    // a rule comes from the run folder, which the repo can write: only a bare report name, read inside
    // the reports folder with no link, device or oversize file
    if (!/^[\w-]+(?:\.[\w-]+)*\.json$/.test(name)) return { unchecked: `${String(name).slice(0, 60)} is no report name` }
    const text = readSafe(join(root, reports, name), { max: 256 << 20, inside: join(root, reports) })
    let d = null
    try { d = text === null ? null : JSON.parse(text) } catch { /* not JSON */ }
    if (!d) return { unchecked: `${reports}/${name} is not in the project` }
    const then = runJson.reports?.[name]?.generatedAt, now = d.generatedAt ?? d.meta?.generatedAt ?? null
    if (then && now !== then) return { unchecked: `${reports}/${name} was written again after this run` }
    return d
  })()

  // numbers
  let numChecked = 0
  for (const [name, f] of Object.entries(facts)) {
    if (!f) { fail('contract', `facts/${name}.json is not JSON`); continue }
    for (const k of ['fact', 'definition', 'counts', 'limits', 'records']) if (!(k in f)) fail('contract', `facts/${name}.json has no ${k}`)
    // tool_runs: one object per tool, in the order of the `tools` strings, each naming its tool and whether it ran
    const runs = f.tool_runs
    // an older run has no tool_runs: listed as unchecked, not failed (as an older judgement is)
    if (!Array.isArray(runs)) unchecked.push(`${name} tool_runs: a run from an older build`)
    else {
      if (runs.length !== f.tools?.length) fail('contract', `${name} tool_runs has ${runs.length} entries, but tools has ${f.tools?.length ?? 0}`)
      runs.forEach((t, i) => {
        if (!(typeof t?.name === 'string' && t.name && typeof t.ran === 'boolean')) fail('contract', `${name} tool_runs ${i} has no name or no ran (true or false)`)
        else if (!t.ran && !(typeof t.reason === 'string' && t.reason.trim())) fail('contract', `${name} tool_runs ${i} (${t.name}) did not run and gives no reason`)
        // limit: same tool means the string names it (and its version); upgrade when `tools` is dropped: nothing to compare
        const label = f.tools?.[i] ?? ''
        if (t && !(label.includes(t.name) && (!t.version || label.includes(t.version)) && label.includes('not run') === (t.ran === false))) fail('contract', `${name} tool_runs ${i} (${t.name}) is not tools ${i} (${label})`)
      })
    }
    f.records?.forEach((r, i) => {
      if (!r.evidence?.length) fail('contract', `${name} record ${i} has no evidence`)
      for (const e of r.evidence ?? []) if (!(typeof e.file === 'string' && e.file && (Number.isInteger(e.line) && e.line > 0 || (e.line === undefined && typeof e.text === 'string' && e.text.trim())))) fail('contract', `${name} record ${i} has evidence with no file and line or text`)
    })
    for (const [k, v] of Object.entries(f.counts ?? {})) {
      const rule = f.count_rules?.[k]
      if (v === null) continue
      if (!rule) { unchecked.push(`${name}.${k}: no rule`); continue }
      const got = evalRule(rule, f, files)
      if (got?.unchecked) { unchecked.push(`${name}.${k}: ${got.unchecked}`); continue }
      numChecked++
      // a value read from a report file is not printed: the line says only that the numbers differ
      const fromFile = !['records', 'fact'].includes(rule.split(' ').find((x) => !['len', 'count', 'sum'].includes(x)))
      if (got !== v) fail('numbers', `${name}.${k} is ${v}, but its rule (${rule}) gives ${fromFile ? 'another number' : got}`)
    }
  }
  // every nav edge is listed with file:line evidence or unresolved with a reason, so nav_edges = listed + unresolved
  const pc = facts.pages?.counts
  if (pc?.nav_edges != null && 'nav_edges_listed' in pc) {
    numChecked++
    if (pc.nav_edges !== pc.nav_edges_listed + pc.nav_edges_unresolved) fail('numbers', `pages.nav_edges is ${pc.nav_edges}, but nav_edges_listed + nav_edges_unresolved is ${pc.nav_edges_listed + pc.nav_edges_unresolved}`)
    facts.pages.nav_edges?.forEach((e, i) => { if (!(e.from?.length && e.to && e.evidence?.length && e.evidence.every((v) => typeof v.file === 'string' && v.file && Number.isInteger(v.line) && v.line > 0))) fail('contract', `pages nav edge ${i} has no source, target or file:line`) })
    facts.pages.unresolved?.forEach((u, i) => { if (!u.reason) fail('contract', `pages unresolved edge ${i} has no reason`) })
  }
  // part (b): a values record the client's lint allows names why, and issuesOf (the MCP issues tool) counts every other one
  const vals = facts.values?.records ?? []
  vals.forEach((r, i) => { if (r.allowed_by && !(['suppression', 'ignore', 'rule-off', 'keep'].includes(r.allowed_by.kind) && r.allowed_by.ref)) fail('contract', `values record ${i} has allowed_by with no kind or ref`) })
  if (facts.values) {
    numChecked++
    const shown = issuesOf(run).groups.find((g) => g.kind === 'value')?.items.length ?? 0
    if (shown !== vals.filter((r) => !r.allowed_by).length) fail('numbers', `issues show ${shown} hard-coded values, but values holds ${vals.filter((r) => !r.allowed_by).length} records with no allowed_by`)
  }
  // the kept findings: replayed from the copy of the keep file this run read (raw/keep.json), never the live
  // file, so an edit of .design-audit-keep.json after the run changes no old run. The marks, the states and their counts
  // must be what that copy gives on this run's findings.
  const sum = read(join(run, 'summary.json')), kblock = sum?.keeps ?? null, pblock = sum?.plan_keeps ?? null, marks = keepMarks(facts)
  if (!kblock && !pblock) { if (marks.length) fail('keeps', `${marks.length} findings are kept, but summary.json names no keep file`) }
  else {
    const snapDir = root && id ? join(root, '.ui-audit', id, 'raw') : null
    const copy = structuredClone(facts)
    stripKeeps(copy)
    let replay = true
    if (kblock) {
      const snap = snapDir ? readSafe(join(snapDir, 'keep.json'), { max: 1 << 20, inside: snapDir }) : null
      let keeps = null
      if (snap === null) unchecked.push('keeps: raw/keep.json (the keep file this run read) is not here, so the kept findings are not replayed')
      else if (sha256(snap) !== kblock.sha256 || (audit?.keep && audit.keep.sha256 !== kblock.sha256)) fail('keeps', 'raw/keep.json is not the keep file this run applied (its sha256 is not the one summary.json keeps names)')
      else try { keeps = parseKeep(snap) } catch (e) { fail('keeps', `raw/keep.json: ${e.message}`) }
      if (!keeps) replay = false
      else {
        // each entry's state in the earlier run (revived needs it): checked against the earlier run compare.json names
        const was = keeps.map((_, i) => kblock.entries?.[i]?.was ?? null), eid = read(join(run, 'compare.json'))?.earlier?.run_id ?? null
        if (eid && root && existsSync(join(root, '.ui-audit', eid, 'report', 'summary.json'))) { if (JSON.stringify(wasOf(keeps, earlierKeeps(root, eid))) !== JSON.stringify(was)) fail('keeps', `the earlier states of the keeps are not what the earlier run ${eid} gives`) }
        else if (eid) unchecked.push(`keeps: the earlier run ${eid} is not in the project, so which keeps were stale there is not checked`)
        else if (was.some(Boolean)) fail('keeps', 'a keep reads stale in an earlier run, but compare.json names no earlier run')
        const again = applyKeeps(copy, keeps, { sha256: kblock.sha256, was })
        if (JSON.stringify(again) !== JSON.stringify(kblock)) fail('keeps', 'summary.json keeps (states, matches, counts) is not what raw/keep.json gives on this run\'s findings')
      }
    }
    // the colour plan's keeps: replayed from raw/colour-plan.json, the copy of the approved plan this run read
    if (pblock && replay) {
      const snap = snapDir ? readSafe(join(snapDir, PLAN_SNAPSHOT), { max: 64 << 20, inside: snapDir }) : null
      let plan = null
      if (snap === null) unchecked.push(`keeps: raw/${PLAN_SNAPSHOT} (the colour plan this run read) is not here, so the plan keeps are not replayed`)
      else if (sha256(snap) !== pblock.sha256 || (audit?.colour_plan && audit.colour_plan.sha256 !== pblock.sha256)) fail('keeps', `raw/${PLAN_SNAPSHOT} is not the colour plan this run applied (its sha256 is not the one summary.json plan_keeps names)`)
      else try { plan = JSON.parse(snap) } catch (e) { fail('keeps', `raw/${PLAN_SNAPSHOT} is not JSON (${e.message})`) }
      if (!plan) replay = false
      else if (JSON.stringify(applyPlanKeeps(copy, plan, { sha256: pblock.sha256, from: pblock.from })) !== JSON.stringify(pblock)) fail('keeps', `summary.json plan_keeps is not what raw/${PLAN_SNAPSHOT} gives on this run's findings (an approved plan whose approval still holds)`)
    }
    if (replay) {
      numChecked++
      if (JSON.stringify(keepMarks(copy)) !== JSON.stringify(marks)) fail('keeps', `the kept findings are not what ${[kblock && 'raw/keep.json', pblock && `raw/${PLAN_SNAPSHOT}`].filter(Boolean).join(' and ')} give${kblock && pblock ? '' : 's'} on this run's findings`)
    }
  }
  // the project judgement role_tokens is what grades.mjs roleTokens gives from the checked counts and the recorded stack
  const rt = read(join(run, 'judgements.json'))?.project?.role_tokens
  if (!rt) unchecked.push('judgements: no project judgement role_tokens (a run from an older build)')
  else if (!rt.inputs || !('palette_named' in rt.inputs)) unchecked.push('judgements: role_tokens reads step_named (a run from an older build)')
  else {
    numChecked++
    const inputs = { ...rt.inputs, colour_tokens: facts.tokens?.counts?.colour_tokens ?? null, palette_named: facts.tokens?.counts?.palette_named ?? null, stock_colour: facts.values?.counts?.stock_colour ?? null }
    for (const k of ['colour_tokens', 'palette_named', 'stock_colour']) if (rt.inputs?.[k] !== inputs[k]) fail('judgements', `role_tokens reads ${k} ${rt.inputs?.[k]}, but the facts count ${inputs[k]}`)
    // limit: the stack inputs (tailwind_v4, stack_reason, token_source) are taken as recorded, not read again from the project
    const want = roleTokens(inputs)
    if (want.state !== rt.state) fail('judgements', `role_tokens is ${rt.state}, but its rule gives ${want.state} from these counts`)
  }
  parts.numbers = { checked: numChecked, unchecked: unchecked.length }

  // summary
  const summary = read(join(run, 'summary.json'))
  if (!summary) fail('summary', 'summary.json is missing')
  else for (const [name, f] of Object.entries(facts)) if (JSON.stringify(summary.counts?.[name] ?? null) !== JSON.stringify(f?.counts ?? null)) fail('summary', `summary.json counts for ${name} differ from facts/${name}.json`)

  // precision: the review copy the page quotes; its precision and interval follow from each kind's n and correct.
  // limit: the counts themselves are taken as the review wrote them (the labels stay out of the package); upgrade: ship a hash of the labels
  if (existsSync(join(run, PRECISION_FILE))) { const P = read(join(run, PRECISION_FILE)); for (const m of P ? precisionFails(P) : [`${PRECISION_FILE} is not JSON`]) fail('precision', m) }

  // html: byte for byte, no block is cut out first
  const index = join(run, 'index.html')
  if (!existsSync(index)) fail('html', 'index.html is missing')
  else if (readSafe(index, { max: 64 << 20 }) !== renderHtml(run)) fail('html', 'index.html is not what render-run makes from these facts (edited after the run, or made by another version)')

  // check.js (pre-release 16): written by the run after check, so check never writes or needs it; when it is here, the page
  // shows it, so it must be audit.json's stored check, byte for byte
  if (existsSync(join(run, CHECK_JS))) {
    const want = audit?.check ? checkJs(audit.check) : null
    if (readSafe(join(run, CHECK_JS), { max: 1 << 20 }) !== want) fail('check.js', want ? `${CHECK_JS} is not the check stored in audit.json (edited after the run): the page would show another result` : `${CHECK_JS} is here, but audit.json holds no check result`)
  }

  // tasks: tasks.md is what render-run makes from these facts, like index.html
  const tasksMd = join(run, 'tasks.md')
  // families and written-rules are judged from this run's other facts and the project's current text: check judges them
  // again, so a record edited by hand (a copy count set to 0, a verdict flipped) fails (review F7). The source can change
  // after the run, so a difference is an evidence failure, like a missing evidence line.
  if (root) {
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
    const recs = (n) => facts[n]?.records ?? []
    if (facts.families?.counts && facts.components?.records) {
      const readSource = (file) => { try { return inside(root, file) ? readFileSync(join(root, file), 'utf8').slice(0, 1_000_000) : null } catch { return null } }
      const again = families({ components: recs('components'), values: recs('values'), unused: recs('unused'), props: recs('props'), readSource })
      if (!same(again.counts, facts.families.counts) || !same(again.records, facts.families.records)) fail('evidence', 'families: the records are not what families.mjs gives from this run\'s facts and the current source')
    }
    if (facts['written-rules']?.counts) {
      const again = writtenRulesOf(root, facts)
      if (!same(again.counts, facts['written-rules'].counts) || !same(again.records, facts['written-rules'].records)) fail('evidence', 'written-rules: the records are not what written-rules.mjs gives from this run\'s facts and the current docs')
    }
    if (facts.states?.counts) {
      // judged again from the files this run's facts name and their current text
      const again = statesOf(root, facts)
      if (!same(again.counts, facts.states.counts) || !same(again.records, facts.states.records)) fail('evidence', 'states: the records are not what states.mjs gives from this run\'s facts and the current source')
    }
    if (facts.harness?.counts) {
      // judged from what the run read: its agent files, and each path it found or did not find answers the same
      const again = harnessOf(root, facts, facts.harness)
      if (again.changed?.length) unchecked.push(`harness: ${again.changed.length} paths are not as the run found them (${again.changed.slice(0, 5).join(', ')}); judged as the run read them`)
      if (!same(again.counts, facts.harness.counts) || !same(again.records, facts.harness.records) || !same(again.checklist, facts.harness.checklist)) fail('evidence', 'harness: the records or the checklist are not what harness.mjs gives from this run\'s facts and the current agent files')
    }
  }
  { const v = verifyCompare(run, root); for (const m of v.fails) fail('compare', m.replace(/^compare: /, '')); unchecked.push(...v.unchecked) }
  if (!existsSync(tasksMd)) fail('tasks', 'tasks.md is missing (a run made before tasks.md, or the file was removed)')
  else if (readSafe(tasksMd, { max: 64 << 20 }) !== renderTasks(run)) fail('tasks', 'tasks.md is not what render-run makes from these facts (edited after the run, or made by another version)')

  // coverage
  if (audit?.capabilities) {
    const { capability } = await import('./audit.mjs')
    for (const [name, c] of Object.entries(audit.capabilities)) {
      if (!facts[name]) continue
      const want = capability(facts[name], c.status === 'failed' ? c.reasons?.[0] : null).status
      if (want !== c.status) fail('coverage', `audit.json says ${name} is ${c.status}; its facts give ${want}`)
    }
  }

  // evidence
  const ev = { lines: 0, missing: 0, named: 0, unnamed: 0, unnamedList: [] }
  if (!root) unchecked.push('evidence: no project given (--project)')
  else {
    const linesOf = {}
    // an evidence path that is a link, a device or out of the project is not read
    // a file under the project's own node_modules/ may resolve out of the project (a linked or shared install):
    // it is read when its real path is still in a node_modules/<package>/ folder. Any other file must stay in the project.
    const lines = (file) => linesOf[file] ??= readEvidence(root, file)?.split('\n') ?? null
    const lstatOr = (f) => { try { return lstatSync(f) } catch { return null } }, noInstall = new Set()
    // only a checkout with no node_modules/ at all is "no install here"; one file missing from an install still fails
    const installed = Boolean(lstatOr(join(root, 'node_modules')))
    for (const [name, f] of Object.entries(facts)) for (const r of f?.records ?? []) {
      const subjects = SUBJECT[name]?.(r)
      r.evidence?.forEach((e, i) => {
        ev.lines++
        const p = resolve(root, e.file ?? '')
        if (isAbsolute(e.file ?? '') || relative(root, p).startsWith('..')) { ev.missing++; fail('evidence', `${name}: ${e.file} is outside the project`); return }
        const ls = lines(e.file)
        // (b14 Q8) a node_modules/ file that this checkout does not have (no install here) cannot be re-read: unchecked,
        // not fail. A file that is there but resolves out of a package folder still fails
        if (!ls && !installed && relative(root, p).split(sep)[0] === 'node_modules') { noInstall.add(e.file); return }
        if (!ls) { ev.missing++; fail('evidence', `${name}: ${e.file} is not in the project`); return }
        if (e.line === undefined) return
        if (e.line > ls.length) { ev.missing++; fail('evidence', `${name}: ${e.file}:${e.line} is past the file's ${ls.length} lines`); return }
        // props: the i-th evidence line is the i-th prop's line; other facts: any of the record's names
        const want = name === 'props' ? [subjects?.[i]] : subjects
        if (!want?.length || want[0] == null) return
        const line = ls[e.line - 1]
        if (name === 'values' ? colours(want[0]).every((p) => line.includes(p)) : want.some((s) => line.includes(s))) { ev.named++; return }
        if (name === 'graph' && r.file && importsFile(line, e.file, r.file)) { ev.named++; return }
        // (O1973) a part exported under another name (`export { Layer as ProfilingContextMenuLayer }`, sentry; twenty
        // `export { StyledStepListContainer as SidePanelStepListContainer }`): its definition line names the local name
        if ((name === 'components' || name === 'unused') && r.name && localsOf(e.file, ls, r.name).some((l) => new RegExp(`(?<![\\w$])${esc(l)}(?![\\w$])`).test(line))) { ev.named++; return }
        // (O1973) a value split over lines (appsmith `var(` then `--appsmith-color-black-900` on the next line)
        if (name === 'tokens' && /\bvar\(\s*$/.test(line) && want.some((s) => (ls[e.line] ?? '').trimStart().startsWith(s))) { ev.named++; return }
        ev.unnamed++
        const msg = `${name}: ${e.file}:${e.line} does not name ${want.join(' / ')}`
        if (STRICT.has(name)) fail('evidence', msg)
        else ev.unnamedList.push(msg)
      })
    }
    if (noInstall.size) unchecked.push(`evidence: ${noInstall.size} file${noInstall.size === 1 ? '' : 's'} under node_modules/ not re-read: no install here (${[...noInstall].slice(0, 3).join(', ')}${noInstall.size > 3 ? ', …' : ''})`)
  }
  parts.evidence = { lines: ev.lines, missing: ev.missing, named: ev.named, unnamed: ev.unnamed }
  // evidence lines belong to the commit the run read: when the project moved since, say so. The check still fails.
  if (root && fails.some((f) => f.startsWith('evidence: '))) {
    const then = typeof runJson.commit === 'string' ? runJson.commit : null, now = gitSafe(root, ['rev-parse', 'HEAD'])?.trim() || null
    // run.json holds the short sha (file_scope.py git), so the same commit is a prefix of HEAD
    if (then && now && !now.startsWith(then)) notes.push(`the project changed since this run (commit ${then.slice(0, 12)}, now ${now.slice(0, 12)}), so evidence lines may no longer match; run a new audit to check the current source`)
  }

  // safety
  // lstat: a link in the run folder is not followed; it is reported below, and nothing behind it is read
  const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return lstatSync(p).isDirectory() ? [p, ...walk(p)] : [p] })
  // (O1940) this machine's roots, each also as its real path: on macOS the temp folder /var/folders/… is /private/var/folders/…
  const real = (r) => { try { return realpathSync(r) } catch { return r } }
  const knownRoots = [...new Set([root, run, homedir(), tmpdir()].filter(Boolean).flatMap((r) => [r, real(r)]))].filter((r) => r.length > 1)
  for (const p of walk(run)) {
    const rel = relative(run, p)
    if (/(^|\/)logs$/.test(rel) && lstatSync(p).isDirectory()) fail('safety', `${rel}/ is a logs folder: stage logs stay in the project`)
    if (lstatSync(p).isDirectory()) continue
    const text = readSafe(p, { max: 64 << 20 })
    if (text === null) { fail('safety', `${rel} is a link, a device or too large: a run folder holds only regular files`); continue }
    const known = knownRoots.find((r) => text.includes(r))
    const abs = known ? { index: text.indexOf(known) } : firstAbsolute(text)
    if (abs) fail('safety', `${rel} holds an absolute path (${text.slice(abs.index, abs.index + 40).split(/["\s<]/)[0]}…)`)
    for (const re of SECRETS) if (re.test(text)) fail('safety', `${rel} has a line that looks like a secret (${re.source.slice(0, 24)}…)`)
  }

  return { run, project: root, ok: fails.length === 0, fails, unchecked, notes, parts, unnamed: ev.unnamedList }
}

// the unnamed lines are one summary line; `verbose` lists them all (the JSON always keeps the full list)
export function formatCheck(r, { verbose = false } = {}) {
  const pct = (a, b) => (b ? `${(100 * a / b).toFixed(1)}%` : '—')
  const e = r.parts.evidence, line = (t) => oneLine(t, Infinity)
  return [
    `check: ${r.ok ? 'PASS' : `FAIL (${r.fails.length})`}`,
    `  numbers   ${r.parts.numbers.checked} counts recomputed from their rules; ${r.parts.numbers.unchecked} items unchecked`,
    `  evidence  ${e.lines} lines; ${e.missing} missing; ${e.named}/${e.named + e.unnamed} name their record (${pct(e.named, e.named + e.unnamed)})`,
    // (F30) these lines carry repo file names and run-folder strings: control characters out before the terminal
    ...r.fails.map((f) => `  FAIL ${line(f)}`),
    ...(r.notes ?? []).map((n) => `  note ${line(n)}`),
    ...r.unchecked.map((u) => `  unchecked ${line(u)}`),
    ...(!r.unnamed.length ? [] : verbose ? r.unnamed.map((u) => `  does not name: ${line(u)}`) : [`  ${r.unnamed.length} evidence lines do not name their record; listed with --verbose`]),
  ].join('\n')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const a = process.argv.slice(2), json = a.includes('--json'), verbose = a.includes('--verbose'), pi = a.indexOf('--project')
  const dir = a.find((x, i) => !x.startsWith('--') && (pi < 0 || i !== pi + 1))
  if (!dir || (pi >= 0 && !a[pi + 1])) { console.error('Usage: check-run.mjs <run> [--project <path>] [--json] [--verbose]   (<run>: <project>/.ui-audit/<id> or its report/)'); process.exit(2) }
  try {
    const r = await checkRun(dir, { project: pi >= 0 ? a[pi + 1] : undefined })
    console.log(json ? JSON.stringify(r, null, 2) : formatCheck(r, { verbose }))
    process.exitCode = r.ok ? 0 : 1 // not process.exit(): it cuts a piped stdout off at 64 KB
  } catch (err) { console.error(err.message); process.exit(2) }
}
