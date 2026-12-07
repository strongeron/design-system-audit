// grades.mjs — a grade A to F per component file, from the facts the other reports hold.
//
//   node grades.mjs <health.json> <.storybook dir>     adds `grades` to the health report
//
// A grade is a judgement, not a fact: it changes no measured number and fails no gate. Each rule adds its points
// when its signal reaches `min`, and the total picks the grade. To change a rule, a weight or a limit, copy RULES
// to <project>/.storybook/grade-rules.json and edit it there.
import { realpathSync, writeFileSync } from 'node:fs'
import { join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scopesOf } from './parse.mjs'
import { readSafe } from './safe-write.mjs'

export const RULES = {
  limits: [['A', 0], ['B', 1], ['C', 3], ['D', 5]], // more points than the last limit is F
  rules: [
    { id: 'unused', points: 4, signal: 'unused', why: 'Nothing imports it, and no story does.' },
    { id: 'story-only', points: 2, signal: 'storyOnly', why: 'Only a story imports it; the app does not.' },
    { id: 'hard-coded', points: 1, signal: 'hardCoded', why: 'Its code has a hard-coded value: a raw colour, an inline style colour, or a raw or arbitrary type, spacing, size, offset or radius value.' },
    { id: 'many-hard-coded', points: 1, signal: 'hardCoded', min: 5, why: 'It has 5 or more such values.' },
    { id: 'stock-palette', points: 1, signal: 'stockPalette', why: 'It uses a stock palette class where the system has a semantic token.' },
    { id: 'raw-tags', points: 1, signal: 'rawTags', why: 'It writes a native tag where a kit component exists.' },
    { id: 'unused-props', points: 1, signal: 'unusedProps', why: 'It declares a prop or a value that no call site passes.' },
  ],
}

// the colour part of HARD_CODED: design-lint's two rules, and the regex path's raw-color. The values fact counts it as
// hard_coded_colour, so a design-lint run and a regex run count colours through one list.
export const HARD_CODED_COLOUR = new Set(['no-raw-color', 'no-style-color', 'raw-color'])
export const HARD_CODED = new Set([...HARD_CODED_COLOUR, 'no-arbitrary-typography', 'no-arbitrary-spacing', 'no-arbitrary-radius', 'raw-spacing', 'raw-size', 'raw-type', 'raw-offset', 'raw-radius'])
// design-lint's rule, and the regex path of validate-design-system.sh
export const STOCK = new Set(['no-spectral-color', 'palette-class'])
// the kinds export-run.mjs writes as `values` records: the two sets above, a class or var() whose token is not
// declared (design-lint, and the regex path), and design-lint's strict-preset rules. Grades read HARD_CODED and STOCK only.
export const VALUES = new Set([...HARD_CODED, ...STOCK, 'no-undefined-token', 'undefined-token', 'no-opacity-modifier', 'no-dark-variant', 'no-component-color-override', 'token-constraints'])
// the families the regex path matches (PALETTE_RE in validate-design-system.sh)
const FAMILIES = 'red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone'
const FAMILY = new RegExp(`^--color-(${FAMILIES})-`)
const CLASS_FAMILY = new RegExp(`-(${FAMILIES})-[0-9]`)
const key = (p) => normalize(p).replace(/^\.\//, '')
const JUDGED = new Set(['app', 'mounted'])

/**
 * The palette families a tailwind.config redefines: the keys of each `colors: { … }` object (`theme.colors` or
 * `theme.extend.colors`) whose value is an object, read as text, never run. null: there is no config file.
 * limit: a family built by a spread or an import (`...brandColors`) is not seen; running the config is spec part 4.
 */
export function configFamilies(root) {
  for (const ext of ['ts', 'js', 'mjs', 'cjs']) {
    // a committed link to /dev/zero would read forever: readSafe reads a regular file only
    let text = readSafe(join(root, `tailwind.config.${ext}`), { inside: root })
    if (text === null) continue
    text = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
    const out = new Set()
    for (const m of text.matchAll(/\bcolors\s*:\s*\{/g)) {
      let depth = 1, top = ''
      for (let i = m.index + m[0].length; i < text.length && depth > 0; i++) {
        const c = text[i]
        if (c === '{') { if (depth === 1) top += '{'; depth++ } else if (c === '}') depth--
        else if (depth === 1) top += c
      }
      for (const k of top.matchAll(/["']?([a-z]+)["']?\s*:\s*\{/g)) out.add(k[1])
    }
    return out
  }
  return null
}

/**
 * One signal table per component file. A rule whose report is missing or cut short is named in `notJudged`.
 * `scope` is file → scope from file_scope.py: only `app` and `mounted` files are graded. null: scope not measured.
 */
export function signals({ health, inventory, usage, scope = null, root = null }) {
  const files = {}
  const notJudged = []
  const at = (file) => (files[key(file)] ??= {})
  const bump = (file, signal, n = 1) => { if (files[key(file)]) files[key(file)][signal] = (files[key(file)][signal] ?? 0) + n }
  if (!usage?.declared) return { files, notJudged: ['every rule: no component-usage.json, so there is no list of component files'] }
  if (!scope) notJudged.push('file scope: not measured (file_scope.py did not run), so a story or a test file may be graded as app code')
  for (const file of Object.values(usage.declared)) if (!scope || JUDGED.has(scope.get(key(file)))) at(file)
  const checks = health?.summary?.checksRun
  if (checks && !checks.some((c) => /^(raw-color|design-lint)/.test(c))) notJudged.push('hard-coded, many-hard-coded, stock-palette: the health report ran no source rule')
  // a palette-class finding holds its classes in `value`; a class of a family the project declares itself (a
  // --color-blue-* token, so an @theme or :root palette) is the system's own colour, not a stock one
  const own = new Set((inventory?.tokens?.map ?? []).map((t) => t.token?.match(FAMILY)?.[1]).filter(Boolean))
  // a family the tailwind.config redefines (`neutral: { 50: … }`) is the system's own colour too
  const config = root ? configFamilies(root) : null
  for (const f of config ?? []) own.add(f)
  const stock = (f) => f.kind !== 'palette-class' || !f.value || f.value.split(/\s+/).some((c) => !own.has(c.match(CLASS_FAMILY)?.[1]))
  for (const f of health?.findings ?? []) {
    if (!f.file) continue
    if (HARD_CODED.has(f.kind)) bump(f.file, 'hardCoded')
    if (STOCK.has(f.kind) && stock(f)) bump(f.file, 'stockPalette')
  }
  if (health?.findings?.some((f) => f.kind === 'palette-class')) {
    if (health.findings.some((f) => f.kind === 'palette-class' && !f.value)) notJudged.push('stock-palette, in part: a palette-class finding with no value (a report older than this rule) counts whatever its family')
    // with no config file to read (no root, or a config under another name), a family it redefines still counts
    if (!config && (inventory?.libraries?.tailwindV3 || [inventory?.profile?.tokenSource].flat().includes('tailwind-config'))) notJudged.push('stock-palette, in part: tailwind.config is not read, so a palette family it redefines still counts')
    else if (config) notJudged.push('stock-palette, in part: tailwind.config is read as text, not run, so a palette family it builds by a spread or an import still counts')
  }
  if (usage.rawTags) { for (const t of Object.values(usage.rawTags)) for (const [file, n] of Object.entries(t.files)) bump(file, 'rawTags', n) }
  else notJudged.push(`raw-tags: component-usage.json has rawTags: null (${usage.meta?.parser ? 'no .tsx or .jsx file was parsed' : 'the regex path ran'}), so raw tags were not measured`)
  // a call site that spreads props (`<PricingCard {...plan} />`) may pass a declared prop: extract-component-usage.sh puts
  // each one a spread may carry (another app file writes its name) under declaredButUnknown, so declaredButUnused is judged
  // as it is. Before, any spread hid them all: umami Chart's updateMode, a name no other file writes, never fired.
  const spread = Object.entries(usage.components ?? {}).filter(([name, c]) => c.declaredButUnknown?.length && usage.declared[name] && c.spreads > 0)
  for (const [name, c] of Object.entries(usage.components ?? {})) if (c.declaredButUnused?.length && usage.declared[name]) bump(usage.declared[name], 'unusedProps', c.declaredButUnused.length)
  if (spread.length) notJudged.push(`unused-props, in part: ${spread.length} component(s) get a {...spread} at a call site, which may pass a prop another file names, so those props are not judged: ${spread.slice(0, 3).map(([n]) => n).join(', ')}`)
  const comp = inventory?.components
  if (!comp) notJudged.push('unused, story-only: no project-inventory.json')
  // (O1933) a stack the audit does not read: the inventory measured no dead list
  else if (!Array.isArray(comp.dead)) notJudged.push('unused, story-only: the inventory measured no dead list (see its limits)')
  // an older inventory listed only the first 30 dead files: grading that list would grade only a part
  else if (comp.dead.length < comp.byKind.components.dead + comp.byKind.pages.dead + comp.byKind.app.dead) notJudged.push('unused, story-only: the inventory lists only a part of the dead files')
  else for (const d of [...comp.dead, ...(comp.deadModules ?? [])]) bump(d.file, d.usedBy === 'stories' ? 'storyOnly' : 'unused')
  // no-story is not a grade rule (owner, 2026-11-23): a grade is evidence of the UI system, not story coverage, and
  // a rule that turned on with the first story made one app's grades fall when a Storybook was added.
  notJudged.push('a failing story and an accessibility violation: story results are keyed by story, not by file')
  return { files, notJudged }
}

/**
 * The precision of the tokens fact's palette_named=true calls against hand labels (evals/fixtures/role-labels.json), as
 * test-role-split.sh measures it with token-usage.py is_palette_named (owner decision 2026-11-25): [calls the
 * labels call primitive, palette_named=true calls], pooled over the design and the held-out Tailwind 4 + CSS token
 * examples; heldout_sources is the number of held-out examples with at least one call. The test fails when these drift.
 * A wrong absent needs a role token that is palette-named, so the bar is on these calls, not on per-token agreement.
 * limit: one entry, because every labelled example is Tailwind 4 + CSS tokens, the only stack the judgement reads;
 * no project is named here (the package is published, and some labelled examples are private).
 */
export const ROLE_SPLIT = { bar: 0.9, min_n: 10, design: [99, 99], heldout: [115, 115], heldout_sources: 2 }
export const ROLE_RULE = 'absent when colour_tokens - palette_named = 0 and stock_colour >= 1; present otherwise. null unless libraries.tailwindV4, Tailwind 4.1.18+ with a CSS token file (design-lint-run.mjs stackReason), the counts are measured, and 90% or more of the held-out palette_named=true calls are primitives on n >= 10 hand labels.'

/**
 * The project judgement role_tokens: { state: 'absent' | 'present' | null, limits }. A judgement, not a fact: it
 * reads the tokens and values counts and the stack, and adds no measurement. There is no partial state and no share.
 */
export function roleTokens({ tailwind_v4, stack_reason, token_source, colour_tokens, palette_named, stock_colour }, split = ROLE_SPLIT) {
  const not = (why) => ({ state: null, limits: [`role tokens: not judged on ${tailwind_v4 ? 'Tailwind 4' : 'a stack with no Tailwind 4'} with tokenSource ${JSON.stringify(token_source ?? null)}; ${why}`] })
  if (!tailwind_v4) return not(`tokens from ${JSON.stringify(token_source ?? null)} are not read as names and values`)
  if (stack_reason) return not(stack_reason)
  if ([colour_tokens, palette_named, stock_colour].some((n) => typeof n !== 'number')) return not('colour_tokens, palette_named or stock_colour is not measured')
  const [ok, calls] = split.heldout
  if (calls < split.min_n || ok / calls < split.bar) return not(`${ok} of ${calls} held-out palette_named=true calls are primitives by hand label, under the ${100 * split.bar}% bar on n >= ${split.min_n}`)
  return {
    state: colour_tokens - palette_named === 0 && stock_colour >= 1 ? 'absent' : 'present',
    // what the bar does not cover, in plain words
    limits: [
      `role tokens: the bar is met on ${ok} of ${calls} held-out palette_named=true calls, but the hand labels are by an agent; no person has checked them.`,
      `role tokens: the ${calls} held-out calls come from ${split.heldout_sources} projects, so the bar rests on ${split.heldout_sources} token sets.`,
      'role tokens: a custom family word (--charcoal-*, --sand-*, --color-brand-*) is not palette-named, so a project whose palette uses one reads present even with no role tokens.',
      'role tokens: no labelled project is truly absent, so how often absent is right for a whole project is not measured.',
    ],
  }
}

/** `{ grade, points, fired }` for one signal table. */
export function gradeOf(sig, rules = RULES) {
  const fired = rules.rules.filter((r) => (sig[r.signal] ?? 0) >= (r.min ?? 1))
  const points = fired.reduce((n, r) => n + r.points, 0)
  return { grade: rules.limits.find(([, max]) => points <= max)?.[0] ?? 'F', points, fired: fired.map((r) => r.id) }
}

/** The `grades` block: a count per grade, and every file that is not an A with the rules that fired. */
export function grades(reports, rules = RULES) {
  const { files, notJudged } = signals(reports)
  const summary = Object.fromEntries([...rules.limits.map(([g]) => g), 'F'].map((g) => [g, 0]))
  const out = {}
  for (const [file, sig] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    const g = gradeOf(sig, rules)
    summary[g.grade]++
    if (g.points) out[file] = g
  }
  return { note: 'A judgement, not a fact. It fails no gate.', rules: rules.rules.map(({ id, points, min, why }) => ({ id, points, ...(min ? { min } : {}), why })), limits: rules.limits, summary, files: out, notJudged }
}

// the .storybook reports are repo files too, so read as the config above; the cap is the
// inventory's size, not a config's
const read = (path, inside) => { try { return JSON.parse(readSafe(path, { max: 64 << 20, inside }) ?? 'null') } catch { return null } }

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [healthPath, dir] = process.argv.slice(2)
  if (!healthPath || !dir) { console.log('usage: node grades.mjs <health.json> <.storybook dir>'); process.exit(2) }
  const health = read(healthPath)
  // each report must sit in the project (the folder the health script runs from), so a dir that is a link out of it
  // is no way round the check (the reports folder in an audit run, <project>/.ui-audit/<run>/raw/discovery, is inside)
  const root = process.cwd()
  if (!health) process.exit(1)
  const rules = read(join(dir, 'grade-rules.json'), root) ?? RULES
  const usage = read(join(dir, 'component-usage.json'), root)
  // the report paths are relative to the project root, which is where the health script runs this
  const scope = usage?.declared ? scopesOf(process.cwd(), [...new Set(Object.values(usage.declared).map(key))]) : null
  health.grades = grades({ health, inventory: read(join(dir, 'project-inventory.json'), root), usage, scope, root: process.cwd() }, rules)
  writeFileSync(healthPath, JSON.stringify(health, null, 2))
}
