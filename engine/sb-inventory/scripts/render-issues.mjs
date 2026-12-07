// render-issues.mjs — the issues of a run folder as data. The MCP `issues` tool
// returns issuesOf() as is; index.html and tasks.md read notMeasured().
//
// An issue is one row that points at one finding, judgement or limits line the run folder already holds (CONTEXT.md).
// This file adds no measurement: it only arranges facts/*.json, judgements.json and audit.json.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { keptFindings } from './keep.mjs'

const read = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const fmt = (n) => (Number.isFinite(n) ? n.toLocaleString('en-US') : 'not measured')

// A gap the person can close (trust the project, install or run a tool) names that step; any other gap is a limit of
// the plugin's extractors, not of the client's code.
// limit: matched on the wording the stage scripts write; a tagged reason kind at each producer is the upgrade.
const TRUST_TIER = new Set(['components', 'graph', 'pages', 'props', 'raw-tags', 'unused'])
const SETUP = /trust|not installed|is not in node_modules|--with-|regex path/i
/**
 * The capabilities of audit.json that are not measured (partial, unavailable or failed), each with its own reasons.
 * The rendered-* rows of older runs (a live run this CLI does not make) are left out. Shared by index.html, tasks.md
 * and the MCP `issues` tool, so all three say the same thing.
 */
export function notMeasured(audit) {
  const caps = audit?.capabilities && typeof audit.capabilities === 'object' ? Object.entries(audit.capabilities) : []
  return caps.filter(([name, c]) => c?.status && c.status !== 'measured' && !/^rendered-/.test(name)).map(([name, c]) => {
    const reasons = c.reasons?.length ? c.reasons : ['no reason given']
    // on an untrusted run a gap may come from a tool that runs only after trust (a Rails router feeds graph and
    // pages), so no gap is called a plugin limit until a trusted run still shows it.
    // Only the facts that read project code through the TypeScript tier or a backend lister change with trust.
    const untrusted = (audit?.trusted === false || audit?.static_only === true) && TRUST_TIER.has(name)
    const plugin_limit = !untrusted && c.status !== 'failed' && !reasons.some((r) => SETUP.test(r))
    const step = reasons.find((r) => /trust|not installed|is not in node_modules|--with-/i.test(r)) ?? reasons[0] // the line that names the step
    const fix = plugin_limit ? `Not measured: plugin limit, not your code. ${reasons[0]}`
      : untrusted && !SETUP.test(step) ? `May close after trust: run the audit again on the trusted project; if it stays, it is a plugin limit. ${step}` : step
    return { name, status: c.status, reasons, plugin_limit, fix }
  })
}

/** One fix line per judgement rule; a rule with no line here reads its own `why`. */
const RULE_FIX = {
  unused: 'Delete it, or import it where the app needs it.',
  'story-only': 'Use it in the app, or move it next to its stories.',
  'hard-coded': 'Replace its raw values with tokens.',
  'many-hard-coded': 'Start with this file: it has 5 or more raw values.',
  'stock-palette': 'Use theme tokens instead of stock palette classes.',
  'raw-tags': 'Use the kit component instead of the native tag.',
  'unused-props': 'Remove the props and values that no call site passes.',
}
const UNUSED_FIX = {
  component: 'Delete it.',
  file: 'Delete the file after you confirm nothing loads it.',
  export: 'Remove the export, or the code, if nothing imports it.',
  type: 'Remove the exported type if nothing imports it.',
  dependency: 'Remove the package from dependencies.',
  devDependency: 'Remove the package from devDependencies.',
}

/**
 * The issues of a run folder as data. Each group: { kind, title, source, fix, items: [{ issue, fix, evidence, … }] }.
 * Order is fixed (worst first inside a group) so the page and the MCP answer are the same on every call.
 */
const UNCOUNTED = new Set(['not-measured', 'allowed-by-client-lint', 'kept'])
const keptBy = (r) => r.allowed_by?.kind === 'keep'
export function issuesOf(dir) {
  const facts = {}
  const fd = join(dir, 'facts')
  if (existsSync(fd)) for (const f of readdirSync(fd).filter((x) => x.endsWith('.json')).sort()) facts[f.slice(0, -5)] = read(join(fd, f))
  const j = read(join(dir, 'judgements.json'))
  const audit = read(join(dir, 'audit.json'))
  const recs = (n) => (Array.isArray(facts[n]?.records) ? facts[n].records : [])
  const groups = []

  // a finding a keep names (allowed_by kind keep) is in the kept group only
  const unused = recs('unused').filter((r) => !keptBy(r))
  if (unused.length) groups.push({
    kind: 'unused', title: 'Unused code', source: 'facts/unused.json',
    fix: 'Each row names a component (source audit), or a file, export or package (source knip), that nothing in the scanned code uses. Only a "certain" row says delete it; a "likely" or "unverifiable" row may have a use the rule cannot follow (see the limits of facts/unused.json).',
    items: unused.map((r) => ({ issue: `${r.kind} ${r.name ?? r.file}`, confidence: r.confidence, source: r.source ?? null, fix: r.confidence === 'certain' ? UNUSED_FIX[r.kind] ?? 'Delete it.' : 'Check before you delete: another file may use it in a way the rule cannot follow.', evidence: r.evidence })),
  })

  // contrast (D5, D12): a WCAG AA fail, measured first; a likely one says so. APCA rides along, with no issue of its own.
  const cf = recs('contrast').filter((r) => r.wcag_aa === 'fail' && r.confidence !== 'not_measured' && !keptBy(r))
  if (cf.length) groups.push({
    kind: 'contrast', title: 'Colour pairs that fail WCAG AA contrast', source: 'facts/contrast.json',
    fix: 'A foreground on its background, read from the source in one theme and state. Measured: one element or rule sets both sides. Likely: the background is a parent element\'s in the same file, or the page\'s; check it on screen.',
    items: [...cf].sort((a, b) => (a.confidence === 'measured' ? 0 : 1) - (b.confidence === 'measured' ? 0 : 1) || (a.ratio ?? 0) - (b.ratio ?? 0)).map((r) => ({
      issue: `${r.fg} on ${r.bg}: ${r.ratio}:1 (${r.theme}${r.state !== 'default' ? `, ${r.state}` : ''})`, confidence: r.confidence, apca_lc: r.lc,
      fix: `Change the pair's tokens to reach ${r.kind === 'text' ? '4.5' : '3'}:1. Fix the token value in the theme, then check both themes.`, evidence: r.evidence ?? [],
    })),
  })

  const graded = Array.isArray(j?.records) ? j.records.filter((r) => r.grade && r.grade !== 'A') : []
  if (graded.length) groups.push({
    kind: 'judgement', title: 'Files graded below A', source: 'judgements.json',
    fix: 'A grade is a judgement made from the facts by stated rules; each rule that fires adds points.',
    items: [...graded].sort((a, b) => (b.points ?? 0) - (a.points ?? 0) || String(a.file).localeCompare(String(b.file))).map((r) => ({
      issue: `${r.name ?? r.file}: grade ${r.grade} (${r.points} points)`,
      grade: r.grade,
      rules: (r.fired ?? []).map((x) => x.id),
      fix: (r.fired ?? []).map((x) => RULE_FIX[x.id] ?? x.why).join(' '),
      evidence: [{ file: r.file }],
    })),
  })

  const tags = recs('raw-tags')
  if (tags.length) groups.push({
    kind: 'raw-tag', title: 'Native tags where a kit component exists', source: 'facts/raw-tags.json',
    fix: 'The app writes a native tag in places where its own kit already has a kit component with that tag as its root.',
    items: [...tags].sort((a, b) => (b.uses ?? 0) - (a.uses ?? 0)).map((r) => ({ issue: `<${r.tag}> used ${fmt(r.uses)} times`, parts: r.parts, fix: `Use ${(r.parts ?? []).join(' or ') || 'the kit component'} instead of <${r.tag}>.`, evidence: r.evidence })),
  })

  // visual states read from code (not rendered): focus removed with no replacement, a part with no hover, focus or disabled style
  const states = recs('states').filter((r) => !r.replaced)
  if (states.length) groups.push({
    kind: 'state', title: 'Visual states that may be missing (read from code, not rendered)', source: 'facts/states.json',
    fix: 'A focus ring removed with no focus-visible style near it, or a component that renders a native interactive element with no hover, focus or disabled style in its file or its own stylesheet. Open it in the browser before you change it.',
    items: states.map((r) => ({ issue: `${r.kind}: ${r.text}`, kind: r.kind, fix: r.kind === 'focus-removed' ? 'Add a visible focus-visible style (a ring or outline in a token colour).' : `Add the ${r.kind.replace(/^no-|-style$/g, '')} state with the project's tokens.`, evidence: r.evidence })),
  })

  // part (b): a value the client's lint allows (allowed_by) is listed apart and left out of the total
  const values = recs('values').filter((r) => !r.allowed_by)
  const allowed = recs('values').filter((r) => r.allowed_by && !keptBy(r))
  if (values.length) groups.push({
    kind: 'value', title: 'Raw values', source: 'facts/values.json',
    fix: 'A raw colour, size, spacing, type, offset or radius value in app code, where a design token should be.',
    items: [...values].sort((a, b) => String(a.kind).localeCompare(String(b.kind)) || String(a.file).localeCompare(String(b.file)) || (a.line ?? 0) - (b.line ?? 0)).map((r) => ({ issue: r.message ?? r.kind, kind: r.kind, fix: r.tokens?.length ? `${r.literal} equals ${r.tokens.join(' and ')}: use var(${r.tokens[0]}).` : 'Replace the value with a design token.', evidence: r.evidence })),
  })

  if (allowed.length) groups.push({
    kind: 'allowed-by-client-lint', title: "Allowed by your lint (not counted)", source: 'facts/values.json',
    fix: "Your own lint already allows these: a suppression comment covers the line, the path is ignored, or the rule is off there. They are not counted as issues.",
    items: allowed.map((r) => ({ issue: r.message ?? r.kind, kind: r.kind, allowed_by: `${r.allowed_by.kind}: ${r.allowed_by.ref}${r.allowed_by.source ? ` (${r.allowed_by.source})` : ''}`, fix: 'Nothing to fix here; change your lint rule if it should be an issue.', evidence: r.evidence })),
  })

  const orphans = recs('tokens').filter((r) => r.status === 'orphan' && !keptBy(r))
  if (orphans.length) groups.push({
    kind: 'orphan-token', title: 'Tokens nothing uses', source: 'facts/tokens.json',
    fix: 'The token is declared, and no scanned file reads it.',
    items: orphans.map((r) => ({ issue: r.name, category: r.category, fix: 'Use it where it belongs, or delete it if nothing needs it.', evidence: r.evidence })),
  })

  const kept = keptFindings(facts)
  if (kept.length) groups.push({
    kind: 'kept', title: 'Kept by your keep file (not counted)', source: 'summary.json keeps',
    fix: 'A person reviewed each one and kept it in .design-audit-keep.json, with a reason. They are not counted as issues.',
    items: kept.map((f) => ({ issue: `${f.fact} ${f.kind} ${f.value ?? f.name}`, kind: f.kind, allowed_by: `keep: ${f.allowed_by.ref}`, reason: f.allowed_by.reason ?? null, fix: 'Nothing to fix here; remove the keep entry if it should be an issue again.', evidence: [{ file: f.file, ...(Number.isInteger(f.line) ? { line: f.line } : { text: f.value ?? f.name }) }] })),
  })

  const gaps = notMeasured(audit)
  if (gaps.length) groups.push({
    kind: 'not-measured', title: 'Not measured, or measured in part', source: 'audit.json capabilities',
    fix: 'These are not zero findings: the run could not look, or lost records. Each row says why.',
    items: gaps.map((g) => ({ issue: `${g.name}: ${g.status}`, fix: g.fix, evidence: g.reasons.map((t) => ({ file: 'audit.json', text: t })) })),
  })

  const det = recs('detection')[0] ?? {}
  const c = (n) => facts[n]?.counts ?? {}
  const system = {
    name: read(join(dir, 'summary.json'))?.project?.name ?? null,
    design_system: det.design_system ?? null,
    libraries: Object.entries(det.libraries ?? {}).filter(([, on]) => on === true).map(([k]) => k),
    token_source: det.profile?.tokenSource ?? null,
    kit: det.profile?.kit ?? null,
    // label, fact, count key: each number is a checked count, quoted with its fact and key
    numbers: [
      ['component files', 'components', 'files'], ['dead components', 'components', 'dead'], ['vendored components', 'components', 'vendor'],
      ['routes', 'pages', 'routes'], ['tokens declared', 'tokens', 'declared'], ['tokens used', 'tokens', 'used'],
      ['icons', 'icons', 'icons'], ['raw values', 'values', 'values'],
    ].map(([label, fact, key]) => ({ label, fact, key, source: `facts/${fact}.json`, value: c(fact)[key] ?? null })),
    grades: read(join(dir, 'summary.json'))?.judgements?.grades ?? null,
    lint: facts.detection?.lint ?? null,
  }
  const by = (k) => allowed.filter((r) => r.allowed_by.kind === k).length
  const left_out = { allowed_by_client_lint: allowed.length, suppression: by('suppression'), ignore: by('ignore'), 'rule-off': by('rule-off'), kept: kept.length }
  return { system, groups, left_out, total: groups.filter((g) => !UNCOUNTED.has(g.kind)).reduce((n, g) => n + g.items.length, 0) }
}
