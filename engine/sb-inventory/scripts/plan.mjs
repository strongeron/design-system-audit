// plan.mjs — the colour plan of a checked run (semantic colours spec part 2, owner 2026-11-26): before any edit, the
// agent fills a plan, a person sees it as a page and approves it, and after the fixes the same page shows progress.
//
//   ds-audit plan <run>/report                    write <run>/plan/colour-plan.json (kept on re-run) and plan.html
//   ds-audit plan <run>/report --check            also check the plan; exit 1 when a rule fails
//   ds-audit plan <run>/report --against <newer run>/report   progress: each place applied or still raw
//   --project <path>   the project the places are in, when the run folder was moved out of it
//
// The plan lives in the run folder next to report/ (check re-renders report/ only, so a plan edit never fails check).
// The script fills every number (places, nearest token, ΔE, values); the agent fills only proposed_role, decision,
// reason and (after a reviewer says a colour may change) accept_change per row, and `approved` after the person says yes in chat. Nothing here edits project code.
// limit: an agent could write `approved` without a real yes (like the trust list): documented, not prevented.
import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { readSafe, reportOf, writeSafe } from './safe-write.mjs'
import { basename, dirname, join, resolve } from 'node:path'
import { COLOUR_KINDS, NO_TOKEN, PALETTE_KINDS, darkVariant, deltaE, hasDarkTheme, nearest, paletteKey, paletteValue, parseColour, roleTokens, seeThrough } from './colour-map.mjs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { pluginInfo } from './doctor.mjs'

// a fact file of a run folder (<report>/facts/x.json), which the repo can commit: no link, device or huge file, and its real
// path stays in the report folder
const read = (p) => { const t = readSafe(p, { max: 256 << 20, inside: dirname(dirname(p)) }); if (t === null) throw new Error(`refused: ${p} is missing, a link, a device or too large`); return JSON.parse(t) }
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const BRAND = /logo|brand|icon|wordmark/i
const PALETTE_NAME = /^--(?:color-)?(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|grey|zinc|neutral|stone|black|white)(?:-\d+)?$/
const DECISIONS = new Set(['replace', 'new-role', 'keep'])
export const KEEP_DE = 0.05, SAME_DE = 0.02

// ---------- the role model (owner decisions 1, 2, 6) ----------
// The catalogue (owner 2026-11-27: "bake in best practices, clear names, don't duplicate"): shadcn v4 names,
// the step a role usually takes (Radix scale meaning) and its text pair (Material on-colour). It names only what the
// repo lacks: an existing role token always wins. roleFor, the policy, the current system and the check read it.
const R = (name, use, utils, steps, pair = null, scope = null) => ({ name, use, utils, steps, pair, scope })
const status = (s, what) => [R(s, `${what}: a solid fill, or ${what} text and lines on the page; not for a soft tint`, ['bg', 'text', 'border', 'ring'], '500–700', `${s}-foreground`),
  R(`${s}-foreground`, `text and icons on a solid ${s} fill; not for ${s} text on the page`, ['text'], 'white, 50'),
  R(`${s}-muted`, `a soft ${s} tint behind content, or a soft ${s} line; the one variant of ${s}`, ['bg', 'border', 'ring'], '50–300')]
const scoped = (scope, names) => names.map(([n, u]) => R(n, `${n.replace(/-/g, ' ')}; only in the ${scope}`, u, 'any', null, scope))
export const ROLES = [
  R('background', 'the page background; not for cards or controls', ['bg'], 'white, 50', 'foreground'),
  R('foreground', 'body text and icons on the page; not for secondary text', ['text'], '700–950, black'),
  R('card', 'a raised surface on the page (cards, panels); not for the page itself', ['bg'], 'white, 50', 'card-foreground'),
  R('card-foreground', 'text on a card', ['text'], '700–950'),
  R('popover', 'a floating surface (menus, dialogs, tooltips)', ['bg'], 'white, 50', 'popover-foreground'),
  R('popover-foreground', 'text on a popover', ['text'], '700–950'),
  R('muted', 'a quiet surface (a subtle section, a disabled fill); not for text', ['bg'], '100–200', 'muted-foreground'),
  R('muted-foreground', 'secondary text (hints, captions, placeholders); not for body text', ['text'], '400–600'),
  R('accent', 'a hover or selected fill (list items, ghost buttons); not for brand fills', ['bg'], '100–300', 'accent-foreground'),
  R('accent-foreground', 'text on an accent fill', ['text'], '700–900'),
  R('secondary', 'a secondary button or badge fill; not for the main action', ['bg'], '100–300', 'secondary-foreground'),
  R('secondary-foreground', 'text on a secondary fill', ['text'], '700–900'),
  R('primary', 'the brand solid fill of the main action; not for status', ['bg', 'border', 'ring'], '600–900', 'primary-foreground'),
  R('primary-foreground', 'text and icons on a primary fill', ['text'], 'white, 50'),
  R('border', 'lines (borders, dividers, outlines); not for form controls', ['border'], '200–300'),
  R('input', 'the border or fill of a form control', ['border', 'bg'], '200–300'),
  R('ring', 'the focus ring', ['ring', 'border'], '400–500, brand'),
  // (O1905) a translucent colour has a role too: a shadow, or a layer over content
  R('shadow', 'the colour of a shadow (box-shadow, text-shadow, drop-shadow); not for a fill or a line', ['shadow'], 'black or white with alpha'),
  R('overlay', 'a translucent layer over content (a dialog backdrop, a scrim); not for an opaque surface', ['bg'], 'black or white with alpha'),
  ...status('destructive', 'an error or a dangerous action'), ...status('success', 'a success'), ...status('warning', 'a warning'), ...status('info', 'information'),
  ...scoped('chart', [1, 2, 3, 4, 5].map((i) => [`chart-${i}`, ['bg', 'text', 'border']])),
  ...scoped('sidebar', [['sidebar', ['bg']], ['sidebar-foreground', ['text']], ['sidebar-primary', ['bg']], ['sidebar-primary-foreground', ['text']], ['sidebar-accent', ['bg']], ['sidebar-accent-foreground', ['text']], ['sidebar-border', ['border']], ['sidebar-ring', ['ring']]])]
export const ROLE = new Map(ROLES.map((r) => [r.name, r]))
// a variant: <catalogue role>-muted or -strong, at most one per role (a status role's -muted is its one variant)
const VARIANT = /-(muted|strong)$/
const baseOf = (r) => (VARIANT.test(r) && ROLE.has(r.replace(VARIANT, '')) ? r.replace(VARIANT, '') : r)
/** The utilities a role may paint (a variant takes its base's); null for a name outside the catalogue. */
export const utilsOf = (name) => { const r = roleName(name, true); return ROLE.get(r)?.utils ?? ROLE.get(baseOf(r))?.utils ?? null }
// a role fits a utility by the catalogue; a name outside it by its name (…-foreground is text)
const fitsUtil = (name, utility) => { const u = utilsOf(name), r = roleName(name, true)
  // a project token of its own purpose (--color-guide-x) names no utility: only a name that says surface or text rules it out
  const own = !ROLE.has(r) && !ROLE.has(baseOf(r)) && !PALETTE_NAME.test(name), surface = /(^|-)(bg|background|surface|card|popover|fill)(-|$)/.test(r), ink = /(^|-)(foreground|text|fg)(-|$)/.test(r)
  if (utility === 'text') return u ? u.includes('text') : own ? !surface : /(^|-)foreground$|^(destructive|success|warning|info)$/.test(r)
  if (utility === 'border') return u ? u.includes('border') || u.includes('ring') : own ? !surface && !ink : /border|input|ring/.test(r)
  return u ? u.includes('bg') : !/foreground$/.test(r) && !(own && ink) }
// the hue in degrees, or null for a grey; a project token near a colour: one that is no catalogue role, of the
// same hue (within 30° in some theme), used in a file this colour is used in, else in the same folder; the closest in any theme wins
const hueOf = (c) => (Math.hypot(c.lab[1], c.lab[2]) >= 0.04 ? (Math.atan2(c.lab[2], c.lab[1]) * 180) / Math.PI : null)
const dirOf = (f) => f.slice(0, f.lastIndexOf('/'))
function context(colour, places, tokens) {
  const files = new Set(places.map((p) => p.slice(0, p.lastIndexOf(':')))), dirs = new Set([...files].map(dirOf)), h = hueOf(colour)
  const near = (t) => Object.values(t.themes ?? { light: t.light }).map(parseColour).filter(Boolean).some((c) => { const th = hueOf(c); return th != null && Math.abs(((th - h + 540) % 360) - 180) <= 30 })
  const own = tokens.filter((t) => !ROLE.has(roleName(t.name)) && !ROLE.has(baseOf(roleName(t.name))) && near(t))
  const dE = (t) => Math.min(...Object.values(t.themes ?? { light: t.light }).map(parseColour).filter(Boolean).map((c) => deltaE(colour, c)))
  for (const [where, hit] of [['in the same file', (t) => t.files?.some((f) => files.has(f))], ['in the same folder', (t) => t.files?.some((f) => dirs.has(dirOf(f)))]]) {
    const m = own.filter(hit).sort((a, b) => dE(a) - dE(b) || a.name.localeCompare(b.name))[0]
    if (m) return { token: m, where }
  }
  return null
}
// (O1913) a raw colour of a status hue reads as that status, as a palette class does by its name (red-600 → destructive).
// OKLCH hue bands: red 12–45 (pink and magenta below 12 stay out), amber/yellow 45–110, green 125–175. Blue stays out: as a raw colour it is as often the
// brand as info. A vivid colour only (chroma ≥ 0.08); a tint (alpha under 1, or very light) is <status>-muted.
// limit: the bands are read from Tailwind's red/amber/green families, not measured on apps
export function statusOfHue(c, util = null) {
  // a very light colour (red-100, green-100) carries its hue at a low chroma: 0.025 is enough there
  const ch = c ? Math.hypot(c.lab[1], c.lab[2]) : 0
  if (!c || ch < (c.lab[0] > 0.85 ? 0.025 : 0.08)) return null
  const h = ((Math.atan2(c.lab[2], c.lab[1]) * 180) / Math.PI + 360) % 360
  const st = h >= 12 && h < 45 ? 'destructive' : h >= 45 && h < 110 ? 'warning' : h >= 125 && h < 175 ? 'success' : null
  if (!st) return null
  // a light status colour as text (a badge on a dark fill) is the status itself: -muted is a soft fill or line
  const tint = (seeThrough(c) || c.lab[0] > 0.85) && util !== 'text'
  return [tint ? `${st}-muted` : st, `${tint ? 'a tint of a' : 'a'} ${st === 'destructive' ? 'red' : st === 'warning' ? 'amber or yellow' : 'green'} hue reads as ${st}${tint ? ' (a soft fill: the -muted variant)' : ''}; if it is not a status here, name its own role`]
}
const STATUS = { red: 'destructive', rose: 'destructive', green: 'success', emerald: 'success', amber: 'warning', yellow: 'warning', orange: 'warning', blue: 'info', sky: 'info' }
const UTIL = /(?:^|:)!?(bg|text|border(?:-[xytrbl])?|divide|outline|ring|fill|stroke|placeholder|decoration|accent|caret|from|via|to)-([a-z]+)(?:-(\d+))?(?:\/\d+)?$/
/** (utility, family, step) of a palette class: bg-gray-100 → { utility: 'bg', family: 'gray', step: 100 } */
export function classParts(cls) {
  const m = UTIL.exec(String(cls ?? '').trim()); if (!m) return null
  return { prefix: m[1].replace(/^border-[xytrbl]$/, 'border'), utility: m[1].startsWith('border') || m[1] === 'divide' || m[1] === 'outline' ? 'border' : m[1] === 'fill' || m[1] === 'stroke' || m[1] === 'placeholder' || m[1] === 'decoration' || m[1] === 'caret' ? 'text' : m[1] === 'from' || m[1] === 'via' || m[1] === 'to' ? 'bg' : m[1], family: m[2], step: m[3] ? +m[3] : null }
}
/** The vocabulary role a class plays, with the rule that picked it (utility picks the family, the step picks the role). */
export function roleFor({ utility, family, step }) {
  const st = STATUS[family]
  // a white or black line is a border or ring colour, not the page background or a fill
  if ((family === 'white' || family === 'black') && (utility === 'border' || utility === 'ring')) return [utility, `${utility}-${family} is a line colour`]
  if (family === 'white') return utility === 'text' ? ['primary-foreground', 'text-white is text on a solid fill'] : ['background', 'bg-white is the page background']
  if (family === 'black') return utility === 'text' ? ['foreground', 'text-black is body text'] : ['primary', 'bg-black is a solid fill']
  // blue as a solid fill is usually the brand (primary), not info. A status hue keeps its step: a light tint behind
  // content is <status>-muted, a solid fill or a text or border colour is <status>
  // blue on a ring or a border is a focus or brand line, not info
  if (st && !(family === 'blue' && ((utility === 'bg' && step >= 500) || utility === 'ring' || utility === 'border'))) {
    if (utility === 'bg' && step != null && step <= 200) return [`${st}-muted`, `${family}-${step} behind content is a light ${st} tint`]
    if (utility === 'bg' && step != null && step <= 400) return [`${st}-muted`, `${family}-${step} is a soft ${st} fill`]
    if ((utility === 'border' || utility === 'ring') && step != null && step <= 300) return [`${st}-muted`, `${family}-${step} is a soft ${st} line`]
    return [st, `${family}${step ? `-${step}` : ''} as ${utility === 'bg' ? 'a solid fill' : utility} reads as ${st}`]
  }
  if (utility === 'border') return ['border', 'border, divide and outline use border']
  if (utility === 'ring') return ['ring', 'ring uses ring']
  if (utility === 'text') return step >= 700 || step == null ? ['foreground', `text at step ${step ?? '—'} (700+) is body text`] : ['muted-foreground', `text at step ${step} (under 700) is secondary text`]
  if (step == null) return ['accent', `${utility}-${family} has no step`]
  if (step <= 50) return ['background', 'bg at step 50 is the page background']
  if (step <= 200) return ['muted', `bg at step ${step} (100–200) is a quiet surface`]
  if (step <= 500) return ['accent', `bg at step ${step} (300–500) is an accent or input fill`]
  return ['primary', `bg at step ${step} (600+) is a solid fill`]
}
// ---------- where a colour is used: the component kind from the file names of its places ----------
const KINDS = [['badge', /badge|chip|tag|pill|label/i], ['alert', /alert|toast|banner|notice|callout|snackbar/i], ['button', /button|btn|cta/i], ['card', /card|tile|panel/i],
  ['chart', /chart|graph|plot|series/i], ['sidebar', /sidebar|sidenav|nav(?:bar|igation)?\b/i], ['input', /input|field|form|select|checkbox|radio|switch|textarea/i], ['table', /table|grid|row|cell/i], ['dialog', /dialog|modal|popover|sheet|drawer|menu|dropdown/i]]
/** The component kinds a row's places are in, most first: [['badge', 3], ['card', 1]] */
export function usageOf(places) {
  const c = new Map()
  for (const pl of places) { const f = pl.slice(0, pl.lastIndexOf(':')).split('/').slice(-2).join('/'); const k = KINDS.find(([, re]) => re.test(f))?.[0] ?? 'other'; c.set(k, (c.get(k) ?? 0) + 1) }
  return [...c].sort((a, b) => b[1] - a[1])
}
// where a colour is used, by file name: pages (routes, app/, views, screens, *Page) and components, most places first
const PAGE = /(^|\/)(pages|routes|app|views|screens)\/|Page\.\w+$/i
export function whereUsed(places) {
  const c = { pages: new Map(), components: new Map() }
  for (const pl of places) {
    const f = pl.slice(0, pl.lastIndexOf(':')), base = f.split('/').pop().replace(/\.\w+$/, '')
    const name = /^(index|page|\+page|layout)$/i.test(base) ? (f.split('/').slice(-2, -1)[0] ?? base) : base, m = PAGE.test(f) ? c.pages : c.components
    m.set(name, (m.get(name) ?? 0) + 1)
  }
  const fmt = (m) => [...m].sort((x, y) => y[1] - x[1]).map(([n, k]) => (k > 1 ? `${n} ×${k}` : n))
  return { components: fmt(c.components), pages: fmt(c.pages) }
}
// a token scoped to one kind of component (chart-3, sidebar-border) fits only a colour used in that kind
const SCOPED = [['chart', /(^|-)chart(-|$)/], ['sidebar', /(^|-)sidebar(-|$)/]]
const fitsScope = (name, kinds) => SCOPED.every(([k, re]) => !re.test(name) || kinds.has(k))

// the repo's own role tokens by catalogue name (aliases): --muted, --color-muted, --muted-color, --bg-muted → muted
// (O1924) error and danger are names for destructive: --agentprism-error, --color-danger-muted
export const synonym = (r) => r.replace(/^(error|danger)(?=-|$)/, 'destructive')
export const isRole = (r) => ROLE.has(r) || ROLE.has(baseOf(r))
const UTIL_WORD = /^(bg|text|fg|border|ring|outline|fill|stroke|shadow|color|colou?rs?|surface|icon|divide|decoration|caret|placeholder|accent)$/
/** prefixes: the repo's namespace words (Set; true = any one word), as rolePrefixes finds them: --agentprism-muted → muted. */
export function roleName(t, prefixes = null) { return roleNameOf(t, prefixes) }
function roleNameOf(t, prefixes) {
  const r = String(t).replace(/^--(colou?r-)?/, '').replace(/-colou?r$/, ''), b = r.replace(/^bg-/, '')
  if (isRole(b)) return b
  if (isRole(synonym(b))) return synonym(b)
  const m = prefixes && /^([a-z0-9]+)-(.+)$/.exec(r)
  if (m && (prefixes === true || prefixes.has(m[1])) && isRole(underPrefix(m[2]))) return underPrefix(m[2])
  return r
}
// (O1934) the role after a namespace word: --agentprism-error → destructive. After `<word>-color-` a short name is a role
// too (Starlight --sl-color-bg → background, --sl-color-text → foreground); only there, since a bare --normal-bg or
// --normal-text (sonner's toast) is a component's own pair, not a colour system
const SHORT = new Map([['bg', 'background'], ['text', 'foreground'], ['fg', 'foreground']])
const underPrefix = (rest) => { const c = /^colou?r-(.+)$/.exec(rest); return synonym(c ? SHORT.get(c[1]) ?? c[1] : rest) }
/** (O1924) the namespace words of a colour system: a first word that 3 or more tokens share, each a catalogue role after it
 * (--agentprism-background, -foreground, -primary). A component word (--header-background) on one or two tokens is no namespace. */
export function rolePrefixes(names) {
  const c = new Map()
  for (const n of names) {
    const r = String(n).replace(/^--(colou?r-)?/, ''), m = /^([a-z0-9]+)-(.+)$/.exec(r)
    if (m && !isRole(r) && !isRole(m[1]) && !UTIL_WORD.test(m[1]) && !SCOPED.some(([k]) => k === m[1]) && isRole(underPrefix(m[2]))) (c.get(m[1]) ?? c.set(m[1], new Set()).get(m[1])).add(underPrefix(m[2]))
  }
  // a namespace names a system: 3+ roles, one of them the page pair (background or foreground). A role or utility word
  // (--border-primary, --text-muted, --bg-card) is a property of other roles, not a namespace (acme --border-*)
  return new Set([...c].filter(([, rs]) => rs.size >= 3 && (rs.has('background') || rs.has('foreground'))).map(([p]) => p))
}
const sameValue = (a, b) => { const x = parseColour(a), y = parseColour(b); return x && y ? deltaE(x, y) < SAME_DE : a === b }
/** The current colour system: the repo's role tokens by catalogue role, its aliases, missing pairs, extra roles and
 * merge candidates (two tokens of one role with one value). */
export function currentSystem(tokens) {
  const px = rolePrefixes(tokens.map((t) => t.name)), roleName = (n) => roleNameOf(n, px)
  const by = new Map(); for (const t of tokens) { const r = roleName(t.name); (by.get(r) ?? by.set(r, []).get(r)).push(t) }
  const have = new Map([...by].map(([r, ts]) => [r, ts[0]]))
  const known = ROLES.map((r) => r.name).filter((r) => have.has(r)), extra = [...have.keys()].filter((r) => !ROLE.has(r)).sort()
  const pairs = ROLES.filter((r) => r.pair && have.has(r.name) && !have.has(r.pair)).map((r) => r.pair)
  const aliases = tokens.filter((t) => ROLE.has(roleName(t.name)) && t.name !== `--${roleName(t.name)}`).map((t) => [t.name, roleName(t.name)])
  const merge = [...by.values()].filter((ts) => ts.length > 1 && ts.every((t) => sameValue(t.light, ts[0].light))).map((ts) => ts.map((t) => t.name))
  return { state: known.length ? 'present' : 'absent', known, extra, aliases, merge, prefixes: [...px], missing_pairs: pairs, missing: ROLES.map((r) => r.name).filter((r) => !have.has(r)), have }
}

// one source per (utility, palette key) for a class — one grey can be a background and a text — or per raw value.
// The findings are the colours task's (report-page.mjs): the same kinds, without the ones the client's lint
// allows. A finding with several classes is a source per class; one the plan cannot read (a design-lint record, a
// value it has no text for) is a source of its own place, so every finding of the task is in a row.
const TASK_KINDS = new Set([...COLOUR_KINDS, ...PALETTE_KINDS])
// a design-lint record has value: null and keeps its colour in the message (no-raw-color, no-spectral-color)
// or only in the source text (no-style-color): read it from there, so the row groups with the audit's own raw-color and
// palette-class sources and gets a swatch and a nearest token. A raw value is one id however it is spaced.
// (O1907) two levels of brackets inside: oklch(0 0 0 / calc(0.08 * var(--depth))); unrolled loops, linear time
const COLOUR_RE = /(oklch|oklab|lch|lab|rgba?|hsla?|color)\([^()]*(?:\([^()]*(?:\([^()]*\)[^()]*)*\)[^()]*)*\)|#[0-9a-fA-F]{3,8}\b/g
const norm = (v) => String(v).trim().toLowerCase().replace(/\s+/g, ' ').replace(/\s*,\s*/g, ',').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')')
const raw = (v) => ({ id: `raw-color:${norm(v)}`, kind: 'raw-color', source: norm(v), utility: null, example: String(v).trim() })
/** The value of `prop:` in a style object, read to the comma or bracket that ends it; strings, template literals and
 * brackets are skipped, so `1px solid ${EDGE}` stays whole and a gradient may run over several lines. null: no `prop:`. */
export function styleValue(text, prop) {
  if (!/^[\w-]+$/.test(prop ?? '')) return null
  const at = new RegExp(`(?:^|[\\s{,])["']?${prop}["']?\\s*:`).exec(text)
  // the shorthand { borderColor } is a value code builds, named after the property
  if (!at) return new RegExp(`[{,]\\s*${prop}\\s*[},]`).test(text) ? prop : null
  let d = 0, q = null, out = ''
  for (const c of text.slice(at.index + at[0].length)) {
    if (q) { if (c === q && out.at(-1) !== '\\') q = null } else if (c === '"' || c === "'" || c === '`') q = c
    else if ('([{'.includes(c)) d++
    else if (')]}'.includes(c)) { if (!d) break; d-- } else if (c === ',' && !d) break
    out += c
  }
  return out.replace(/\s+/g, ' ').trim()
}
export function lintSources(r, text) {
  const msg = String(r.message ?? '')
  if (r.kind === 'no-spectral-color') { const c = msg.split(/\s+—\s+/)[0].trim(); const k = paletteKey(c), cp = classParts(c); if (k) return [{ id: `palette-class:${cp?.prefix ?? 'class'}:${k}`, kind: 'palette-class', source: k, utility: cp?.utility ?? 'class', example: c }] }
  if (r.kind === 'no-raw-color') { const m = /raw colou?r (.+?) in an? /.exec(msg); if (m && parseColour(m[1])) return [raw(m[1])] }
  const prop = msg.split(/\s/)[0], value = r.kind === 'no-style-color' ? styleValue(text, prop)?.slice(0, 2048) ?? null : null
  if (value == null) return []
  // a colour literal anywhere in the value; black or white only inside a string ("0 0 2px white"), never in a name
  // exclusive alternatives, so a long unclosed string cannot backtrack; the value is capped at 2 KB
  const lits = [...value.matchAll(/(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g)].map((m) => m[2]).join(' ')
  const vals = [...new Set([...(value.match(COLOUR_RE) ?? []), ...(lits.match(/\b(black|white)\b/gi) ?? [])].filter((v) => parseColour(v)).map(norm))]
  if (vals.length) return vals.slice(0, 6).map(raw)
  // no literal: the value is a token already (var(--x)), a keyword, or code builds it (theme.border.hex, toHex(c)).
  // One row per expression, not per place, so a person decides once for each.
  // one string or template literal loses its quotes: `1px solid ${EDGE}` reads 1px solid ${EDGE}
  const one = /^(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1$/.exec(value), expr = (one ? one[2] : value).slice(0, 80), built = !one || one[2].includes('${')
  if (!expr) return []
  const tok = /^var\((--[\w-]+)(?:,[^()]*)?\)$/.exec(expr)?.[1]
  return [tok ? { id: `style-token:${tok}`, kind: 'no-style-color', source: `var(${tok}) in style=`, utility: null, example: `${prop}: var(${tok}) — already a token, in a style prop` }
    : { id: `style-expr:${expr}`, kind: 'no-style-color', source: `${expr} (${built ? 'built at run time' : 'no colour in it'})`, utility: null, example: `${prop}: ${value.slice(0, 120)}` }]
}
// a finding an approved plan kept (allowed_by keep, source colour-plan) still gives its row, marked kept, so
// the next plan carries the keep and the next run keeps it again; any other allowed_by (lint, the keep file) gives none
export const planKept = (r) => r?.allowed_by?.kind === 'keep' && r.allowed_by.source === 'colour-plan'
function sources(r, text) {
  if ((r.allowed_by && !planKept(r)) || !TASK_KINDS.has(r.kind)) return []
  if (r.tool === 'design-lint' && r.value == null) { const out = lintSources(r, text); if (out.length) return out }
  if (r.kind === 'palette-class') {
    const out = new Map()
    // one row per utility as written (fill-green-500 is not text-green-500); the role reads the utility group
    // the values record holds the bare class (border-neutral-700); the line says whether it was
    // written as dark:border-neutral-700, which the dark_classes list needs
    const line = text.split('\n')[0]
    const asWritten = (c) => line.match(new RegExp(`(?:^|[\\s"'\`{(])((?:[\\w-]+:)*dark:(?:[\\w-]+:)*)${c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?=[\\s"'\`})]|$)`))?.[1]
    for (const c of String(r.value ?? '').split(/\s+/)) { const k = paletteKey(c), cp = classParts(c), pre = asWritten(c); if (k) out.set(`palette-class:${cp?.prefix ?? 'class'}:${k}`, { source: k, utility: cp?.utility ?? 'class', example: pre ? `${pre}${c}` : c }) }
    if (out.size) return [...out].map(([id, s]) => ({ id, ...s }))
  } else if (r.kind === 'raw-color' && r.value) return [raw(r.value)]
  return [{ id: `${r.kind}:${r.file}:${r.line}`, source: String(r.value ?? r.message ?? r.kind), utility: null, example: String(r.message ?? r.kind) }]
}
/** Each finding of a run with its sources. A design-lint record reads its place and the next lines of the project (text
 * only, a regular file inside root), since its colour is there and not in the record. */
// root null: no project text (the report renders from the run folder alone: colourSummary).
// A `..` path step reads nothing; a [...slug] folder is a name, not a step up
// (O1950, O1963) Vendored files (a .min build, a vendor folder, a library under public/ or static/) are left out of the
// values fact by the health report (file_scope.py vendored), so the colours task and this plan read the same records.
/** The values records the plan reads, and the values fact's limit line that names the vendored files left out. */
function ownRecords(report) {
  const V = read(join(report, 'facts/values.json'))
  return { own: V.records ?? [], vendoredLimit: (V.limits ?? []).find((l) => /^\d+ vendored files? left out\b/.test(String(l))) ?? null }
}
function readSources(report, root, records = ownRecords(report).own) {
  const files = new Map()
  const lines = (f) => { if (!root || !f || String(f).split(/[\\/]/).includes('..')) return []; if (!files.has(f)) { let t = null; try { t = readSafe(join(root, f), { max: 4 * 1024 * 1024, inside: root }) } catch { /* unreadable: no text */ } files.set(f, t ? t.split('\n') : []) } return files.get(f) }
  const textAt = (f, n) => (n ? lines(f).slice(n - 1, n + 11).join('\n') : '')
  // how a raw colour is used, from the text before it (up to 8 lines back and its own line up to the colour, cut to the
  // last BEFORE_MAX characters: a minified file is one long line) and the rest of its line; once per file, line and value
  const memo = new Map()
  const useAt = (r) => { const n = r.line, k = `${r.file}\u0000${n}\u0000${r.value}`; if (memo.has(k)) return memo.get(k)
    const ls = lines(r.file); let out = null
    if (Number.isInteger(n) && n >= 1 && ls.length) {
      const l = ls[n - 1] ?? '', i = r.value ? l.indexOf(String(r.value)) : -1, end = i >= 0 ? i : l.length
      let t = l.slice(Math.max(0, end - BEFORE_MAX), end)
      for (let j = n - 2; j >= Math.max(0, n - 9) && t.length < BEFORE_MAX; j--) t = `${ls[j].slice(-BEFORE_MAX)}\n${t}`
      out = { shadow: shadowOf(t), ...paintOf(t, i >= 0 ? l.slice(end + String(r.value).length, end + String(r.value).length + 200) : '') }
    } else if (r.message) out = { shadow: null, ...paintOf(String(r.message).replace(/\s*\}?\s*$/, '').slice(0, BEFORE_MAX).replace(new RegExp(`${String(r.value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*$`), ''), '') }
    memo.set(k, out); return out }
  return records.map((r) => [r, sources(r, r.tool === 'design-lint' || r.kind === 'palette-class' ? textAt(r.file, r.line) : ''), RAW_KINDS.has(r.kind) ? useAt(r) : null])
}
const RAW_KINDS = new Set(['raw-color', 'no-raw-color']), BEFORE_MAX = 4096
const NAME = /[A-Za-z-]/
/** The shadow a colour is part of, from the text before it: 'box-shadow', 'text-shadow', 'drop-shadow' or 'a shadow class'
 * (Tailwind shadow-[…]); null when it is in no shadow. The text runs back to the last ; { or }, since a box-shadow value
 * may run over several lines; the name before the last `:` in it is the property (boxShadow in a style object is
 * box-shadow). Linear scans over the last BEFORE_MAX characters only: the text comes from the project. */
export function shadowOf(before) {
  const t = String(before ?? '').slice(-BEFORE_MAX), seg = t.slice(Math.max(t.lastIndexOf(';'), t.lastIndexOf('{'), t.lastIndexOf('}')) + 1)
  const ds = seg.lastIndexOf('drop-shadow(')
  if (ds >= 0 && !/[()]/.test(seg.slice(ds + 12))) return 'drop-shadow'
  const sc = seg.lastIndexOf('shadow-['), pre = sc > 0 ? seg.slice(0, sc).replace(/drop-$/, '').slice(-1) : ''
  if (sc >= 0 && (pre === '' || /[\s"'`:]/.test(pre)) && !/[\]\s"'`]/.test(seg.slice(sc + 8))) return 'a shadow class'
  // the name before the last colon, read backward by hand
  const c = seg.lastIndexOf(':'); let e = c
  while (e > 0 && /\s/.test(seg[e - 1])) e--
  let s = e; while (s > 0 && NAME.test(seg[s - 1])) s--
  const p = c >= 0 && s < e ? seg.slice(s, e).replace(/[A-Z]/g, (x) => `-${x.toLowerCase()}`) : null
  return /^(box|text)-shadow$/.test(p ?? '') ? p : null
}
// (O1914) how a raw colour is used, read from the text before it and the rest of its line (project text: linear scans of
// capped strings only). prop: the CSS property (camelCase or a JSX attribute reads as kebab-case; bg-[ and text-[ read as
// their utility); utility: text, bg, border or ring from it; fallback: the --token of a var(--x, colour) it is the
// fallback of; notPaint: why it paints no UI (a canvas or WebGL colour, or a value compared in code); hint: the status a
// selector, key or variable name says (.error, successColor), or null
const UTIL_OF = [[/^(color|fill|stroke|caret-color|text-decoration-color|-webkit-text-fill-color|text|decoration|caret|placeholder)$/, 'text'],
  [/^(background|background-color|bg|stop-color|from|via|to)$/, 'bg'], [/^(border|border-[a-z-]+|outline|outline-color|column-rule|column-rule-color|divide)$/, 'border'], [/^ring$/, 'ring']]
const HINT = [['destructive', /error|danger|destructive|invalid|critical|negative/i], ['success', /success|(^|[^a-z])good|valid(?!ate)|positive/i], ['warning', /warn|caution|pending/i]]
export function paintOf(before, after = '') {
  const t = String(before ?? '').slice(-BEFORE_MAX), a = String(after ?? '').slice(0, 200)
  const tail = t.replace(/["'`\s]+$/, '')
  if (/(\bctx|context|canvas)\w*\.(fill|stroke|shadow)\w*\s*=\s*$/i.test(tail) || /\.(fillStyle|strokeStyle|shadowColor)\s*=\s*$/.test(tail)) return { prop: null, utility: null, fallback: null, notPaint: 'a canvas colour', hint: null }
  if (/\b(THREE\.)?Color\(\s*$/.test(tail)) return { prop: null, utility: null, fallback: null, notPaint: 'a WebGL colour (Color())', hint: null }
  // a <meta name="theme-color"> or <link rel="mask-icon" color=…> colours browser chrome, not the page
  if (/<(meta|link)\b[^<>]*$/i.test(t)) return { prop: null, utility: null, fallback: null, notPaint: 'a browser colour (a meta or link tag)', hint: null }
  if (/[!=]==?\s*$/.test(tail) || /^["'`]?\s*[!=]==?[^=]/.test(a)) return { prop: null, utility: null, fallback: null, notPaint: 'a value compared in code', hint: null }
  const fallback = /var\(\s*(--[\w-]+)\s*,\s*$/.exec(tail)?.[1] ?? null
  const seg = t.slice(Math.max(t.lastIndexOf(';'), t.lastIndexOf('{'), t.lastIndexOf('}')) + 1)
  const tw = /(?:^|[\s"'`:])(bg|text|border(?:-[xytrbl])?|divide|outline|ring|fill|stroke|decoration|caret|placeholder|from|via|to)-\[$/.exec(seg)
  let prop = tw ? tw[1].replace(/^border-[xytrbl]$/, 'border') : null
  if (!prop) {
    // the name before the last ':' or a single '=' (a JSX attribute), read backward by hand
    let c = -1; for (let j = seg.length - 1; j >= 0; j--) { const ch = seg[j]; if (ch === ':' || (ch === '=' && seg[j - 1] !== '=' && seg[j - 1] !== '!' && seg[j + 1] !== '=')) { c = j; break } }
    let e = c; while (e > 0 && /[\s"']/.test(seg[e - 1])) e--
    let s = e; while (s > 0 && /[\w-]/.test(seg[s - 1])) s--
    prop = c >= 0 && s < e ? seg.slice(s, e).replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase() : null
  }
  // a mask uses only the alpha of its colours: it paints nothing
  if (/^(-webkit-)?mask(-image|-border)?$/.test(prop ?? '')) return { prop, utility: null, fallback: null, notPaint: 'a mask (only its alpha counts)', hint: null }
  const utility = prop ? UTIL_OF.find(([re]) => re.test(prop))?.[1] ?? null : null
  // the CSS selector before the last '{', or the key or variable name before the colour
  const ob = t.lastIndexOf('{'), sel = ob >= 0 ? t.slice(Math.max(t.lastIndexOf('}', ob), t.lastIndexOf(';', ob)) + 1, ob).slice(-200) : ''
  const named = /([A-Za-z_][\w-]*)["']?\s*[:=]\s*["'`]?\s*$/.exec(seg.slice(-200))?.[1] ?? ''
  const hint = HINT.find(([, re]) => re.test(`${sel} ${named}`))?.[0] ?? null
  // (O1926) the theme a value is for: an enclosing block whose selector says dark or light (@media (prefers-color-scheme:
  // dark), .dark, [data-theme=dark]), or a branch of `theme === "light" ? a : b`; page: the block is :root, html or body
  const { theme, page } = blockTheme(t)
  const tern = /\b(?:theme|mode|colou?r-?scheme)\w*\s*[!=]==?\s*["'](light|dark)["']\s*\?\s*(["'`]?)([^?:]*:\s*["'`]?)?$/i.exec(tail)
  const th = tern ? (tern[3] !== undefined) === /[!]/.test(tail.slice(tern.index, tern.index + 40)) ? tern[1].toLowerCase() : (tern[1].toLowerCase() === 'light' ? 'dark' : 'light')
    : /\bis-?dark\w*\s*\?\s*["'`]?$/i.test(tail) ? 'dark' : theme
  // (O1926) a value in a theme ternary paints the property before the condition: backgroundColor: theme === "light" ? a : b
  if (tern && !prop) { const outer = paintOf(t.slice(0, t.length - (tail.length - tern.index)).replace(/[\s(]+$/, '')); if (outer.prop) return { ...outer, theme: th } }
  // (O1925) a fill or stroke on an inline SVG shape (<path fill="#EA4335">) is drawing, not a UI role
  const svg = /^(fill|stroke|stop-color)$/.test(prop ?? '') && /<(path|circle|rect|ellipse|polygon|polyline|line|stop|g|use|text)\b[^<>]*$/i.test(t)
  return { prop, utility, fallback, notPaint: null, hint, ...(svg ? { svg } : {}), ...(th ? { theme: th } : {}), ...(page ? { page } : {}) }
}
/** The theme of the CSS blocks still open at the end of t ('dark', 'light' or null; the innermost that says one wins) and
 * whether one of them is the page (:root, html, body). A linear scan back over capped project text. */
export function blockTheme(t) {
  let depth = 0, theme = null, page = false
  for (let i = t.length - 1; i >= 0; i--) {
    const ch = t[i]
    if (ch === '}') depth++
    else if (ch === '{') {
      if (depth > 0) { depth--; continue }
      const start = Math.max(t.lastIndexOf('}', i - 1), t.lastIndexOf(';', i - 1), t.lastIndexOf('{', i - 1)) + 1, sel = t.slice(start, i).slice(-200)
      const m = /prefers-color-scheme\s*:\s*(dark|light)|(?:^|[\s.:#,(\[])(?:is-|theme-)?(dark|light)(?:-theme|-mode)?(?![\w])|theme\s*[~|^]?=\s*["']?(dark|light)/i.exec(sel)
      if (!theme && m) theme = (m[1] ?? m[2] ?? m[3]).toLowerCase()
      if (/(^|[\s,>])(:root|html|body)(?![\w-])/.test(sel)) page = true
      // a selector that is only a theme root (.is-light-theme, .dark, [data-theme="dark"]) paints the page too (slowreader)
      if (/^\s*(?:\.[\w-]*(?:dark|light)[\w-]*|\[data-(?:theme|mode|color-scheme)\s*[~|^]?=\s*["']?(?:dark|light)["']?\])\s*$/i.test(sel)) page = true
    }
  }
  return { theme, page }
}
// black or white with alpha: no hue, at one end of the lightness range
const bwAlpha = (c) => seeThrough(c) && Math.hypot(c.lab[1], c.lab[2]) < 0.02 && (c.lab[0] < 0.05 || c.lab[0] > 0.95)

// the nearest token, never an orphan (the Tokens PR deletes it) while a used token holds the colour; an orphan
// only when it alone is close
const pick = (colour, cands) => { const n = nearest(colour, cands.filter((t) => t.status !== 'orphan'))
  if (n && !n.none) return n
  const o = nearest(colour, cands.filter((t) => t.status === 'orphan')); return o && !o.none ? o : n }
// (O1914) the role of a raw colour by the property it paints, as roleFor does for a class by its utility.
// limit: the lightness cut points are rules of thumb for a light theme, not measured on apps
function rawRoleFor(c, util) {
  if (!c || !util) return null
  if (util === 'border' || util === 'ring') return [util, `a raw colour in a ${util} property is a line colour`]
  const L = c.lab[0]
  if (util === 'text') return seeThrough(c) ? ['muted-foreground', 'translucent text is secondary text'] : L < 0.5 ? ['foreground', 'dark text is body text'] : L < 0.8 ? ['muted-foreground', 'mid-tone text is secondary text'] : ['primary-foreground', 'light text is text on a solid fill']
  if (seeThrough(c)) return ['accent', 'a translucent fill is a hover or selected fill; if it means a status, use that status role\'s -muted variant']
  return L > 0.95 ? ['background', 'a near-white fill is the page background'] : L > 0.85 ? ['muted', 'a light fill is a quiet surface'] : L < 0.35 ? ['primary', 'a dark fill is a solid fill'] : ['accent', 'a mid-tone fill is an accent or input fill']
}
/** The suggested rows of a run: one per palette key or raw value, with its places and the nearest role token. */
export function suggest(report, root = resolve(report, '../../..')) {
  // every role token the repo declares; only those whose value parses can be a nearest token (a color-mix() that does
  // not resolve is declared, never missing)
  // (O1964) the roles a theme object in code names (theme-read.mjs, --with-parser): added for each role the CSS tokens
  // do not declare, so a CSS token of the same role wins
  let themes = null; try { themes = read(join(report, '../raw/discovery/themes.json')) } catch { /* no --with-parser stage */ }
  const cssRecs = read(join(report, 'facts/tokens.json')).records ?? []
  const cssRoles = new Set(cssRecs.filter((r) => r?.category === 'color').map((r) => roleNameOf(r.name, null)))
  const themeRecs = (themes?.records ?? []).filter((r) => typeof r?.name === 'string' && /^--[a-z-]+$/.test(r.name) && !cssRoles.has(r.name.slice(2)))
  const tokRecs = [...cssRecs, ...themeRecs]
  // (O1937) a catalogue role that another token reads by var() stays a role (--accent-foreground under --heavy-foreground)
  const recPx = rolePrefixes((tokRecs ?? []).filter((r) => r?.category === 'color' && r.palette_named === false).map((r) => r.name))
  const declared = roleTokens(tokRecs, true, (n) => isRole(roleNameOf(n, recPx))), tokens = declared.filter((t) => t.lc)
  // with no dark theme declared, a dark: class has no role to move to (each role has one value): it is listed
  // apart (dark_classes), not as a colour move
  const dark = hasDarkTheme(tokRecs), darkOnly = new Map()
  // (O1925) the utilities a token of its own purpose is used as in the project (bg-agentprism-avatar-x only: a background);
  // such a token does not fit a text or fill colour. A catalogue role has its own utilities; an unread token fits anything.
  const usedAs = new Map(), texts = new Map()
  const textOf = (f) => { if (!texts.has(f)) { let t = null; try { if (!String(f).split(/[\\/]/).includes('..')) t = readSafe(join(root, f), { max: 2 << 20, inside: root }) } catch { /* unreadable */ } texts.set(f, t ?? '') } return texts.get(f) }
  const usedAsFits = (name, util) => {
    if (!util || utilsOf(name)) return true
    if (!usedAs.has(name)) {
      const t = tokens.find((x) => x.name === name), stem = name.replace(/^--(colou?r-)?/, ''), seen = new Set()
      const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const cls = new RegExp(`(?:^|[\\s"'\`:!])(bg|text|border(?:-[xytrbl])?|divide|outline|ring|fill|stroke|decoration|caret|placeholder|from|via|to)-${esc}(?![\\w-])`, 'g')
      const v = new RegExp(`var\\(\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[,)]`, 'g')
      for (const f of (t?.files ?? []).slice(0, 20)) {
        const x = textOf(f)
        for (const m of x.matchAll(cls)) seen.add(UTIL_OF.find(([re]) => re.test(m[1].replace(/^border-[xytrbl]$/, 'border')))?.[1] ?? 'other')
        for (const m of x.matchAll(v)) seen.add(paintOf(x.slice(Math.max(0, m.index - 300), m.index)).utility ?? 'other')
      }
      usedAs.set(name, seen)
    }
    const seen = usedAs.get(name)
    return !seen.size || seen.has(util) || seen.has('other')
  }
  const groups = new Map(), { own, vendoredLimit } = ownRecords(report)
  for (const [r, ss, use] of readSources(report, root, own)) {
    const shadow = use?.shadow ?? null
    for (const { id, kind, source, utility, example } of ss) {
      if (!dark && id.startsWith('palette-class:') && darkVariant(example)) { (darkOnly.get(example) ?? darkOnly.set(example, new Set()).get(example)).add(`${r.file}:${r.line}`); continue }
      const g = groups.get(id) ?? groups.set(id, { id, kind: kind ?? r.kind, source, utility, examples: new Set(), places: [], kept: true, shadows: new Set(), inShadow: 0, utils: new Map(), fallbacks: new Map(), notPaint: new Map(), hints: new Map(), svg: 0, dark: 0, page: 0 }).get(id)
      g.examples.add(example); g.places.push(`${r.file}:${r.line}`)
      // (O1914) how each place uses a raw colour: its utility, the var() it is a fallback of, why it paints no UI, a status name
      const bump = (m, k) => k && m.set(k, (m.get(k) ?? 0) + 1)
      if (use && kind === 'raw-color') { bump(g.utils, use.utility); bump(g.fallbacks, use.fallback); bump(g.notPaint, use.notPaint); bump(g.hints, use.hint); if (use.svg) g.svg++; if (use.theme === 'dark') g.dark++; if (use.page) g.page++ }
      if (shadow) { g.shadows.add(shadow); g.inShadow++ }
      if (planKept(r)) g.reason ??= r.allowed_by.reason ?? null; else g.kept = false
    }
  }
  // role tokens with no dark declaration, from the tokens fact (no_dark_value); null when the fact does not say
  const noDark = read(join(report, 'facts/tokens.json')).counts?.no_dark_value // a forged run may put text here
  // (O1941) a theme object in code (styled-components, Stitches: tokenSource ts-theme) is not read: say so, so "No colour
  // system" is not read as "the app has none". limit: its keys are not read as roles; upgrade: read a plain object
  // literal of colour strings exactly
  let src = null; try { src = read(join(report, 'facts/detection.json')).records?.[0]?.profile?.tokenSource ?? null } catch { /* an older run */ }
  const tsUnread = !themeRecs.length && !themes?.parser && [src].flat().includes('ts-theme') ? 'a theme object in code (tokenSource ts-theme, such as a styled-components theme): this run reads CSS custom properties only; pass --with-parser to read it' : null
  const cur = currentSystem(declared)
  // (O1965) an unread theme is a note only beside role tokens the run did read; with none, the system is not measured
  // (O1989) a theme read that stopped at the step budget (themes.partial) is not a full read: it never says "none is named"
  const cut = themes?.partial && themes.reason ? `a theme object in code: ${themes.reason}` : null
  const notRead = themeRecs.length ? null : cut ?? (themes?.parser ? `a theme object in code was read (${themes.leaves ?? 0} colour values in ${(themes.files ?? []).length} files), but none is named for a role such as background, foreground or primary` : cur.state === 'present' ? tsUnread : null)
  // (O1951) tokens not measured (the inventory stage failed or timed out) is no "No colour system": state 'not measured'.
  // (O1964) so is a --with-parser run whose parser could not run (themes.reason): the theme was not read
  // (O1965) and so is a TS theme object read with no parser, when no CSS role token is there either
  const nm = themeRecs.length ? null : tokensNotMeasured(report) ?? (themes?.reason && !themes.parser ? `a theme object in code: ${themes.reason}` : null) ?? (cur.state !== 'present' ? cut ?? tsUnread : null)
  const system = { ...cur, ...(nm ? { state: 'not measured', not_measured: nm } : {}), no_dark: Number.isFinite(noDark) ? noDark : null, not_read: notRead, from_theme: themeRecs.map((r) => ({ role: r.name.slice(2), path: r.theme_path, at: r.evidence?.[0] ? `${r.evidence[0].file}:${r.evidence[0].line}` : null })) }
  // (O1950) the vendored files the values fact left out, said in the plan's limits
  const limits = vendoredLimit ? [String(vendoredLimit)] : []
  // a new role takes the repo's own prefix: --color-success beside --color-destructive
  const prefix = tokens.filter((t) => t.name.startsWith('--color-')).length * 2 > tokens.length ? '--color-' : '--'
  const rows = [...groups.values()].map((g) => {
    const colour = parseColour(g.kind === 'palette-class' ? paletteValue(g.source) : g.source)
    const usage = usageOf(g.places), kinds = new Set(usage.map(([k]) => k))
    // (O1914) a raw colour's utility is the one most of its places use (a tie keeps none); it is no UI paint when every
    // place is a canvas, WebGL or compared value; a fallback when every place is var(--x, colour) of one --x
    const placesN = g.places.length, sum = (m) => [...m.values()].reduce((a, b) => a + b, 0)
    const [u1, u2] = [...g.utils].sort((a, b) => b[1] - a[1]), util = g.utility ?? (u1 && (!u2 || u1[1] > u2[1]) ? u1[0] : null)
    const notPaint = g.notPaint.size && sum(g.notPaint) === placesN ? [...g.notPaint.keys()].sort().join(' or ') : null
    const fb = g.fallbacks.size === 1 && sum(g.fallbacks) === placesN ? [...g.fallbacks.keys()][0] : null
    // a status name counts when most places carry it and the colour has a hue: a grey line under .danger-zone is a line
    const hint = g.hints.size === 1 && sum(g.hints) * 2 > placesN && colour && hueOf(colour) != null ? [...g.hints.keys()][0] : null
    // a translucent token (a backdrop, an overlay) is no match for an opaque colour, and the other way round; a scoped
    // token (chart-*, sidebar-*) is no match for a colour used elsewhere
    const dkOnly = g.dark > 0 && g.dark === g.places.length, pool = dkOnly ? tokens.filter((t) => t.dc).map((t) => ({ ...t, lc: t.dc })) : tokens
    const near = (f) => pick(colour, pool.filter((t) => (!colour || seeThrough(t.lc) === seeThrough(colour)) && fitsScope(t.name, kinds) && f(t)))
    const n = near(() => true)
    // brand art: every place is a logo or icon file, or every place is a hued fill on an inline SVG shape (a logo drawn in
    // a button: GoogleAuthButton.tsx). A grey SVG fill stays a role (it is usually currentColor's job).
    const svgArt = g.svg > 0 && g.svg === g.places.length && colour && Math.hypot(colour.lab[1], colour.lab[2]) >= 0.05
    const brand = g.places.every((p) => BRAND.test(p)) || svgArt
    // the role: the vocabulary rule, then the repo's own token for that role (existing wins), else the exact value match
    const parts = g.kind === 'palette-class' ? classParts([...g.examples][0]) : null
    // (O1905) a colour whose every place is in a shadow is a shadow colour. Black or white with alpha: a light black
    // (alpha under 0.4, not in a dialog) is a shadow; a dense black (a tooltip or a backdrop) or a white is a layer over
    // content. Another translucent colour is a tint of its hue. limit: 0.4 is a rule of thumb, not measured
    const shadowRule = colour && g.inShadow && g.inShadow === g.places.length ? ['shadow', `every place is in a ${[...g.shadows].sort().join(' or ')}: a shadow colour`]
      : bwAlpha(colour) && !['text', 'border', 'ring'].includes(util) ? (colour.lab[0] < 0.5 && (colour.alpha == null || colour.alpha < 0.4) && !kinds.has('dialog') ? ['shadow', 'black with a light alpha (under 0.4) is a shadow colour'] : ['overlay', `${colour.lab[0] < 0.5 ? (kinds.has('dialog') ? 'black with alpha in a dialog' : 'dense black (alpha 0.4 or more)') : 'white with alpha'} is a translucent layer over content (a backdrop, a tooltip)`]) : null
    const hintRole = hint && colour ? [(seeThrough(colour) || colour.lab[0] > 0.85) && util !== 'text' ? `${hint}-muted` : hint, `its selector or name says ${hint}`] : null
    // (O1926) a value for the dark theme only is judged as its light twin (lightness mirrored) and matched against the
    // tokens' dark values; a background on :root, html or body is the page background
    const darkOnly = g.dark > 0 && g.dark === placesN, pageBg = util === 'bg' && g.page > 0 && g.page === placesN
    const rc = darkOnly && colour ? { ...colour, lab: [1 - colour.lab[0], colour.lab[1], colour.lab[2]] } : colour
    const pageRule = pageBg && rc && rc.lab[0] > 0.8 && Math.hypot(rc.lab[1], rc.lab[2]) < 0.08 ? ['background', `a light fill on ${darkOnly ? 'the dark theme\'s ' : ''}:root, html or body is the page background`] : null
    const [vocab, rule0] = notPaint ? [null, `not UI paint: ${notPaint}`] : parts ? roleFor(parts) : shadowRule ?? pageRule ?? statusOfHue(rc, util) ?? hintRole ?? rawRoleFor(rc, util) ?? (seeThrough(rc) ? ['accent', 'a translucent tint of a hue is a hover or selected fill; if it means a status, use that status role\'s -muted variant'] : rc ? (Math.hypot(rc.lab[1], rc.lab[2]) < 0.03 && rc.lab[0] >= 0.6 && rc.lab[0] <= 0.92 ? ['border', 'a light grey is a line colour (border, divider)'] : rc.lab[0] > 0.9 ? ['background', 'a light raw colour'] : rc.lab[0] < 0.35 ? ['foreground', 'a dark raw colour'] : ['accent', 'a mid-tone raw colour']) : [null, 'not parsed'])
    const rule = darkOnly && rule0 ? `${rule0} (a dark-theme value, judged as its light twin)` : rule0
    // a role must also keep the colour. Order: your token for the role when its value is close; else your
    // token with a close value whose name fits the utility; else your role token flagged "changes the colour"; else a
    // new role. Hues with no role meaning (teal, purple, a mid grey) are flagged so a person names them.
    const own = vocab && system.have.get(vocab)
    const fits = (name) => fitsUtil(name, util) && usedAsFits(name, util)
    const dist = (t) => { const v = darkOnly ? t?.dc : t?.lc; return colour && v ? +deltaE(colour, v).toFixed(3) : null }
    // (O1915) a token of its own purpose (--beat-empty-color: not a catalogue role, not a palette step) that is local to a
    // component (declared only in files that also use it) matches by value only in a file of this colour (a folder such as
    // components/ holds every component).
    // Elsewhere an equal value is a coincidence, not its role. A global one (--zen-primary-fg in global.css) still matches
    const files = new Set(g.places.map((p) => p.slice(0, p.lastIndexOf(':'))))
    const ownPurpose = (name) => !ROLE.has(roleName(name)) && !ROLE.has(baseOf(roleName(name))) && !PALETTE_NAME.test(name)
    const usedHere = (name) => { const t = tokens.find((x) => x.name === name), d = t?.declared_in ?? [], u = new Set(t?.files ?? [])
      const local = d.length > 0 && d.every((f) => u.has(f))
      // most places in its own file: one place there (HeartbeatBar.vue) does not carry four elsewhere
      return !local || g.places.filter((p) => u.has(p.slice(0, p.lastIndexOf(':')))).length * 2 > g.places.length }
    // (O1907) an alpha the page computes is unknown: no token can be "the same value", so the row takes a role by its rule
    const close = n && colour?.alpha !== null && !n.none && n.dE < 0.05 && fits(n.token) && (!ownPurpose(n.token) || usedHere(n.token)) && (!pageRule || /^(?:(?:page|body|app|main|current|base)-)?(?:background|bg)$|^(?:page|body)$/.test(roleName(n.token, true))) ? n : null
    const ownD = dist(own)
    // a project token of its own purpose (not a catalogue role: --color-guide-x) used in the same file or folder
    // as this colour, of its hue, says more than a status role picked by hue: a guide line is not a success message
    const ctx = !pageRule && colour && hueOf(colour) != null ? context(colour, g.places, tokens.filter((t) => fitsScope(t.name, kinds))) : null
    let role
    if (notPaint) role = null
    else if (fb) { const t = tokRecs.find((x) => x.name === fb)
      role = t ? { role: fb, from: 'the token this colour is the fallback of', rule: `var(${fb}, …) already names your token: drop the fallback`, dE: null }
        : { role: fb, from: 'the var() this colour is the fallback of', rule: `${fb} is not declared in the project (it may come from a package): declare it with this value, or drop the fallback if the package always sets it`, dE: null } }
    else if (own && ownD != null && ownD < 0.05) role = { role: own.name, from: 'your token for this role', rule, dE: ownD }
    else if (close) role = { role: close.token, from: close.exact ? 'your token with the same value' : 'your token with a close value', rule, dE: +close.dE.toFixed(3) }
    else if (ctx && fits(ctx.token.name)) role = { role: ctx.token.name, from: `your token used ${ctx.where}`, rule: `a token of the same hue, used ${ctx.where}`, dE: dist(ctx.token), changes: dist(ctx.token) == null ? null : dist(ctx.token) >= 0.05 }
    else if (own) role = { role: own.name, from: 'your token for this role', rule, dE: ownD, changes: ownD == null ? null : ownD >= 0.05 }
    else if (vocab) role = { role: `${prefix}${vocab}`, from: 'new role (catalogue)', rule }
    // usage names the role when one component kind dominates: a shared role stays shared unless only that kind uses it
    const top = usage[0], share = top ? top[1] / g.places.length : 0
    if (role && top && top[0] !== 'other' && share >= 0.6 && g.places.length >= 2) role.usage_note = `used mostly in ${top[0]} (${top[1]} of ${g.places.length} places): keep ${role.role} if other parts share this colour, else a ${top[0]} role such as --${top[0]}-${roleName(role.role)}`
    if (role && !notPaint && g.notPaint.size) role.paint_note = `${sum(g.notPaint)} of ${placesN} places ${sum(g.notPaint) === 1 ? 'is' : 'are'} not UI paint (${[...g.notPaint.keys()].sort().join(', ')}): keep ${sum(g.notPaint) === 1 ? 'it' : 'them'} as written`
    if (role && ctx && role.role !== ctx.token.name) role.context_note = `${ctx.token.name} is used ${ctx.where} with this hue, but it is not a ${util ?? 'colour'} role: check whether this colour belongs to it`
    if (role && parts && !STATUS[parts.family] && !/^(slate|gray|grey|zinc|neutral|stone|white|black)$/.test(parts.family) && role.changes) role.name_it = `${parts.family} is a brand or category colour: keep it as its own role (name it by purpose) unless it should become ${role.role}`
    return { id: g.id, kind: g.kind, source: g.source, utility: util, usage, role_suggested: role, examples: [...g.examples].slice(0, 5), colour: colour ? (g.kind === 'palette-class' ? paletteValue(g.source) : g.source) : null,
      closest_fit: (() => { const f = near((t) => fits(t.name)); return f && { token: f.token, dE: +f.dE.toFixed(3) } })(),
      places: [...new Set(g.places)].sort(), suggested: n && { token: n.token, dE: +n.dE.toFixed(3), exact: n.exact, none: n.none, light: n.light, dark: n.dark },
      proposed_role: null, role_light: null, role_themes: null, accept_change: null, decision: brand || g.kept || notPaint ? 'keep' : null, reason: g.kept ? g.reason : brand ? (svgArt ? 'brand or icon art (every place is a coloured fill on an inline SVG shape)' : 'brand or icon art (every place is a logo or icon file)') : notPaint ? `not UI paint: ${notPaint}` : null, ...(g.kept ? { kept: true } : {}) }
  }).sort((a, b) => b.places.length - a.places.length || a.id.localeCompare(b.id))
  // close sources compete for one new role: it gets one value, the source with the most places (rows are sorted by
  // places); another shade changes colour, so its suggestion says accept or keep
  const best = new Map()
  for (const r of rows) { const g = r.role_suggested; if (!g?.from.startsWith('new') || !parseColour(r.colour)) continue
    const b = best.get(g.role); if (!b) { best.set(g.role, r); g.value = r.colour; continue }
    const dE = +deltaE(parseColour(r.colour), parseColour(b.colour)).toFixed(3); Object.assign(g, { value: b.colour, dE })
    if (dE >= KEEP_DE) Object.assign(g, { changes: true, compete: `${g.role} takes ${b.source} (${b.places.length} places), the source with the most places: this shade changes colour (ΔE ${dE}); accept the change or keep it` }) }
  const dark_classes = [...darkOnly].map(([cls, ps]) => ({ class: cls, places: [...ps].sort() })).sort((a, b) => b.places.length - a.places.length || a.class.localeCompare(b.class))
  return { tokens: declared, system, rows, dark_classes, limits }
}
/** (O1951) Why the colour tokens are not measured, or null when they are: the tokens fact says "not measured" and
 * holds no record. The reason names the failed inventory stage from report/audit.json, else the fact's own limit. */
export function tokensNotMeasured(report) {
  let T = null; try { T = read(join(report, 'facts/tokens.json')) } catch { return null }
  const lim = (Array.isArray(T?.limits) ? T.limits : []).find((l) => /^not measured\b/.test(String(l)))
  if (!lim || (T.records ?? []).length) return null
  let st = null
  try { st = (JSON.parse(readSafe(join(report, 'audit.json'), { max: 4 << 20 }) ?? 'null')?.stages ?? []).find((x) => x?.name === 'inventory' && x.status === 'failed') } catch { /* an older run */ }
  if (st) return st.timed_out ? 'the inventory stage timed out' : `the inventory stage failed${st.reason ? `: ${String(st.reason).slice(0, 160)}` : ''}`
  return `facts/tokens.json says ${String(lim).slice(0, 160)}`
}
/** (O1905) The colour system in one line's numbers, from the run folder alone (check renders the report from it):
 * state, roles (catalogue roles the project has), mapped (colours onto a token it has), fresh (colours that need a new
 * role), none (no suggestion: a person decides) and proposed (the new role names). A kept row (an approved keep, brand
 * art) counts in none of them.
 * null when the facts are missing. */
// ponytail: no project text here, so a colour that only the source text shows (a design-lint style prop, a coloured
// shadow) or a dark: class with no dark theme may count apart from the plan's own row; upgrade: record the property on the values record
export function colourSummary(report) {
  let s
  try { s = suggest(report, null) } catch { return null }
  const rows = s.rows.filter((r) => r.decision !== 'keep'), from =(r) => r.role_suggested?.from ?? ''
  const fresh = rows.filter((r) => from(r).startsWith('new'))
  return { state: s.system.state, roles: s.system.known.length, not_read: s.system.not_read ?? null, ...(s.system.not_measured ? { not_measured: s.system.not_measured } : {}), mapped: rows.filter((r) => from(r).startsWith('your')).length, fresh: fresh.length,
    none: rows.filter((r) => !r.role_suggested).length, proposed: [...new Set(fresh.map((r) => r.role_suggested.role))].sort() }
}

// a declared role token by name, also one that a --color-<x> alias shadows (--background under --color-background)
const tokenOf = (tokens, name) => tokens.find((t) => t.name === name) ?? tokens.find((t) => t.shadows === name)
/** The shift from a row's source colour to the value its role paints: the token's value for replace, role_light
 * for new-role; null when either does not parse. */
export function shiftOf(r, plan, tokens = []) {
  const to = r.decision === 'new-role' ? parseColour(r.role_light) : r.decision === 'replace' ? (tokenOf(tokens, r.proposed_role)?.lc ?? parseColour(plan.token_values?.[r.proposed_role]?.light)) : null
  const src = parseColour(r.colour)
  return src && to ? +deltaE(src, to).toFixed(3) : null
}

/** Rules a plan must pass before any edit; [] when it passes. root: the project, to check that each place exists. */
// the decision group of a row: its suggested role and its colour (alpha left out). White, #ffffff, bg-white and
// border-white that land on one role are one group, and so are the alpha variants of one colour. The page shows one row
// per group, and one decision with `group` fills every row in it. A row with no colour has no group.
export const groupOf = (r) => { const c = r?.colour ? parseColour(r.colour) : null; return c ? `${r.role_suggested?.role ?? '(no role)'}|${c.lab.map((x) => x.toFixed(2)).join(',')}` : null }
// a style value that code builds at run time has no colour to map: it is listed for the person, not decided here
const builtInCode = (r) => r.id.startsWith('style-expr:') && !r.colour
export function checkPlan(plan, tokens, root) {
  const px = rolePrefixes(tokens.map((t) => t.name)), names = new Set(tokens.flatMap((t) => [t.name, t.shadows]).filter(Boolean)), haveRole = new Map(tokens.map((t) => [roleName(t.name, px), t.name])), fails = []
  const lines = new Map(), has = (p) => { const [f, l] = [p.slice(0, p.lastIndexOf(':')), +p.slice(p.lastIndexOf(':') + 1)]
    // a place comes from the run folder: read only a regular file in the project (no link, device or `..`)
    if (!lines.has(f)) lines.set(f, readSafe(join(root, f), { max: 8 << 20, inside: root })?.split('\n').length ?? 0)
    return l > 0 && l <= lines.get(f) }
  const values = new Map(), newVals = new Map()
  for (const r of plan.rows) {
    const at = `${r.id}`
    if (builtInCode(r) && !r.decision) continue
    if (!DECISIONS.has(r.decision)) { fails.push(`${at}: no decision (replace, new-role or keep)`); continue }
    if (r.decision === 'keep' && !r.reason) fails.push(`${at}: keep needs a reason`)
    if (r.decision === 'replace' && !names.has(r.proposed_role)) fails.push(`${at}: replace names ${r.proposed_role ?? 'no token'}, which is not a declared role token`)
    if (r.decision === 'new-role') {
      if (!/^--[a-z][\w-]*$/.test(r.proposed_role ?? '')) fails.push(`${at}: new-role needs a token name like --surface-muted`)
      else if (PALETTE_NAME.test(r.proposed_role)) fails.push(`${at}: ${r.proposed_role} is named after a colour; name a role by its purpose`)
      // only catalogue names, plus one -muted or -strong variant; a role the repo has is used, never added again
      else if (!ROLE.has(roleName(r.proposed_role)) && baseOf(roleName(r.proposed_role)) === roleName(r.proposed_role)) {
        const s = roleName(r.role_suggested?.role ?? ''), fit = ROLE.has(s) ? s : ROLES.find((x) => !x.scope && fitsUtil(`--${x.name}`, r.utility))?.name
        fails.push(`${at}: ${r.proposed_role} is not a catalogue role: use --${fit} (it fits ${r.utility ?? 'this colour'}) or one -muted or -strong variant of it`)
      } else if (haveRole.has(roleName(r.proposed_role))) fails.push(`${at}: you have ${haveRole.get(roleName(r.proposed_role))} for ${roleName(r.proposed_role)}: replace with it, or keep the source if the colour differs`)
      if (!parseColour(r.role_light)) fails.push(`${at}: new-role ${r.proposed_role} needs a light value (role_light)`)
      // a new role has a value in each theme the project has
      const miss = (plan.themes ?? ['light']).slice(1).filter((t) => !parseColour(newValue(r, t)))
      if (miss.length) fails.push(`${at}: new-role ${r.proposed_role} needs a value in each theme: none for ${miss.join(', ')} (role_themes)`)
      for (const [t, v] of Object.entries({ ...r.role_themes, ...(r.role_dark != null ? { dark: r.role_dark } : {}) })) if (v != null && !parseColour(v)) fails.push(`${at}: the ${t} value ${v} does not parse`)
    }
    // one new role, one value: two rows that create the same role must agree on its light value (pick one)
    // the fix is never a silent merge: a source of another shade keeps its colour or takes a variant
    if (r.decision === 'new-role' && r.proposed_role && r.role_light) { const prev = newVals.get(r.proposed_role); if (prev && prev.v !== r.role_light) fails.push(`${at}: ${r.proposed_role} gets ${r.role_light} here but ${prev.v} in ${prev.at}; give one role one value: keep this source, or use a -muted or -strong variant, never a silent merge`); else if (!prev) newVals.set(r.proposed_role, { v: r.role_light, at }) }
    // keep the colour (owner 2026-11-27: a mapping that repaints a colour is bad advice): a shift of ΔE 0.05+
    // needs a reviewer's accept_change with the reason
    const dE = shiftOf(r, plan, tokens)
    if (dE != null && dE >= KEEP_DE && !(r.accept_change === true && r.reason)) fails.push(`${at}: ${r.source} → ${r.proposed_role} changes the colour (ΔE ${dE}, ${r.places.length} places): set accept_change with the reason, or keep the source / use a -muted or -strong variant`)
    if (r.utility === 'bg' && (r.decision === 'replace' || r.decision === 'new-role') && r.proposed_role && !fitsUtil(r.proposed_role, 'bg')) fails.push(`${at}: a fill takes a fill role, not ${r.proposed_role} (it is for ${utilsOf(r.proposed_role)?.join(', ') ?? 'text on a fill'})`)
    if (r.decision === 'new-role' && r.role_light) { const k = [r.role_light, ...(plan.themes ?? ['light']).slice(1).map((t) => newValue(r, t) ?? '')].join('|'); const o = values.get(k)
      if (o && o !== r.proposed_role && baseOf(roleName(o)) === baseOf(roleName(r.proposed_role ?? ''))) fails.push(`${at}: ${r.proposed_role} and ${o} have the same value and purpose: use one role`)
      else if (o && o !== r.proposed_role && !r.reason) fails.push(`${at}: ${r.proposed_role} has the same values as ${o}; give the reason`); values.set(k, r.proposed_role) }
    // a scoped role (chart-*, sidebar-*) is only for colours used in its scope: a button is not a chart
    const sc = r.proposed_role && (r.decision === 'replace' || r.decision === 'new-role') ? (ROLE.get(roleName(r.proposed_role)) ?? ROLE.get(baseOf(roleName(r.proposed_role))))?.scope : null
    const kinds = (r.usage ?? usageOf(r.places)).map(([k]) => k)
    if (sc && !kinds.includes(sc)) fails.push(`${at}: ${r.proposed_role} is a ${sc} role (only in the ${sc}), but this colour is used in ${kinds.join(', ') || 'no known component'}: use a role for that, or keep the source`)
    // the policy (spec §3, the catalogue): text-like utilities take a text role
    if (r.utility === 'text' && (r.decision === 'replace' || r.decision === 'new-role') && r.proposed_role && !fitsUtil(r.proposed_role, 'text')) fails.push(`${at}: a text colour needs a foreground role (…-foreground), not ${r.proposed_role}`)
    const gone = r.places.filter((p) => !has(p)); if (gone.length) fails.push(`${at}: ${gone.length} place(s) no longer exist, e.g. ${gone[0]}`)
  }
  // a status role used as a fill and as text keeps one colour (ΔE under 0.02) between the two. The colour a row
  // paints is its source, or the role's value once a reviewer accepted the change; a row the rule above failed is skipped
  const accepted = (r) => r.accept_change === true && !!r.reason
  const mapped = plan.rows.filter((r) => (r.decision === 'replace' || r.decision === 'new-role') && /^(destructive|success|warning|info)$/.test(roleName(r.proposed_role ?? '')))
    .map((r) => ({ r, dE: shiftOf(r, plan, tokens) })).filter(({ r, dE }) => dE == null || dE < KEEP_DE || accepted(r))
    .map(({ r }) => ({ r, c: accepted(r) ? (r.decision === 'new-role' ? parseColour(r.role_light) : tokenOf(tokens, r.proposed_role)?.lc ?? parseColour(plan.token_values?.[r.proposed_role]?.light)) : parseColour(r.colour) })).filter((x) => x.c)
  for (const t of mapped.filter((x) => x.r.utility === 'text')) {
    const f = mapped.find((x) => x.r.utility === 'bg' && x.r.proposed_role === t.r.proposed_role && deltaE(x.c, t.c) >= SAME_DE)
    if (f) fails.push(`${t.r.id}: ${t.r.proposed_role} is a fill (${f.r.source}) and text (${t.r.source}) of different colours (ΔE ${deltaE(f.c, t.c).toFixed(3)}): give the text its own role (a -strong variant) or the same colour`)
  }
  // role budget (owner, 2026-11-27: "don't invent too many semantic levels"): a new role must be reused, and the
  // plan adds few of them. limit: fixed numbers (3 places, 6 roles); tune them per stack after the labelled sample
  const newRoles = new Map()
  for (const r of plan.rows) if (r.decision === 'new-role' && r.proposed_role) newRoles.set(r.proposed_role, (newRoles.get(r.proposed_role) ?? 0) + r.places.length)
  for (const [role, n] of newRoles) if (n < MIN_PLACES) fails.push(`${role}: a new role for ${n} place(s); a role needs reuse (${MIN_PLACES}+ places): map them to a role you have, or keep them`)
  // one -muted or -strong variant per role, counting the repo's own (a status role's -muted is its one variant)
  const vars = new Map(); for (const n of new Set([...haveRole.keys(), ...[...newRoles.keys()].map(roleName)])) if (baseOf(n) !== n) (vars.get(baseOf(n)) ?? vars.set(baseOf(n), []).get(baseOf(n))).push(n)
  for (const [b, vs] of vars) if (vs.length > 1 && vs.some((v) => !haveRole.has(v))) fails.push(`${b}: ${vs.length} variants (${vs.join(', ')}); one -muted or -strong variant per role at most`)
  if (newRoles.size > MAX_NEW) fails.push(`${newRoles.size} new roles: at most ${MAX_NEW}; merge roles that play the same role (one -muted or -strong variant per role at most)`)
  return fails
}
export const MIN_PLACES = 3, MAX_NEW = 6

/** Progress after the fixes: per row, the places of the plan that the newer run still reports as raw. */
export function progress(plan, newer, root = resolve(newer, '../../..')) {
  // a place is still raw when the newer run reports the same source (kind and key) at the same file:line
  const still = new Set(readSources(newer, root).flatMap(([r, ss]) => ss.map((s) => `${s.id}@${r.file}:${r.line}`)))
  return Object.fromEntries(plan.rows.map((r) => [r.id, { total: r.places.length, remaining: r.places.filter((p) => still.has(`${r.id}@${p}`)).length }]))
}

// a value from the repo or the plan goes into a style attribute only when it parses as a colour and has no other CSS
const SAFE = /^[#\w\s(),.%/+-]+$/
const swatch = (c, theme) => c && SAFE.test(c) && !/url\(/i.test(c) && parseColour(c) ? `<span class="sw" style="background:${esc(c)}" title="${theme ? `${esc(theme)}: ` : ''}${esc(c)}"></span>` : `<span class="sw none" title="${c ? `not parsed: ${esc(c)}` : `no value${theme ? ` in ${esc(theme)}` : ''}`}">?</span>`
// a role's value in each theme: a new role's from role_light and role_themes (role_dark in older plans), a token's from token_values
const newValue = (r, t) => (t === 'light' ? r.role_light : r.role_themes?.[t] ?? (t === 'dark' ? r.role_dark : null))
const tokenValue = (tv, t) => tv?.themes?.[t] ?? (t === 'light' ? tv?.light : t === 'dark' ? tv?.dark : null)
// the policy (spec §3): which roles each utility may use; written into design-lint's token-constraints at apply time
export const POLICY = [['bg', 'bg-'], ['text', 'text-, fill-, stroke-'], ['border', 'border-, divide-, outline-'], ['ring', 'ring-']]
  .map(([u, label]) => [label, ROLES.filter((r) => !r.scope && r.utils.includes(u)).map((r) => r.name).join(', ')])
export function renderPlan(plan, { fails, prog, voided = false } = {}) {
  // a kept row (brand art) is not meant to change, so it counts in neither number
  const act = plan.rows.filter((r) => r.decision !== 'keep'), keep = plan.rows.filter((r) => r.decision === 'keep')
  const tot = act.reduce((a, r) => a + r.places.length, 0), left = prog ? act.reduce((a, r) => a + (prog[r.id]?.remaining ?? 0), 0) : null
  const sys = plan.system ?? { state: 'absent', known: [], extra: [], missing_pairs: [], no_dark: null }
  const themes = plan.themes ?? ['light']
  const byTheme = (c, vals) => { const src = parseColour(c), d = vals.map((v) => (src && parseColour(v) ? +deltaE(src, parseColour(v)).toFixed(2) : null))
    return themes.length > 1 && d.every((x) => x != null) ? `ΔE by theme: ${themes.map((t, i) => `${esc(t)} ${d[i]}`).join(' · ')}` : null }
  const sws = (vals) => (themes.length > 1 ? themes.map((t, i) => swatch(vals[i], t)).join('') : vals[0] ? swatch(vals[0]) : '')
  const banner = fails == null ? '<p class="b">Not checked yet: run <code>ds-audit plan &lt;run&gt;/report --check</code>.</p>'
    : fails.length ? (() => {
      // rows with no decision yet are the agent's work still to do, not problems: one line, the list folded;
      // any other failure (a colour change not accepted, a bad role) stays listed in full
      const todo = fails.filter((f) => /: no decision \(/.test(f)), bad = fails.filter((f) => !todo.includes(f)), li = (xs) => xs.slice(0, 40).map((f) => `<li>${esc(f)}</li>`).join('')
      return `<div class="b fail"><b>Check: FAIL</b> (${fails.length})${bad.length ? `<ul>${li(bad)}</ul>` : ''}${todo.length ? `<details><summary>${todo.length} row(s) have no decision yet: the agent fills them, then runs --check again</summary><ul>${li(todo)}</ul></details>` : ''}</div>`
    })() : '<p class="b pass"><b>Check: PASS</b></p>'
  const by = (a) => `${esc(a.by)} at ${esc(a.at)}`
  const appr = plan.approved && voided ? `<p class="b fail"><b>The approval does not count:</b> ${by(plan.approved)} approved, but <code>--check</code> fails now. Edit nothing: fix the rows, run <code>--check</code>, and ask the person again.</p>`
    : plan.approved ? `<p class="b pass">Approved by ${by(plan.approved)}: “${esc(plan.approved.quote)}”</p>`
    : `<p class="b warn"><b>Not approved.</b> Edit nothing until a person approves this plan.${plan.approval_stale ? ` The approval by ${by(plan.approval_stale)} was cleared: the decisions changed after it.` : ''}</p>`
  // (O1911) the rows since the project's approved plan file: only these need the person's yes; the fixed rows are applied
  const since = plan.since_approved, ask = since ? plan.rows.filter((r) => r.since === 'new' || r.since === 'changed') : []
  const sinceB = since ? `<div class="b${ask.length ? ' warn' : ''}"><b>${ask.length} new or changed since the plan approved on ${esc(String(since.at ?? '').slice(0, 10))}</b>${since.by ? ` by ${esc(since.by)}` : ''} (<code>${esc(PROJECT_PLAN)}</code>; ${plan.rows.length - ask.length} carried).${ask.length ? ` Ask the person about these rows only: <ul>${ask.slice(0, 40).map((r) => `<li>${esc(r.since)}: <code>${esc(r.source)}</code>${r.decision ? ` → ${esc(r.decision)}${r.proposed_role ? ` <code>${esc(r.proposed_role)}</code>` : ''}` : ''}</li>`).join('')}</ul>` : ''}${since.applied?.length ? `<details><summary>${since.applied.length} applied since the approved plan (no longer in the source)</summary><ul>${since.applied.slice(0, 40).map((r) => `<li><code>${esc(r.source ?? r.id)}</code>${r.decision ? ` → ${esc(r.decision)}${r.proposed_role ? ` <code>${esc(r.proposed_role)}</code>` : ''}` : ''}</li>`).join('')}</ul></details>` : ''}</div>` : ''
  const chip = (x) => `<code class="chip">${esc(x)}</code>`
  // fixes inside the current system, never a revamp (owner, 2026-11-27)
  const newRoles = [...new Set(act.map((r) => r.role_suggested).filter((x) => x?.from?.startsWith('new')).map((x) => x.role))]
  const fixes = [
    ...sys.missing_pairs.map((r) => `Add <code>--${esc(r)}</code>: the pair of a surface you already have, for text on it.`),
    ...(Number.isFinite(sys.no_dark) && sys.no_dark && !themes.includes('dark') ? [`${esc(sys.no_dark)} role token(s) have no dark value: add one in your dark scope, or confirm the app has no dark theme.`] : []),
    // a theme where a role token keeps its light value: either declared the same, or not declared there
    ...themes.slice(1).map((t) => [t, Object.values(plan.token_values ?? {}).filter((v) => tokenValue(v, t) === v.light).length]).filter(([, n]) => n).map(([t, n]) => `${n} role token(s) have the same value in <b>${esc(t)}</b> as in light: give each one a ${esc(t)} value, unless it is meant to stay the same.`),
    ...newRoles.map((r) => `Add <code>${esc(r)}</code> only if no token you have plays this role; otherwise map these rows to that token.`)]
  const system = `<section><h2>Your colour system</h2>
<p>${sys.state === 'not measured' ? `<b>Colour system: not measured (${esc(sys.not_measured)}).</b> This run did not read the project's colour tokens, so the plan cannot map colours onto them: every suggestion below is a new role. Run the audit again (with a longer <code>--timeout</code> if a stage timed out) before you approve this plan.` : sys.state === 'present' ? `<b>Role tokens found.</b> The plan maps colours onto them first and only names a new role where none fits.` : `<b>No role tokens yet.</b> The plan proposes role names from a short list (shadcn names with <code>-foreground</code> pairs); you approve or rename them.`}</p>
<p class="m">Themes: ${themes.map(chip).join(' ')}${themes.length > 1 ? ' — each role needs a value in each theme; swatches follow this order.' : ' — no other theme found (dark scope, [data-theme=x], .theme-x).'}</p>
${sys.not_read ? `<p class="m">Not read: ${esc(sys.not_read)}.</p>` : ''}${sys.known.length ? `<p class="m">Roles you have:</p><p>${sys.known.map(chip).join(' ')}</p>` : ''}${sys.aliases?.length ? `<p class="m">Your names for catalogue roles:</p><p>${sys.aliases.every(([t, r]) => t === `--color-${r}`) ? `${chip('your --color-<role> = <role>')} <span class="m">(${sys.aliases.length} roles, for example ${esc(sys.aliases[0][0])} = ${esc(sys.aliases[0][1])})</span>` : sys.aliases.map(([t, r]) => chip(`your ${t} = ${r}`)).join(' ')}</p>` : ''}${sys.merge?.length ? `<p class="m"><span class="warnt">Merge candidates</span> (one role, one value, two tokens):</p><ul>${sys.merge.map((ns) => `<li>${ns.map(chip).join(' = ')}: keep one</li>`).join('')}</ul>` : ''}${sys.extra.length ? `<p class="m">Your other roles (kept as they are):</p><p>${sys.extra.slice(0, 40).map(chip).join(' ')}</p>` : ''}
${fixes.length ? `<h3>Fixes in your system</h3><ul>${fixes.map((f) => `<li>${f}</li>`).join('')}</ul>` : '<p class="m">No gaps found in your roles.</p>'}</section>`
  // one Role cell (owner, 2026-11-27: two role columns were noise): the role this row ends on — the agent's proposal,
  // else the suggestion — as a highlighted name with the colour it paints; the decision and reason under it; the
  // suggestion and another close token only when they differ from it
  const row = (r, shared) => { const g = r.role_suggested, p = r.ids ? progOf(r) : prog?.[r.id], alt = [r.closest_fit, r.suggested].find((x) => x && x.dE < NO_TOKEN)
    const role = r.proposed_role ?? g?.role, tv = role && plan.token_values?.[role]
    const vals = themes.map((t) => (r.decision === 'new-role' && r.proposed_role ? newValue(r, t) : tv ? tokenValue(tv, t) : t === 'light' && g?.from?.startsWith('new') ? g.value ?? r.colour : null))
    // a filled row says whether it keeps the colour: a change is a warning until a reviewer accepts it
    const dE = r.proposed_role ? shiftOf(r, plan) : null
    // (O1964) a token value that does not parse (theme("colors.x.y")) is not measured: neither the same colour nor a change
    const unk = '<span class="tag">colour change not measured</span>'
    const tag = g?.changes && !r.proposed_role ? '<span class="tag warn">changes the colour</span>' : !r.proposed_role && g?.changes === null ? unk : !r.proposed_role && g ? `<span class="tag">${g.from.startsWith('new') ? 'new' : g.dE != null && g.dE < 0.02 ? 'same colour' : 'close colour'}</span>`
      : dE != null && dE >= KEEP_DE ? (r.accept_change === true && r.reason ? `<span class="tag">accepted change ΔE ${dE}</span>` : `<span class="tag warn">changes colour ΔE ${dE}</span>`)
      : r.decision ? `<span class="tag ${r.decision === 'keep' ? '' : 'ok'}">${esc(r.decision)}</span>${dE != null && dE >= SAME_DE ? `<span class="tag">small shift ΔE ${dE}</span>` : dE == null && ['replace', 'new-role'].includes(r.decision) ? unk : ''}` : ''
    const notes = [
      dE != null && dE >= SAME_DE ? `<span class="${dE >= KEEP_DE && r.accept_change !== true ? 'warnt' : ''}">becomes ${esc(r.proposed_role)}'s value in ${r.places.length} place(s)</span>` : null,
      r.proposed_role && g && g.role !== r.proposed_role ? `suggested <code>${esc(g.role)}</code> (${esc(g.from)})` : null,
      g ? `${esc(g.rule)}${g.dE != null ? ` · ΔE ${g.dE}` : ''}` : null,
      // a raw colour paints the same in every theme, a role does not: the shift in each theme
      byTheme(r.colour, vals),
      role && ROLE.get(roleName(role)) ? `<i>${esc(roleName(role))}</i>: ${esc(ROLE.get(roleName(role)).use)}` : null,
      g?.compete && !r.proposed_role ? `<span class="warnt">${esc(g.compete)}</span>` : null,
      // one suggestion per row: the Role cell; the nearest token by value, when it is another one, is labelled
      alt && alt.token !== role ? `closest by colour: <code>${esc(alt.token)}</code> ΔE ${alt.dE}` : null,
      r.reason && !shared ? esc(r.reason) : null, g?.name_it ? `<span class="warnt">${esc(g.name_it)}</span>` : null, g?.usage_note ? esc(g.usage_note) : null, g?.paint_note ? esc(g.paint_note) : null, g?.context_note && !r.proposed_role ? `<span class="warnt">${esc(g.context_note)}</span>` : null].filter(Boolean)
    return `<tr><td>${swatch(r.colour)} <code>${esc(r.source)}</code>${r.alphas?.length > 1 ? `<div class="m">${r.alphas.length} alphas: ${r.alphas.join(', ')}</div>` : ''}<div class="m">${r.utility ? `${esc(r.utility)} · ` : ''}${r.examples.slice(0, 3).map(esc).join(', ')}${r.examples.length > 3 ? ` +${r.examples.length - 3}` : ''}</div>${r.usage?.length ? `<div class="m">used in: ${r.usage.slice(0, 3).map(([k, c]) => `${esc(k)} ×${c}`).join(', ')}</div>` : ''}</td>
<td>${role ? `<div class="role">${vals.some(Boolean) ? sws(vals) : ''}<code class="rname">${esc(role)}</code>${tag}</div>` : r.decision === 'keep' ? '<span class="m">kept</span>' : '<span class="m">to fill</span>'}${notes.length ? `<div class="m notes">${notes.join('<br>')}</div>` : ''}</td>
<td><details><summary>${r.places.length}</summary>${r.places.map((x) => `<code>${esc(x)}</code>`).join('<br>')}</details></td>
<td>${p ? `${p.total - p.remaining}/${p.total}` : '—'}</td></tr>` }
  // only a row with a colour is a colour-map row; a value code builds has no colour to map and goes apart
  const coloured = act.filter((r) => parseColour(r.colour)), built = act.filter((r) => !parseColour(r.colour))
  const target = (r) => r.proposed_role ?? r.role_suggested?.role ?? null
  // one display row per (role, colour): white, #ffffff, bg-white and border-white that land on one role are one decision,
  // and so are the alpha variants of one colour (rgba(255,255,255,0.5), 0.65, 0.9): one row, its alphas listed
  const alphaOf = (r) => { const a = parseColour(r.colour).alpha; return a == null ? 'computed' : +a.toFixed(2) } // (O1907) a calc() alpha
  const keyOf = (r) => { const c = parseColour(r.colour); return `${target(r) ?? '(no role)'}|${c.lab.map((x) => x.toFixed(2)).join(',')}` }
  const merged = new Map(); for (const r of coloured) { const k = keyOf(r), m = merged.get(k); if (!m) { merged.set(k, { ...r, ids: [r.id], colours: [r.colour], sources: [r.source], alphas: new Set([alphaOf(r)]), utils: r.utility ? [r.utility] : [], places: [...r.places], usage: [...(r.usage ?? [])] }); continue }
    m.ids.push(r.id); m.colours.push(r.colour); m.alphas.add(alphaOf(r)); if (m.reason !== r.reason) m.reason = null; if (!m.sources.includes(r.source)) m.sources.push(r.source); if (r.utility && !m.utils.includes(r.utility)) m.utils.push(r.utility)
    m.examples = [...new Set([...m.examples, ...r.examples])]; m.places = [...new Set([...m.places, ...r.places])].sort()
    const u = new Map(m.usage); for (const [k2, c] of r.usage ?? []) u.set(k2, (u.get(k2) ?? 0) + c); m.usage = [...u].sort((a, b) => b[1] - a[1]) }
  const display = [...merged.values()].map((m) => ({ ...m, source: m.sources.length > 3 ? `${m.sources.slice(0, 3).join(' · ')} +${m.sources.length - 3}` : m.sources.join(' · '), alphas: [...m.alphas].sort((a, b) => a - b), utility: m.utils.join(', ') || null })).sort((a, b) => b.places.length - a.places.length)
  const progOf = (m) => { if (!prog) return null; const ps = m.ids.map((i) => prog[i]).filter(Boolean); return ps.length ? { total: ps.reduce((a, x) => a + x.total, 0), remaining: ps.reduce((a, x) => a + x.remaining, 0) } : null }
  // the roles table: every role token you have, and every role the plan suggests adding, with what maps onto it
  const onto = new Map(); for (const m of display) { const t = target(m); if (!t) continue; const o = onto.get(t) ?? onto.set(t, { colours: 0, places: 0, filled: 0, value: null }).get(t); o.colours++; o.places += m.places.length; if (m.proposed_role) o.filled++; if (!o.value && m.role_suggested?.from?.startsWith('new')) o.value = m.role_suggested.value ?? m.colour
    // (O2046) a new role the agent filled carries its value in each theme: the roles table draws those, not the suggestion
    if (!o.vals && m.decision === 'new-role' && m.proposed_role === t) o.vals = themes.map((th) => newValue(m, th)) }
  // the tokens colours map onto first (most places first), then the ones nothing maps onto
  const tokRows = Object.entries(plan.token_values ?? {}).sort((a, b) => (onto.get(b[0])?.places ?? 0) - (onto.get(a[0])?.places ?? 0)).map(([name, v]) => { const o = onto.get(name)
    return `<tr><td><code class="rname">${esc(name)}</code>${ROLE.get(roleName(name)) ? `<div class="m">${esc(ROLE.get(roleName(name)).use)}</div>` : ''}</td><td>${sws(themes.map((t) => tokenValue(v, t)))}</td><td>${o ? `${o.colours} colour${o.colours === 1 ? "" : "s"}, ${o.places} place${o.places === 1 ? "" : "s"}` : '<span class="m">—</span>'}</td><td>${o ? (o.filled === o.colours ? '<span class="tag ok">filled</span>' : o.filled ? `<span class="tag">${o.filled}/${o.colours} filled</span>` : '<span class="tag">suggested</span>') : '<span class="m">declared, nothing maps here</span>'}</td></tr>` })
  const newRows = [...onto].filter(([n]) => !plan.token_values?.[n]).map(([name, o]) => `<tr><td><code class="rname">${esc(name)}</code>${ROLE.get(roleName(name)) ? `<div class="m">${esc(ROLE.get(roleName(name)).use)}</div>` : ''}</td><td>${sws(o.vals ?? themes.map((th, i) => (i === 0 ? o.value : null)))}</td><td>${o.colours} colour${o.colours === 1 ? "" : "s"}, ${o.places} place${o.places === 1 ? "" : "s"}</td><td>${o.filled === o.colours ? '<span class="tag ok">new role, filled</span>' : `<span class="tag warn">missing: suggested new role</span>${o.filled ? `<span class="tag">${o.filled}/${o.colours} filled</span>` : ''}${themes.length > 1 && !o.vals ? `<div class="m">needs a value in ${themes.slice(1).map(esc).join(', ')}</div>` : ''}`}</td></tr>`)
  const pairRows = sys.missing_pairs.map((r) => `<tr><td><code class="rname">--${esc(r)}</code></td><td></td><td><span class="m">text on a surface you have</span></td><td><span class="tag warn">missing pair</span></td></tr>`)
  const noRole = display.filter((m) => !target(m))
  const roles = `<section><h2>Colour roles</h2><p class="m">Every role token you have (${Object.keys(plan.token_values ?? {}).length}), then the roles that are missing. <b>Maps here</b> counts the raw colours whose suggestion or proposal is that role. <span class="tag ok">filled</span> means the agent's proposal is written; <span class="tag">suggested</span> means only the computed suggestion. ${noRole.length ? `${noRole.length} colour(s) have no role yet: they are at the end of the colour plan.` : ''}</p>
<table><thead><tr><th>Role</th><th>Value (${themes.map(esc).join(' / ')})</th><th>Maps here</th><th>State</th></tr></thead><tbody>${[...newRows, ...pairRows, ...tokRows].join('')}</tbody></table></section>`
  const builtSec = built.length ? `<section><h2>Colours built in code</h2><p class="m">These style values have no colour in the source text: code builds them at run time (a theme object, a helper, a constant), or they are a token already set through <code>style</code>. Nothing here can be mapped by value. Decide each in code: move it to a token or a class, or keep it when it is content (a specimen, user data).</p>
<details><summary>${built.length} expressions, ${built.reduce((a, r) => a + r.places.length, 0)} places</summary><table><thead><tr><th>Expression</th><th>Used in</th><th>Places</th></tr></thead><tbody>${built.map((r) => `<tr><td><code>${esc(r.source)}</code><div class="m">${esc(r.examples[0] ?? '')}</div></td><td class="m">${(r.usage ?? []).slice(0, 3).map(([k, c]) => `${esc(k)} ×${c}`).join(', ')}</td><td><details><summary>${r.places.length}</summary>${r.places.map((x) => `<code>${esc(x)}</code>`).join('<br>')}</details></td></tr>`).join('')}</tbody></table></details></section>` : ''
  // (O1910) an exact match: every colour of the row equals its role token's value (and alpha) in every theme, so the
  // replace changes no pixel. A theme value that does not parse is unknown, and an unknown value is no match.
  // The rows still need approval: this only groups them at the top
  const exactOf = (m) => { const tv = plan.token_values?.[target(m)]
    return Boolean(tv) && m.colours.every((c) => { const src = parseColour(c); return src && themes.every((t) => { const v = parseColour(tokenValue(tv, t)); return v && src.alpha != null && v.alpha != null && deltaE(src, v) < SAME_DE && Math.abs(src.alpha - v.alpha) < 0.005 }) }) }
  const exact = display.filter(exactOf), isExact = new Set(exact)
  const exactGroup = exact.length ? `<tbody class="exact"><tr class="grp"><th colspan="4">${exact.length} exact match${exact.length === 1 ? '' : 'es'}: no visual change <span class="m">${exact.reduce((x, r) => x + r.places.length, 0)} places · each colour equals its role token's value in every theme (${themes.map(esc).join(', ')}). Each still needs approval: an equal value can mean a different role.</span></th></tr>${exact.map((r) => row(r, null)).join('\n')}</tbody>\n` : ''
  const byRole = new Map(); for (const r of display) { if (isExact.has(r)) continue; const k = target(r) ?? '(no role)'; (byRole.get(k) ?? byRole.set(k, []).get(k)).push(r) }
  const groups = [...byRole].sort((a, b) => (a[0] === '(no role)') - (b[0] === '(no role)') || b[1].reduce((x, r) => x + r.places.length, 0) - a[1].reduce((x, r) => x + r.places.length, 0))
  const map = `<section><h2>Colour plan</h2><p class="m">${display.length} colours (${coloured.length} sources merged where one colour lands on one role). Exact matches (no visual change) come first as one group; the rest are grouped by the suggested role. The Role column shows where each colour ends up: the agent's proposal once filled, else the suggestion (your token for that role first, then your token with the same value, then a new role from the list). The rule and the reason are under it.</p>
<table class="map"><thead><tr><th>Source</th><th>Role</th><th>Places</th><th>Applied</th></tr></thead>
${exactGroup}${groups.map(([role, rs]) => { const shared = (rs.length > 1 || rs[0].ids?.length > 1) && rs[0].reason && rs.every((r) => r.reason === rs[0].reason) ? rs[0].reason : null // one reason, said once
    return `<tbody><tr class="grp"><th colspan="4"><code>${esc(role)}</code> <span class="m">${rs.length} source(s), ${rs.reduce((x, r) => x + r.places.length, 0)} places${shared ? ` · ${esc(shared)}` : ''}</span></th></tr>${rs.map((r) => row(r, shared)).join('\n')}</tbody>` }).join('\n')}</table></section>`
  // every new role with its reasoning, so a reviewer can say no to one (owner, 2026-11-27)
  const nr = new Map(); for (const r of act) if (r.decision === 'new-role' && r.proposed_role) (nr.get(r.proposed_role) ?? nr.set(r.proposed_role, []).get(r.proposed_role)).push(r)
  const why = nr.size ? `<section><h2>New roles and why</h2><p class="m">Few roles, each reused: a new role needs ${MIN_PLACES}+ places and the plan adds at most ${MAX_NEW}. Each one below says what it covers and why no role you have fits.</p>
<table><thead><tr><th>New role</th><th>Used in</th><th>Value</th><th>Closest role you have</th><th>Why a new role</th></tr></thead><tbody>${[...nr].map(([role, rs]) => {
    const places = rs.flatMap((r) => r.places), w = whereUsed(places), cut = (x) => (x.length > 6 ? [...x.slice(0, 6), `+${x.length - 6}`] : x)
    // the closest token that fits the utility (a text colour is compared with foreground roles only), with a verdict
    const c = rs.map((r) => r.closest_fit ?? r.suggested).filter(Boolean).sort((x, y) => x.dE - y.dE)[0]
    const closest = !c ? '<span class="m">none</span>' : c.dE < 0.05 ? `<code>${esc(c.token)}</code> <span class="tag warn">same colour</span><div class="m">ΔE ${c.dE}: reuse it, unless its name means something else here</div>` : c.dE < 0.1 ? `<code>${esc(c.token)}</code><div class="m">ΔE ${c.dE}: close, but reusing it shifts the colour</div>` : `<span class="m">none close</span><div class="m">nearest <code>${esc(c.token)}</code>, ΔE ${c.dE}: a different colour</div>`
    const why = [...new Set(rs.map((r) => r.reason).filter(Boolean))], rules = [...new Set(rs.map((r) => r.role_suggested?.rule).filter(Boolean))]
    const used = `${w.components.length ? `<div><span class="m">Components</span> ${cut(w.components).map(esc).join(', ')}</div>` : ''}${w.pages.length ? `<div><span class="m">Pages</span> ${cut(w.pages).map(esc).join(', ')}</div>` : ''}`
    return `<tr><td><code>${esc(role)}</code><div class="m">${rs.length} source(s), ${places.length} places</div><div class="m">${rs.map((r) => esc(r.source)).join(', ')}</div></td><td>${used}</td><td>${sws(themes.map((t) => newValue(rs[0], t)))}</td><td>${closest}</td><td>${why.map(esc).join('<br>') || '<span class="m">no reason given</span>'}${rules.length ? `<div class="m">rule: ${esc(rules[0])}${rules.length > 1 ? ` (+${rules.length - 1} like it)` : ''}</div>` : ''}</td></tr>` }).join('')}</tbody></table></section>` : ''
  // the rules that keep a mapping honest; --check enforces each one
  const rules = `<section><h2>Mapping rules</h2><ul>
<li><b>Keep the colour.</b> A mapping keeps the source colour (ΔE under ${KEEP_DE}). A bigger shift needs a reviewer's <code>accept_change</code> with the reason, per row.</li>
<li><b>Your role first</b>, only when its value matches the source.</li>
<li><b>Text takes a text role</b>; a fill never takes a <code>-foreground</code> role. A status role used as a fill and as text keeps one colour (ΔE under ${SAME_DE}).</li>
<li><b>One role, one value.</b> Visibly different shades never merge silently: keep the source, or use a <code>-muted</code> or <code>-strong</code> variant. When close sources compete for a new role, it takes the one with the most places.</li>
<li><b>Catalogue names only</b>, plus one <code>-muted</code> or <code>-strong</code> variant per role. A role you have is used, never added again, and two roles never share a value and purpose.</li>
<li><b>A new role needs ${MIN_PLACES}+ places</b>, and the plan adds at most ${MAX_NEW}.</li>
<li><b>Brand and icon art keep their colours.</b></li></ul>
<details><summary>The role catalogue (${ROLES.length} roles: shadcn names, the usual palette step, the text pair)</summary><table><thead><tr><th>Role</th><th>Use for / not for</th><th>Utilities</th><th>Usual step</th><th>Pair</th></tr></thead><tbody>${ROLES.map((r) => `<tr><td><code>${esc(r.name)}</code></td><td>${esc(r.use)}</td><td class="m">${esc(r.utils.join(', '))}</td><td class="m">${esc(r.steps)}</td><td>${r.pair ? `<code>${esc(r.pair)}</code>` : ''}</td></tr>`).join('')}</tbody></table></details></section>`
  const policy = `<section><h2>Policy</h2><p class="m">Which roles each utility may use, from the catalogue. After approval it goes into design-lint's <code>token-constraints</code> rule, so the next agent cannot drift.</p>
<table><thead><tr><th>Utility</th><th>Allowed roles</th></tr></thead><tbody>${POLICY.map(([u, r]) => `<tr><td><code>${esc(u)}</code></td><td>${esc(r)}</td></tr>`).join('')}</tbody></table></section>`
  const darkSec = plan.dark_classes?.length ? `<section><h2><code>dark:</code> classes with no dark theme</h2><p class="m">No token is declared in a dark scope (.dark, [data-theme=dark], prefers-color-scheme: dark), so each role has one value and these classes have no role to move to. They are not colour moves. If the app has no dark mode, delete them in the Role tokens pull request. If these classes are its dark mode (Tailwind's dark: variant follows the system setting unless the app changes it), add dark values to the role tokens first, then run the audit and the plan again.</p><table><tbody>${plan.dark_classes.map((d) => `<tr><td><code>${esc(d.class)}</code></td><td>${d.places.length} places</td><td class="m">${d.places.slice(0, 3).map(esc).join(', ')}${d.places.length > 3 ? ' …' : ''}</td></tr>`).join('')}</tbody></table></section>` : ''
  const kept = keep.length ? `<section><h2>Kept as they are</h2><p class="m">Brand and icon art, and colours that no role keeps (a role would repaint them), keep their own colours. Move a row back if it should use a role. Once this plan is approved (and <code>plan</code> has run again, so the approval records the decisions), the next audit run counts their places as kept, not in the colour tasks; a change to any decision clears the approval.</p><table><tbody>${keep.map((r) => `<tr><td>${swatch(r.colour)} <code>${esc(r.source)}</code></td><td class="m">${esc(r.reason ?? '')}</td><td>${r.places.length} places</td></tr>`).join('')}</tbody></table></section>` : ''
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Colour plan</title>
<style>:root{color-scheme:light dark;--bg:#fff;--fg:#1a1a1a;--mut:#666;--line:#e3e3e3;--soft:#f6f6f6}@media (prefers-color-scheme:dark){:root{--bg:#141414;--fg:#eee;--mut:#9a9a9a;--line:#2e2e2e;--soft:#1d1d1d}}
body{background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,sans-serif;margin:0 auto;max-width:74rem;padding:24px 16px;-webkit-font-smoothing:antialiased}h1{margin:0 0 4px}h2{margin:32px 0 8px;font-size:18px}h3{font-size:15px;margin:16px 0 6px}h1,h2,h3{text-wrap:balance}[id]{scroll-margin-top:56px}
table{border-collapse:separate;border-spacing:0;width:100%;isolation:isolate}td,th{border-bottom:1px solid var(--line);padding:8px;text-align:left;vertical-align:top}thead th{position:sticky;top:0;z-index:1;background:var(--bg);font-size:12px;color:var(--mut);font-weight:600;box-shadow:inset 0 -1px 0 var(--line)}tr.grp th{position:sticky;top:33px;z-index:1;background:var(--soft);font-weight:600}td,.m{font-variant-numeric:tabular-nums}summary{cursor:pointer;min-height:32px;display:inline-flex;align-items:center;padding:0 6px;margin:-4px -6px;border-radius:6px;transition-property:background-color;transition-duration:150ms;transition-timing-function:ease-out}@media (hover:hover){summary:hover{background:var(--soft)}}details[open] summary{margin-bottom:4px}
.sw{display:inline-block;width:2.4em;height:2.4em;border-radius:6px;border:1px solid var(--line);vertical-align:middle;margin-right:3px}.none{text-align:center;font-size:11px}.m{color:var(--mut);font-size:12px}
.b{padding:10px 12px;border-radius:8px;border:1px solid var(--line);margin:8px 0}.pass{border-color:#2e7d32}.fail{border-color:#c62828}.warn{border-color:#b26a00}code{font-size:12px;white-space:nowrap}.role{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.rname{font-size:14px;font-weight:600;padding:2px 8px;border-radius:6px;background:var(--soft);border:1px solid var(--line)}.notes{margin-top:6px}.map td:first-child{width:30%}.map td:nth-child(3),.map td:nth-child(4){width:7rem}.tag.ok{color:#2e7d32;border-color:#2e7d32}.tag{display:inline-block;font-size:11px;padding:0 6px;border:1px solid var(--line);border-radius:10px;margin-left:4px}.tag.warn,.warnt{color:#b26a00;border-color:#b26a00}.chip{display:inline-block;padding:2px 6px;border:1px solid var(--line);border-radius:6px;margin:2px}
@media (max-width:700px){.map td:nth-child(4),.map th:nth-child(4){display:none}}</style>
<h1>Colour plan</h1><p class="m">Run ${esc(plan.run_id)} · ${act.length} sources to map · ${tot} places (a place is one class or colour mention; the report counts lines, so one line with two colours is two places)${keep.length ? ` · ${keep.length} kept` : ''}${left != null ? ` · after the fixes: ${tot - left} applied, ${left} still raw` : ''}</p>${banner}${appr}${sinceB}
${sys.state === 'not measured' ? `<p class="b warn"><b>Colour system: not measured (${esc(sys.not_measured)}).</b> The suggestions do not know the project's tokens.</p>` : ''}${plan.limits?.length ? `<section><h2>Limits</h2><ul>${plan.limits.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></section>` : ''}
${roles}${system}${why}${map}${darkSec}${builtSec}${rules}${policy}${kept}
<section><h2>How to approve</h2><ol><li>The agent fills <em>Proposed</em> for each row: replace (with your token), new-role (a catalogue name with a value in each theme) or keep (with a reason).</li><li>It runs <code>--check</code> until it passes, then shows you this page.</li><li>You read it and ask for changes in plain words (“merge --info into --primary”, “keep the chart colours”); the agent edits the plan, runs <code>--check</code> and shows the page again, until it reads right.</li><li>You say yes; the agent writes your words into <code>approved</code>, runs <code>plan</code> once more (it records the decisions you approved), and only then edits code, the lint config and DESIGN.md. The next audit run reads this approved plan: its keep rows count as kept.</li><li>After the edits it runs the audit again and <code>--against &lt;new run&gt;</code>: the Applied column fills in.</li></ol>
<p class="m">Swatches: one per theme (${themes.map(esc).join(', ')}). Distance is ΔE in OKLab. A suggestion is computed from the facts; the agent proposes, a person approves.</p></section></html>
`
}

/**
 * Fill many rows at once: `decisions` is a list of { id, decision, proposed_role?, role_light?, role_dark?,
 * role_themes?, reason?, accept_change? }, merged by id into the written plan (an unknown id, an unknown decision or a non-string
 * field is refused). A 37-row plan needs no script. The person still approves the filled plan before any edit.
 */
const FIELDS = ['proposed_role', 'role_light', 'role_dark', 'reason']
// an approval is for the decisions the person saw: approved_for holds their hash, and a
// change to any decision clears the approval (approval_stale keeps it for the page)
// limit: approved_for is set on the first plan run after `approved` is written, so a decision edited in that same
// write is not caught; upgrade: the agent writes approved through a command that takes the hash from the page
export const decisionsKey = (rows) => createHash('sha256').update(JSON.stringify(rows.map((r) => [r.id, r.decision ?? null, r.proposed_role ?? null, r.role_light ?? null, r.role_dark ?? null, r.role_themes ?? null, r.reason ?? null, r.accept_change ?? null]))).digest('hex')
/** The keep rows of an approved plan whose approval still holds (approved_for is the hash of its decisions),
 * each with a reason (checkPlan's keep rule): Map row id → reason. null when the plan is not approved or the approval is
 * stale. Read from the plan file alone, so check replays it from the run's copy. */
export function approvedKeeps(plan) {
  if (!plan?.approved || !Array.isArray(plan.rows) || plan.approved_for !== decisionsKey(plan.rows)) return null
  return new Map(plan.rows.filter((r) => r?.decision === 'keep' && typeof r.id === 'string' && typeof r.reason === 'string' && r.reason.trim()).map((r) => [r.id, r.reason]))
}
/** The plan row ids of one values record, from the record alone; null when they need the live source text (a design-lint
 * style-prop colour reads its value from the file), so a run and check give the same ids. */
// limit: a dark: palette class with no dark theme is no plan row (dark_classes), but its bare class gets the same id
// as a plain use, so a keep of that row keeps it too; upgrade: record the as-written class on the values record
export const planIds = (r) => (r?.tool === 'design-lint' && r.value == null && r.kind === 'no-style-color' ? null : sources({ ...r, allowed_by: undefined }, '').map((x) => x.id))
const clearApproval = (plan) => { if (plan.approved) Object.assign(plan, { approval_stale: plan.approved, approved: null }); plan.approved_for = null }
export function applyDecisions(reportArg, decisions) {
  if (!Array.isArray(decisions) || decisions.length > 2000) throw new Error('decisions must be a list of at most 2000 rows')
  const report = resolve(reportOf(reportArg)), run = dirname(report), file = join(run, 'plan', 'colour-plan.json')
  const text = readSafe(file, { max: 64 * 1024 * 1024, inside: run })
  if (text === null) throw new Error('no plan to fill: write it first (plan without decisions)')
  const plan = JSON.parse(text), byId = new Map(plan.rows.map((r) => [r.id, r])), before = decisionsKey(plan.rows)
  let filled = 0
  for (const d of decisions) {
    // { group, decision, … } fills every row of that group; { id, … } fills one row (and wins over its group)
    const rows = d && typeof d.group === 'string' ? plan.rows.filter((r) => groupOf(r) === d.group && !(r.decision && r.decided_alone))
      : d && typeof d.id === 'string' && byId.has(d.id) ? [byId.get(d.id)] : []
    const name = String(d?.group ?? d?.id).slice(0, 80)
    if (!rows.length) throw new Error(`no plan row ${d?.group ? 'in group ' : ''}${name}`)
    if (!DECISIONS.has(d.decision)) throw new Error(`${name}: decision must be replace, new-role or keep`)
    for (const k of FIELDS) if (d[k] != null && (typeof d[k] !== 'string' || d[k].length > 400)) throw new Error(`${name}: ${k} must be a short string`)
    // role_themes is { theme: colour } for a theme other than light; checkPlan asks for it by that name
    if (d.role_themes != null && (typeof d.role_themes !== 'object' || Array.isArray(d.role_themes) || Object.keys(d.role_themes).length > 20
      || Object.entries(d.role_themes).some(([t, v]) => !/^[\w-]{1,40}$/.test(t) || (v != null && (typeof v !== 'string' || v.length > 400)))))
      throw new Error(`${name}: role_themes must map theme names to short colour strings`)
    for (const row of rows) {
      row.decision = d.decision
      for (const k of FIELDS) if (d[k] != null) row[k] = d[k]
      if (d.role_themes != null) row.role_themes = { ...d.role_themes }
      if (d.accept_change != null) row.accept_change = Boolean(d.accept_change)
      if (d.id) row.decided_alone = true
    }
    filled += rows.length
  }
  if (decisionsKey(plan.rows) !== before) clearApproval(plan)
  writeSafe(file, JSON.stringify(plan, null, 2) + '\n', { within: run })
  return filled
}

// (O1911, owner 2026-12-05) the approved colour plan as a project file, like the keep file: written on the person's yes
// (plan records the approval), never by a run, committed by the person. A run reads it first (keep.mjs newestPlan),
// and a new run's draft starts from it, so the person approves only the new or changed rows.
//   { "version": 1, "plugin": "<version>", "run_id": "<run>", "approved": { quote, by, at }, "approved_for": "<sha256>",
//     "rows": [ { id, source, kind, utility, colour, decision, proposed_role, role_light, role_dark, role_themes, reason, accept_change } ] }
// A row's key is its plan id: the colour and its source (raw-color:<value>, palette-class:<utility>:<key>), with no line.
// limit: a source the plan cannot read keeps its file:line in the id, so it comes back as new when its line moves
export const PROJECT_PLAN = '.design-audit-colour-plan.json'
const PLAN_MAX = 16 << 20, DECIDED = ['decision', 'proposed_role', 'role_light', 'role_dark', 'role_themes', 'reason', 'accept_change']
const short = (v, n) => typeof v === 'string' && v.trim() !== '' && v.length <= n
const decidedOf = (r) => JSON.stringify(DECIDED.map((k) => r[k] ?? null))
/** The project's approved plan file, validated: { text, sha256, plan }, or null when there is none. Throws a plain message
 * on a link, a huge or a malformed file, or rows that are not the approved ones: a bad file never applies nothing silently. */
export function readPlanFile(root) {
  const p = join(root, PROJECT_PLAN)
  try { lstatSync(p) } catch { return null }
  const t = readSafe(p, { max: PLAN_MAX, inside: root })
  if (t === null) throw new Error(`${PROJECT_PLAN} is a link, a device or larger than 16 MB: the audit reads only a regular file in the project`)
  let j
  try { j = JSON.parse(t) } catch (e) { throw new Error(`${PROJECT_PLAN} is not valid JSON (${e.message})`) }
  if (!j || typeof j !== 'object' || Array.isArray(j) || j.version !== 1 || !Array.isArray(j.rows)) throw new Error(`${PROJECT_PLAN} must be { "version": 1, "approved": { … }, "approved_for": "…", "rows": [ … ] }`)
  const a = j.approved
  if (!a || typeof a !== 'object' || !short(a.quote, 2000) || !short(a.at, 40) || (a.by != null && !short(a.by, 200))) throw new Error(`${PROJECT_PLAN}: approved must be { quote, by, at }: the person's words, who said them and when`)
  if (j.rows.length > 5000) throw new Error(`${PROJECT_PLAN} has ${j.rows.length} rows; at most 5000`)
  const ids = new Set()
  j.rows.forEach((r, i) => {
    const at = `${PROJECT_PLAN} rows[${i}]`
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(`${at} is not an object`)
    if (!short(r.id, 400)) throw new Error(`${at} has no id`)
    if (ids.has(r.id)) throw new Error(`${at}: id ${JSON.stringify(r.id).slice(0, 80)} is in the file twice`)
    ids.add(r.id)
    if (r.decision != null && !DECISIONS.has(r.decision)) throw new Error(`${at}: decision must be replace, new-role or keep`)
    for (const k of ['proposed_role', 'role_light', 'role_dark', 'reason']) if (r[k] != null && (typeof r[k] !== 'string' || r[k].length > 2000)) throw new Error(`${at}: ${k} must be a short string`)
    if (r.role_themes != null && (typeof r.role_themes !== 'object' || Array.isArray(r.role_themes) || Object.values(r.role_themes).some((v) => v != null && typeof v !== 'string'))) throw new Error(`${at}: role_themes must map theme names to colour strings`)
    if (r.accept_change != null && typeof r.accept_change !== 'boolean') throw new Error(`${at}: accept_change must be true, false or null`)
    if (r.decision === 'keep' && !short(r.reason, 2000)) throw new Error(`${at}: keep needs a reason`)
  })
  if (j.approved_for !== decisionsKey(j.rows)) throw new Error(`${PROJECT_PLAN}: its rows are not the decisions the person approved (approved_for does not match them). Restore the file from git, or run plan, ask the person again and commit the new file`)
  return { text: t, sha256: createHash('sha256').update(t).digest('hex'), plan: j }
}
/** Marks each plan row carried, new or changed against the project file's plan `base`, and lists the file's rows that
 * this run no longer has (applied: the source was fixed). */
function markSince(plan, base) {
  const rows = new Map(base.rows.map((r) => [r.id, r])), here = new Set(plan.rows.map((r) => r.id))
  for (const r of plan.rows) { const b = rows.get(r.id); r.since = !b ? 'new' : decidedOf(b) === decidedOf(r) ? 'carried' : 'changed' }
  plan.since_approved = { file: PROJECT_PLAN, at: base.approved.at, by: base.approved.by ?? null, run_id: base.run_id ?? null, approved_for: base.approved_for,
    applied: base.rows.filter((r) => !here.has(r.id)).map((r) => ({ id: r.id, source: r.source ?? null, decision: r.decision ?? null, proposed_role: r.proposed_role ?? null })) }
}
/** Writes the approved plan's decisions to the project file (a regular file at the project root, no link). Called only
 * by runPlan when it records a person's approval. */
function writePlanFile(root, plan) {
  const rows = plan.rows.map((r) => ({ id: r.id, source: r.source ?? null, kind: r.kind ?? null, utility: r.utility ?? null, colour: r.colour ?? null, ...Object.fromEntries(DECIDED.map((k) => [k, r[k] ?? null])) }))
  const a = plan.approved, approved = typeof a === 'string' ? { quote: a, by: null, at: new Date().toISOString() } : { quote: a.quote, by: a.by ?? null, at: a.at ?? new Date().toISOString() }
  const out = { version: 1, plugin: pluginInfo().version, run_id: plan.run_id, approved, approved_for: decisionsKey(rows), rows }
  writeSafe(join(root, PROJECT_PLAN), JSON.stringify(out, null, 2) + '\n', { within: root })
  return join(root, PROJECT_PLAN)
}

// fromRun: the audit's own call; a run never writes the project file
export function runPlan(reportArg, { check = false, against = null, project = null, fromRun = false } = {}) {
  const report = reportOf(resolve(reportArg)), dir = join(dirname(report), 'plan'), file = join(dir, 'colour-plan.json')
  // the run folder may come from the repo: refuse a linked run or plan folder, and write through writeSafe,
  // so a link at plan/ or at a file name sends no write outside the run. Checked before any read.
  const run = dirname(report)
  for (const d of [run, dir]) { let st = null; try { st = lstatSync(d) } catch { /* plan/ may not exist yet */ } if (st && !st.isDirectory()) throw new Error(`refused: ${d} is a symlink or not a folder`) }
  // the project the places are in: the run's own project (<project>/.ui-audit/<run>/report), or --project for a moved run
  const root = project ? resolve(project) : resolve(report, '../../..')
  const { tokens, rows, system: suggest_sys, dark_classes, limits } = suggest(report, root)
  // the plan is for this run; progress needs a run made after it
  // (pre-release 13 audit) the order comes from each run's audit.json started_at, not its folder name (--out names are free)
  const startOf = (rep) => { let t = null; try { t = JSON.parse(readSafe(join(rep, 'audit.json'), { max: 1 << 20 }) ?? 'null')?.started_at } catch { /* none */ } return typeof t === 'string' ? t : basename(dirname(rep)) }
  if (against && !(startOf(reportOf(resolve(against))) > startOf(report))) throw new Error(`--against: ${basename(dirname(reportOf(resolve(against))))} is not newer than this run (${basename(run)}): name the run made after the fixes`)
  const oldText = readSafe(file, { max: 64 * 1024 * 1024, inside: run }), old = oldText ? JSON.parse(oldText) : null, kept = new Map((old?.rows ?? []).map((r) => [r.id, r]))
  // (O1911) the project's approved plan: a new draft takes its decisions by row id; every row is marked carried, new or
  // changed against it. Progress mode reads no project file
  const base = against ? null : readPlanFile(root)?.plan ?? null, baseRows = new Map((base?.rows ?? []).map((r) => [r.id, r]))
  const seed = (r) => { const b = !old && baseRows.get(r.id); return b ? { ...r, ...Object.fromEntries(DECIDED.map((k) => [k, b[k] ?? null])) } : r }
  // keep the agent's choices from an earlier plan; refresh every computed field
  const { have, ...sys } = suggest_sys
  const plan = { run_id: dirname(report).split('/').pop(), made_at: old?.made_at ?? new Date().toISOString(), approved: old?.approved ?? null, approved_for: old?.approved_for ?? null, approval_stale: old?.approval_stale ?? null, system: sys, dark_classes, limits,
    themes: tokens[0] ? Object.keys(tokens[0].themes) : ['light'], token_values: Object.fromEntries(tokens.map((t) => [t.name, { light: t.light, dark: t.dark, themes: t.themes }])),
    rows: rows.map((r) => seed({ ...r, group: groupOf(r) })).map((r) => { const k = kept.get(r.id); return k ? { ...r, proposed_role: k.proposed_role, role_light: k.role_light, role_dark: k.role_dark, role_themes: k.role_themes ?? null, decision: k.decision ?? r.decision, reason: k.reason ?? r.reason, accept_change: k.accept_change ?? null, ...(k.decided_alone ? { decided_alone: true } : {}) } : r }) }
  if (base) {
    markSince(plan, base)
    // a draft with nothing new or changed carries the approval: every decision in it is one the person approved
    if (!old && plan.rows.every((r) => r.since === 'carried')) Object.assign(plan, { approved: { ...base.approved, carried_from: PROJECT_PLAN }, approved_for: decisionsKey(plan.rows), approval_stale: null })
  }
  const key = decisionsKey(plan.rows)
  // (pre-release 13 audit) --against reads progress after the approved edits: a row id that comes from the live source text
  // changes with the edit, so the key changes though no decision did; progress mode never clears an approval
  // the person's yes is recorded here (approved_for); the project file gets it once the check passes
  let recorded = false
  if (!against && plan.approved && plan.approved_for && plan.approved_for !== key) clearApproval(plan)
  else if (plan.approved && !plan.approved_for) { Object.assign(plan, { approved_for: key, approval_stale: null }); recorded = !against && !fromRun }
  mkdirSync(dir, { recursive: true }); writeSafe(file, JSON.stringify(plan, null, 2) + '\n', { within: run })
  // an approval never counts while the check fails: an approved plan is always checked
  const all = check || plan.approved ? checkPlan(plan, tokens, root) : null, fails = check ? all : null, voided = Boolean(plan.approved && all.length)
  // limit: an approval recorded while the check fails is not written, and a later plan run does not write it either;
  // fixing the rows changes the decisions, which clears the approval, so the person approves again
  const projectFile = recorded && !voided ? writePlanFile(root, plan) : null
  // the plan now matches the file just written: every row carried, nothing applied
  if (projectFile) { markSince(plan, readPlanFile(root).plan); writeSafe(file, JSON.stringify(plan, null, 2) + '\n', { within: run }) }
  const prog = against ? progress(plan, reportOf(resolve(against)), project ? root : undefined) : null
  writeSafe(join(dir, 'plan.html'), renderPlan(plan, { fails, prog, voided }), { within: run })
  return { file, html: join(dir, 'plan.html'), rows: plan.rows.length, fails, prog, approved: Boolean(plan.approved) && !voided, project_file: projectFile,
    since: plan.since_approved ? { new: plan.rows.filter((r) => r.since === 'new').length, changed: plan.rows.filter((r) => r.since === 'changed').length, carried: plan.rows.filter((r) => r.since === 'carried').length, applied: plan.since_approved.applied.length } : null }
}

// check-run in its own process (it imports audit.mjs), as compare.mjs does: { ran, fails, project }
function checkRun(dir, project) {
  const r = spawnSync(process.execPath, [new URL('./check-run.mjs', import.meta.url).pathname, dir, ...(project ? ['--project', project] : []), '--json'], { encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })
  try { const j = JSON.parse(r.stdout); return { ran: true, fails: j.fails ?? [], project: j.project ?? null } } catch { return { ran: false, fails: ['check gave no result'], project: null } }
}

if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const a = process.argv.slice(2), report = a.find((x) => !x.startsWith('--') && !['--against', '--project', '--decisions'].includes(a[a.indexOf(x) - 1]))
  // a folder that is not a full run (a raw-only folder a run with --out leaves) says so, not only the usage
  if (report && !existsSync(join(reportOf(resolve(report)), 'facts/values.json'))) { console.error(`ds-audit plan: ${report} is not a run folder with a report (no report/facts/values.json). list_runs or .ui-audit/<id>/report gives one.`); process.exit(2) }
  if (!report || !existsSync(join(reportOf(resolve(report)), 'facts/values.json'))) { console.error('usage: ds-audit plan <run> [--check] [--decisions <file.json>] [--against <newer run>]   (<run>: <project>/.ui-audit/<id> or its report/)'); process.exit(2) }
  // --decisions <file.json>: a list of { id, decision, … } merged into the written plan, then the plan is checked
  if (a.includes('--decisions')) {
    runPlan(report)
    const t = readSafe(resolve(a[a.indexOf('--decisions') + 1]), { max: 16 * 1024 * 1024 })
    // a file that is not there (or not readable) is said as that, not as a bad decisions list
    if (t === null) { console.error(`plan --decisions: cannot read ${a[a.indexOf('--decisions') + 1] ?? '(no file given)'}: no such regular file of at most 16 MB`); process.exit(2) }
    try { console.log(`filled ${applyDecisions(report, JSON.parse(t ?? 'null'))} rows`) } catch (e) { console.error(`plan --decisions: ${e.message}`); process.exit(2) }
  }
  const against = a.includes('--against') ? a[a.indexOf('--against') + 1] : null, project = a.includes('--project') ? a[a.indexOf('--project') + 1] : null
  // as the MCP plan tool does: the plan's run passes check but for its evidence lines
  // (the fixes moved them), the newer run passes check in full, and both are runs of one project
  if (against) {
    if (!existsSync(join(reportOf(resolve(against)), 'facts/values.json'))) { console.error(`ds-audit plan: --against ${against} is not a run folder with a report`); process.exit(2) }
    const was = checkRun(report, project), now = checkRun(against, project)
    const bad = was.fails.filter((f) => !/^(?:evidence|html|tasks): /.test(f))
    if (!was.ran || bad.length) { console.error(`ds-audit plan: check FAILED for ${report} beyond its evidence lines, so it is no plan to measure against:\n  ${(bad.length ? bad : was.fails).slice(0, 20).join('\n  ')}`); process.exit(2) }
    if (!now.ran || now.fails.length) { console.error(`ds-audit plan: check FAILED for --against ${against}, so its places are not read:\n  ${now.fails.slice(0, 20).join('\n  ')}`); process.exit(2) }
    if (was.project !== now.project) { console.error(`ds-audit plan: --against is a run of ${now.project ?? 'no project'}, not of ${was.project ?? 'no project'}: name a newer run of the same project`); process.exit(2) }
  }
  let r
  try { r = runPlan(report, { check: a.includes('--check') || a.includes('--decisions'), against, project }) } catch (e) { console.error(`ds-audit plan: ${e.message}`); process.exit(2) }
  console.log(`Plan: ${r.file}\nPage: ${r.html}\n${r.rows} sources${r.since ? `\nSince the approved plan (${PROJECT_PLAN}): ${r.since.new} new, ${r.since.changed} changed, ${r.since.carried} carried, ${r.since.applied} applied` : ''}${r.project_file ? `\nApproval recorded in ${r.project_file}: commit it (CODEOWNERS can own it)` : ''}${r.fails ? `\ncheck: ${r.fails.length ? `FAIL (${r.fails.length})\n  ${r.fails.slice(0, 20).join('\n  ')}${r.fails.length > 20 ? `\n  … ${r.fails.length - 20} more` : ''}` : 'PASS'}` : ''}`)
  if (r.fails?.length) process.exitCode = 1
}
