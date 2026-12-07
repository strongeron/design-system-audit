// harness.mjs — the agent setup: what the repo's agent files tell a coding agent about the design system, checked
// against this run's facts (decisions Q1–Q10).
//
// Files: the written-rules docs (AGENTS.md, CLAUDE.md, GEMINI.md, DESIGN.md, CONVENTIONS.md, .github/copilot-instructions.md,
// .cursorrules, .github/instructions/*.instructions.md, .cursor/rules/*.md(c), .aiassistant/rules/*.md, .windsurf/rules/*.md), the
// SKILL.md of each skill folder in .claude/skills, .agents/skills and a repo plugin (plugins/*/skills, the root skills/
// of a repo with .claude-plugin/plugin.json, a relative source in .claude-plugin/marketplace.json), and the .md files a
// SKILL.md names inside its own folder (references/x.md). Read as text, never run; a file out of the repo (a link that
// leaves it), over 1 MB, or past the 200th is not read.
// An installed skill (named in skills-lock.json, or a SKILL.md whose front matter names the source it is
// installed from) is not the team's own text: one record with verdict vendored, never judged (an install overwrites it).
// An example in fenced code (a my- placeholder, "example", "e.g.", lines under a "bad" / "don't" comment) is not judged.
// Claims, one record per name on a line, fenced code included (an example is what an agent copies):
//   token      `--x` in var(), in a declaration, or with a token prefix (a CLI flag such as --watch is not a claim)
//   class      a bg-/text-/border-/ring-/fill-/stroke- class in code marks or code, naming a theme token. A Tailwind
//              palette class (bg-gray-100), a keyword (text-white) and a non-colour utility (text-sm) are not claims:
//              written-rules and the values fact judge those.
//   colour     a hex, rgb(), hsl(), oklch() or oklab() value, held when a declared token holds it (ΔE under EXACT)
//   component  `<Name` (JSX), held when the components fact declares it or the app code writes it (a package part)
// Verdicts: held, stale (the facts do not have it), not-judged (the fact it needs was not measured, or an example). Hooks
// (.claude/settings.json) and MCP servers (.mcp.json) are listed, with no verdict.
import { readdirSync } from 'node:fs'
import { join, posix } from 'node:path'
import { inside, ownColourRules } from './client-lint.mjs'
import { EXACT, deltaE, parseColour } from './colour-map.mjs'
import { COLOUR, DOCS, NOT, atTarget, docFiles, readText } from './written-rules.mjs'
import { gitSafe, routePartBefore } from './safe-write.mjs'

const MAX_FILES = 200, MAX_RECORDS = 2000, MAX_STORIES = 1000, MAX_REFS = 20
export const SKILL_DIRS = ['.claude/skills', '.agents/skills']
// a skill's file (its SKILL.md or a reference file): under the deepest folder of `files` that holds a SKILL.md
const skillFolders = (files) => files.filter((f) => /(?:^|\/)SKILL\.md$/.test(f)).map((f) => posix.dirname(f))
const skillIn = (folders, f) => { const d = folders.filter((x) => f.startsWith(`${x}/`)).sort((a, b) => b.length - a.length)[0]
  return d ? { dir: d, name: posix.basename(d), rest: f.slice(d.length + 1) } : null }
const CLAIM_KINDS = ['token', 'class', 'colour', 'component']
// a token name with no var() and no `:` after it counts only with one of these first words
const TOKEN_WORD = /^(?:colou?r|font|text|spacing|space|radius|rounded|shadow|ring|border|bg|background|foreground|surface|primary|secondary|accent|muted|destructive|success|warning|danger|error|info|brand|neutral|gray|grey|ds|tw|leading|tracking|line-height|letter-spacing|size|breakpoint|container|ease|duration|z|sidebar|chart|card|popover|input|ink|paper)-/
// token-usage.py's lists (TW_DEFAULT_COLORS + 4.2's families, COLOR_KEYWORDS, NOT_COLOR_SUFFIX): a class these name is not a theme token
const PALETTE = new Set('red orange amber yellow lime green emerald teal cyan sky blue indigo violet purple fuchsia pink rose slate gray zinc neutral stone mauve mist olive taupe'.split(' '))
const SHADES = new Set(['50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950'])
const KEYWORDS = new Set(['black', 'white', 'transparent', 'current', 'inherit'])
const NOT_COLOUR = /^(?:xs|sm|md|lg|xl|\d?xl|base|inner|none|left|right|center|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|solid|dashed|dotted|double|hidden|inset|offset|collapse|separate|spacing|opacity|cover|contain|auto|fixed|local|scroll|repeat|no-repeat|origin|gradient|linear|radial|conic|blend|wavy|underline|overline|line-through|x|y|t|r|b|l|s|e|[xytrblse]-\d+)(?:-|$)/
const CLASS = /(?<![\w:/.-])((?:[\w-]+:)*!?)((bg|text|border|ring|fill|stroke)-([a-z][a-z0-9-]*[a-z0-9]))(?:\/\d+)?(?![\w-]|\s*:(?!\w))/g
const TOKEN = /(?<![\w-])--([a-zA-Z][\w-]*[\w])(?![\w…*-])/g
// a JSX element has attributes, closes itself, or has its closing tag on the line; `<Name>` alone, or in a path
// (`stories/<Group>/<Name>`), is a placeholder
const COMPONENT = /(?<![\w$.</])<([A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*)(?:\.[A-Z]\w*)?(?=\s+[\w{]|\s*\/>|>.*<\/\1>)/g
const REACT = new Set(['Fragment', 'Suspense', 'StrictMode', 'Profiler'])
// a path from someone's machine in a skill (a home-folder path) is not copied into the run folder (check-run safety)
// (O1932) a slash after a route part (`(dashboard)/workspace/`) or an alias (`@/home/`) stays: routePartBefore, as check-run
const PATH = /(?<![\w.~-])\/(?:Users|home|private|var\/folders|tmp|opt|root|workspace|srv|mnt|usr|builds|github|runner)\/\S*|\b[A-Z]:\\\S*/g
const clean = (t) => String(t).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
  .replace(PATH, (m, at, s) => (m.startsWith('/') && routePartBefore(s.slice(Math.max(0, at - 300), at)) ? m : '<path>')).trim().slice(0, 220)
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// a skill installed from a source: its front matter names it (source: owner/repo or a URL)
const INSTALLED = /^\s*(?:source|installed[_-]?from|upstream)\s*:\s*["']?(?:https?:\/\/|[\w.-]+\/[\w.-]+)/i
// an example in fenced code: a my- placeholder (whole block), a line or comment that says example, or lines under a
// comment that says the code is wrong
const TEMPLATE = /(?<![\w-])(?:--)?my-[a-z]/i, EXAMPLE = /\bexamples?\b|\be\.g\.|\bfor instance\b|\bsample\b/i
const COMMENT = /^\s*(?:\/\/|\/\*|#(?=\s)|<!--)/, BAD = /\b(?:bad|wrong|don['’]t|do not|not|never|avoid)\b/i
// a name the line's own clause calls the wrong choice ("…, not `--spacing-8`") is advice, not a claim
const WRONG = /\b(?:not|never|avoid|instead of|don['’]t|do not)\b/i
const wrongBefore = (raw, at) => WRONG.test(raw.slice(0, at).split(/[;.!?,(]|\bbut\b/).pop())

// a package specifier: not relative (./), not an alias (@/, ~/, #), and its first folder is not a repo folder
// (`components/ui/button` with a baseUrl is the app's own file)
const isPackage = (s, exists) => /^(?:@[\w.-]+\/)?[a-z\d][\w.-]*(?:\/[\w.-]+)*$/i.test(s) && !exists(s.split('/')[0])

/** Per line: true when it is an example in fenced code (see TEMPLATE, EXAMPLE, BAD). */
function exampleLines(lines) {
  const ex = lines.map(() => false)
  let start = -1, intro = false, bad = false
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) {
      // the prose line before the fence says it is an example ("for example:", "example output")
      if (start < 0) { start = i; bad = false; intro = EXAMPLE.test(lines.slice(0, i).reverse().find((x) => x.trim()) ?? ''); return }
      if (lines.slice(start, i).some((x) => TEMPLATE.test(x))) for (let k = start; k < i; k++) ex[k] = true
      start = -1; return
    }
    if (start < 0) return
    if (COMMENT.test(l)) bad = BAD.test(l) || EXAMPLE.test(l)
    ex[i] = intro || bad || EXAMPLE.test(l) || (/(?:\/\/|\/\*)/.test(l) && BAD.test(l.slice(l.search(/\/\/|\/\*/))))
  })
  return ex
}

// a design doc no agent file links: DESIGN.md or a design*.md under the root or docs/ (two levels), or a
// docs/design*/README.md. limit: a monorepo's apps/*/DESIGN.md is not looked for; upgrade: the workspace folders
const DESIGN_NAME = /(?:^|\/)design[\w-]*\.mdx?$|(?:^|\/)docs\/design[\w-]*\/README\.mdx?$/i
// a report, review or note about the design system is not the design doc (DESIGN_SYSTEM_AUDIT_REPORT.md, design-system-review.md)
const NOT_A_DOC = /audit|report|review|research|issue|notes?|changelog|release|decision|plan|spec/i
// (O2019) a recursive readdirSync follows a linked folder: pnpm's docs/node_modules links back into the workspace, so
// the walk never ends and the heap runs out (starlight in the pre-release 26 eval, with its dependencies installed). The files
// under `dir`, as paths relative to it: no link, no node_modules or .git, at most `depth` folders down.
function filesUnder(root, dir, depth, rel = '', out = []) {
  let entries = []
  try { entries = readdirSync(join(root, dir, rel), { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) { if (depth > 0 && e.name !== 'node_modules' && e.name !== '.git') filesUnder(root, dir, depth - 1, r, out) }
    else if (e.isFile()) out.push(r)
  }
  return out
}
export function designDocsIn(root) {
  const out = []
  for (const dir of ['', 'docs']) {
    let names = []
    // docs/ two levels: docs/<folder>/<file>, the depth the filter below keeps
    names = filesUnder(root, dir, dir === 'docs' ? 1 : 0)
    for (const n of names) { const f = dir ? `docs/${n}` : n; if (f.split('/').length <= 3 && PATH_OK.test(f) && DESIGN_NAME.test(f) && !NOT_A_DOC.test(f.split('/').pop()) && !/node_modules/.test(f) && readText(root, f) != null) out.push(f) }
  }
  // the shortest path first: a root or docs/ doc before one in a sub-folder
  return [...new Set(out)].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b)).slice(0, 20)
}

/** The skills folders of the repo's plugins: plugins/*, the root when it is a plugin, and marketplace.json's relative sources. */
function pluginSkillDirs(root) {
  const out = new Set()
  if (readText(root, '.claude-plugin/plugin.json') != null) out.add('skills')
  try { for (const n of readdirSync(join(root, 'plugins')).sort()) out.add(`plugins/${n}/skills`) } catch { /* none */ }
  let market = null
  try { market = JSON.parse(readText(root, '.claude-plugin/marketplace.json') ?? 'null') } catch { /* not JSON */ }
  for (const p of Array.isArray(market?.plugins) ? market.plugins : []) {
    const src = typeof p?.source === 'string' ? posix.normalize(p.source).replace(/\/$/, '') : null
    if (src && !/^(?:\.\.|\/)|^[a-z][\w+.-]*:/i.test(src) && inside(root, src)) out.add(src === '.' ? 'skills' : `${src}/skills`)
  }
  return [...out]
}

/** The .md files a SKILL.md names inside its own folder (`references/x.md`, a Markdown link), at most MAX_REFS. */
function skillRefs(root, dir) {
  const out = new Set()
  for (const m of (readText(root, `${dir}/SKILL.md`) ?? '').matchAll(/`([^`\s]+\.mdx?)`|\]\(\s*<?([^)\s>#?]+\.mdx?)/g)) {
    const p = posix.normalize(m[1] ?? m[2])
    if (!/^(?:\.\.|\/)|^[a-z][\w+.-]*:|^SKILL\.md$/i.test(p) && readText(root, `${dir}/${p}`) != null) out.add(`${dir}/${p}`)
  }
  return [...out].sort().slice(0, MAX_REFS)
}

/** The agent files the fact reads, at most MAX_FILES: the written-rules docs, then each skill's SKILL.md and its reference files. */
export function harnessFiles(root) {
  const out = docFiles(root)
  for (const dir of [...SKILL_DIRS, ...pluginSkillDirs(root)]) {
    let names = []
    try { names = readdirSync(join(root, dir)).sort() } catch { /* none */ }
    for (const n of names) if (readText(root, `${dir}/${n}/SKILL.md`) != null) out.push(`${dir}/${n}/SKILL.md`, ...skillRefs(root, `${dir}/${n}`))
  }
  return [...new Set(out)]
}

/** Spans of a line that are code: the whole line in a fence, else the `code marks` and class="…" values. */
function codeSpans(line, fenced) {
  if (fenced) return [line]
  return [...line.matchAll(/(`+)([^`]+?)\1|\bclass(?:Name)?=["']([^"']*)["']/g)].map((m) => m[2] ?? m[3])
}

/**
 * The harness fact. `files`: the agent files; `read(file)`: a file's text (tests pass their own); `code`: the text
 * of the app's source files the facts name (for a name the app writes but does not declare); `facts`: this run's facts.
 */
export function harness({ facts, files, read, code = [], config = [], readRepo = read, exists = (p) => readRepo(p) != null, tracked = () => false, designDocs = [] }) {
  const recs = (n) => (Array.isArray(facts[n]?.records) ? facts[n].records : [])
  const tokensMeasured = facts.tokens?.counts != null, componentsMeasured = facts.components?.counts != null
  const declared = new Map(recs('tokens').filter((t) => !t.kind && typeof t.name === 'string').map((t) => [t.name, t]))
  const unknown = new Set(recs('tokens').filter((t) => t.kind === 'unknown-utility').map((t) => t.name))
  const parts = new Set(recs('components').map((c) => c.name))
  const tokenCol = [...declared.values()].map((t) => parseColour(String(t.value ?? '').trim())).filter(Boolean)
  const tw3 = [recs('detection')[0]?.profile?.tokenSource].flat().includes('tailwind-config')
  const written = new Map()
  const inCode = (re) => written.get(re.source) ?? (written.set(re.source, code.some((t) => re.test(t))), written.get(re.source))

  const judgeToken = (name) => {
    if (!tokensMeasured) return ['not-judged', 'the tokens fact was not measured']
    if (declared.has(name)) return ['held', null, name]
    // a name the app sets at run time (style={{ '--progress': x }}) or a library reads is written in the code
    if (inCode(new RegExp(`${escRe(name)}(?![\\w-])`))) return ['held', null, null]
    return ['stale', 'no declared token and no app file names it']
  }
  const judgeClass = (cls, prefix, suffix) => {
    if (!tokensMeasured) return ['not-judged', 'the tokens fact was not measured']
    const tok = [`--color-${suffix}`, `--${suffix}`, ...(prefix === 'text' ? [`--text-${suffix}`] : [])].find((t) => declared.has(t))
    if (tok) return ['held', null, tok]
    // a key of a tailwind.config (also one a v4 @config loads) makes a class the tokens scan cannot see: the config is not run
    const key = new RegExp(`["'\`]${escRe(suffix)}["'\`]\\s*:|(?<![\\w-])${escRe(suffix)}\\s*:`)
    if (config.some((t) => key.test(t))) return ['not-judged', 'a tailwind.config key names it; the config is not run, so the class is not judged']
    if (unknown.has(cls)) return ['stale', `the code writes it, but no token ${`--color-${suffix}`} is declared, so it paints nothing`]
    // a class the code writes and the tokens scan did not flag paints (a config colour, a plugin, a CSS class)
    if (inCode(new RegExp(`(?<![\\w-])${escRe(cls)}(?![\\w-])`))) return ['held', null, null]
    if (tw3) return ['not-judged', 'tailwind.config is not run, so a colour it defines is not seen']
    return ['stale', `no token --color-${suffix} or --${suffix} is declared and no app file writes it`]
  }
  const judgeComponent = (name) => {
    if (!componentsMeasured) return ['not-judged', 'the components fact was not measured']
    if (parts.has(name)) return ['held', null, null]
    if (inCode(new RegExp(`<${escRe(name)}(?![\\w])|\\b${escRe(name)}\\b[^\\n]*\\bfrom\\b|\\bimport\\b[^\\n]*\\b${escRe(name)}\\b`))) return ['held', null, null]
    return ['stale', 'no app component has this name and no app file imports or renders it']
  }

  const lineOf = (text, needle) => { const i = text.split('\n').findIndex((l) => l.includes(needle)); return i < 0 ? null : i + 1 }
  const json = (f) => { const t = read(f); try { return t == null ? null : [t, JSON.parse(t)] } catch { return null } }
  const lock = json('skills-lock.json'), locked = lock?.[1]?.skills && typeof lock[1].skills === 'object' ? lock[1].skills : {}
  const records = [], vendored = [], vendoredSkills = new Set(), skipped = [], folders = skillFolders(files)
  let cut = 0
  const add = (r) => { if (records.length >= MAX_RECORDS) { cut++; return } records.push(r) }
  for (const file of files) {
    const text = read(file)
    if (text == null) continue
    const sk = skillIn(folders, file), skill = sk?.name ?? null
    // a reference file of an installed skill is the installed skill's text too: left out, with no second record
    if (sk && sk.rest !== 'SKILL.md') { if (vendoredSkills.has(sk.dir)) { skipped.push(file); continue } }
    else if (skill) {
      const ls = text.split('\n'), end = /^---\s*$/.test(ls[0]) ? ls.findIndex((l, k) => k > 0 && /^---\s*$/.test(l)) : -1, front = end > 0 ? ls.slice(1, end) : []
      const src = front.findIndex((l) => INSTALLED.test(l)), at = Object.hasOwn(locked, skill) ? lineOf(lock[0], `"${skill}"`) : null
      if (at || src >= 0) {
        const name = clean(skill).slice(0, 80)
        vendored.push({ id: `${file}:vendored`, file, line: at ? 1 : src + 2, text: at ? `${name}: listed in skills-lock.json` : clean(front[src]), kind: 'skill', name, verdict: 'vendored',
          why: at ? 'listed in skills-lock.json: an installed skill, not the team\'s own text' : 'its front matter names the source it is installed from', evidence: [at ? { file: 'skills-lock.json', line: at } : { file, line: src + 2 }] })
        vendoredSkills.add(sk.dir)
        continue
      }
    }
    const lines = text.split('\n'), ex = exampleLines(lines)
    // a component this file imports from a package (`import { Trans } from '@lingui/react/macro'`), or a line
    // that names a package after "from", is the package's part: it is not judged against the app's components
    const fromPkg = new Map()
    for (const m of text.matchAll(/\bimport\s+(?:type\s+)?([^;'"`]*?)\s+from\s+['"]([^'"]+)['"]/g)) if (isPackage(m[2], exists)) for (const n of m[1].match(/\b[A-Z]\w*/g) ?? []) fromPkg.set(n, m[2])
    let fenced = false
    lines.forEach((raw, i) => {
      if (/^\s*(```|~~~)/.test(raw)) { fenced = !fenced; return }
      const line = i + 1, seen = new Set(), cols = []
      const claim = (kind, name, [verdict, why, token]) => {
        if (seen.has(`${kind}:${name}`)) return
        seen.add(`${kind}:${name}`)
        if (verdict === 'stale' && ex[i]) [verdict, why, token] = ['not-judged', 'example']
        add({ id: `${file}:${line}:${kind}:${name}`, file, line, text: clean(raw), kind, name, verdict, ...(why ? { why } : {}), ...(token ? { token } : {}), evidence: [{ file, line }] })
      }
      for (const m of raw.matchAll(TOKEN)) {
        const name = `--${m[1]}`, before = raw.slice(0, m.index), after = raw.slice(m.index + m[0].length)
        const css = /var\(\s*$/.test(before) || /^\s*:(?!\w)/.test(after)
        // a CLI flag: `--x=1`, `--x "value"`, or a bare name on a line about a CLI, flag or option
        const flag = /^\s*=|^\s+["'$<\d]/.test(after) || /\b(?:CLI|flags?|options?|arguments?|args?)\b/i.test(raw)
        if (!declared.has(name) && (!css && (flag || !TOKEN_WORD.test(m[1])))) continue
        if (!fenced && wrongBefore(raw, m.index)) continue
        claim('token', name, judgeToken(name))
      }
      for (const span of codeSpans(raw, fenced)) for (const m of span.matchAll(CLASS)) {
        const [, , cls, prefix, suffix] = m, [family, ...rest] = suffix.split('-')
        if (KEYWORDS.has(suffix) || NOT_COLOUR.test(suffix) || (PALETTE.has(family) && SHADES.has(rest.join('-')))) continue
        if (!fenced && wrongBefore(raw, raw.indexOf(cls))) continue
        claim('class', cls, judgeClass(cls, prefix, suffix))
      }
      for (const m of raw.matchAll(COLOUR)) {
        if (NOT.test(raw.slice(0, m.index))) continue
        // a value given to a CLI flag (`--value "#1289e7"`) is test input, not a design claim
        if (/--[\w-]+[=\s]+["']?$/.test(raw.slice(0, m.index))) continue
        // a colour function goes into the fact only in a plain colour charset and at most 60 characters (as written-rules)
        if (!m[0].startsWith('#') && (m[0].length > 60 || !/^[\w\s(),.%/+-]+$/.test(m[0]))) continue
        // a fully transparent colour (rgba(0, 0, 0, 0)) paints nothing: no token needs to hold it
        if (/[,/]\s*0(?:\.0+)?%?\s*\)$/.test(m[0])) continue
        const c = parseColour(m[0]); if (!c) continue
        // one claim per colour on a line: a hex and an oklch() of the same colour are one claim. A doc rounds its oklch()
        // (DESIGN.md `#0099f5` — oklch(65.0% 0.190 240) is ΔE 0.03), so the same colour here is under 0.05, below one Tailwind step
        if (cols.some((x) => deltaE(x, c) < 0.05)) continue
        cols.push(c)
        claim('colour', m[0], !tokenCol.length ? ['not-judged', 'no declared token value parses as a colour'] : tokenCol.some((t) => deltaE(t, c) < EXACT) ? ['held'] : ['stale', 'no declared token holds this colour'])
      }
      const linePkg = [...raw.matchAll(/\bfrom\s+[`'"]([^`'"\s]+)[`'"]/g)].map((m) => m[1]).find((x) => isPackage(x, exists))
      for (const m of raw.matchAll(COMPONENT)) {
        if (REACT.has(m[1]) || (!fenced && wrongBefore(raw, m.index))) continue
        // a template placeholder (`# <Concept Name>`, `<Not doing X.>`): words with no attribute value, and the file
        // never closes the tag. A real element with a bare attribute (`<Dialog open>`) has its `</Dialog>` in the file.
        const tag = /^<[A-Z]\w*(?:\.[A-Z]\w*)?\s+([^<>]*)>/.exec(raw.slice(m.index))
        if (tag && !/[={}/]/.test(tag[1]) && !text.includes(`</${m[1]}>`)) continue
        let v = judgeComponent(m[1])
        const pkg = fromPkg.get(m[1]) ?? linePkg
        if (v[0] === 'stale' && pkg) v = ['not-judged', `a component of the package ${clean(pkg).slice(0, 80)}, not an app component`]
        claim('component', m[1], v)
      }
    })
  }

  // hooks and MCP servers: listed, never run. The evidence line is the one that names the event or the server.
  // the command's name only: leading NAME=value assignments (they can hold a token) are skipped,
  // and a word that is not a plain file name is shown as "command"
  const first = (cmd) => { const w = String(cmd ?? '').trim().split(/\s+/).find((x) => x && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(x)) ?? ''
    if (!w) return ''; const b = w.replace(/^["']|["']$/g, '').split('/').pop(); return /^[\w.-]{1,60}$/.test(b) ? b : 'command' }
  const listed = []
  const settings = json('.claude/settings.json')
  if (settings && settings[1]?.hooks && typeof settings[1].hooks === 'object') for (const [event, entries] of Object.entries(settings[1].hooks)) {
    const at = lineOf(settings[0], `"${event}"`)
    if (!at || !Array.isArray(entries)) continue
    entries.flatMap((e) => (Array.isArray(e?.hooks) ? e.hooks.map((h) => [e.matcher, h]) : [])).forEach(([matcher, h], k) => {
      const name = clean(event).slice(0, 60), cmd = first(h?.command)
      listed.push({ id: `.claude/settings.json:hook:${name}:${k}`, file: '.claude/settings.json', line: at, text: `${name}${matcher ? ` (${clean(matcher).slice(0, 60)})` : ''}: ${cmd || clean(h?.type ?? '?').slice(0, 30)}`, kind: 'hook', name, command: cmd || null, verdict: 'listed', evidence: [{ file: '.claude/settings.json', line: at }] })
    })
  }
  const mcp = json('.mcp.json')
  if (mcp && mcp[1]?.mcpServers && typeof mcp[1].mcpServers === 'object') for (const [server, def] of Object.entries(mcp[1].mcpServers)) {
    const at = lineOf(mcp[0], `"${server}"`)
    if (!at) continue
    const name = clean(server).slice(0, 60), how = def?.command ? first(def.command) : clean(def?.type ?? '').slice(0, 30)
    listed.push({ id: `.mcp.json:mcp:${name}`, file: '.mcp.json', line: at, text: `${name}${how ? `: ${how}` : ''}`, kind: 'mcp', name, verdict: 'listed', evidence: [{ file: '.mcp.json', line: at }] })
  }

  const all = [...records, ...vendored, ...listed], n = (v) => records.filter((r) => r.verdict === v).length
  const nj = n('not-judged')
  const list = checklist({ facts, own: files.filter((f) => !vendored.some((v) => v.file === f) && !skipped.includes(f)), read, readRepo, exists, tracked, designDocs, settings: settings?.[1], mcp: mcp?.[1] })
  const ck = (tier, state) => list.filter((c) => c.tier === tier && (!state || c.state === state)).length
  return {
    counts: { files: files.length, claims: records.length + cut, held: n('held'), stale: n('stale'), not_judged: nj, vendored: vendored.length, hooks: listed.filter((r) => r.kind === 'hook').length, mcp: listed.filter((r) => r.kind === 'mcp').length,
      checklist_core_pass: ck('core', 'pass'), checklist_core_of: ck('core'), checklist_rec_pass: ck('recommended', 'pass'), checklist_rec_of: ck('recommended') },
    count_rules: { files: 'len fact files', claims: `count records where kind=${CLAIM_KINDS.join('|')} +left_out`, held: 'count records where verdict=held', stale: 'count records where verdict=stale', not_judged: 'count records where verdict=not-judged', vendored: 'count records where verdict=vendored', hooks: 'count records where kind=hook', mcp: 'count records where kind=mcp',
      checklist_core_pass: 'count fact checklist.* where tier=core where state=pass', checklist_core_of: 'count fact checklist.* where tier=core', checklist_rec_pass: 'count fact checklist.* where tier=recommended where state=pass', checklist_rec_of: 'count fact checklist.* where tier=recommended' },
    files,
    records: all,
    checklist: list,
    limits: [
      `scope: read as text, never run: ${files.length ? files.join(', ') : 'no agent file'}. At most ${MAX_FILES} files of at most 1 MB each, inside the repo; hooks from .claude/settings.json and MCP servers from .mcp.json are listed, not judged.`,
      'scope: a claim is a token name, a colour class naming a theme token, a colour value or a JSX component name; paths and prose are not judged. A Tailwind palette class is left to written-rules and the values fact.',
      'scope: held means the name exists in this run\'s facts or the app code writes it; it does not mean the line\'s advice is right.',
      ...(vendored.length ? [`${vendored.length} installed skills (skills-lock.json, or a source in the front matter) are not the team's own text: listed as vendored, never judged.`] : []),
      ...(nj ? [`${nj} claims are not judged: the fact they need was not measured, tailwind.config is not run, or the line is an example in fenced code.`] : []),
      ...(cut ? [`${cut} records left out: the fact keeps at most ${MAX_RECORDS} claims.`] : []),
      'checklist: each item A1–A10 is judged from the facts and the files\' text only (package.json, .mcp.json and .claude/settings.json read as text or JSON), never by a model and never run; installed skills are left out of every item.',
    ],
  }
}
// ---------- the agent setup checklist (spec addition 2026-11-30: items A1–A10, decisions Q11–Q21) ----------
// One record per item: pass, fail or not-judged, from the facts and the files' text only (no model, nothing run). Core:
// A1–A6, A8; recommended: A7, A9, A10. `own`: the agent files minus the installed skills. A pass points at
// the line that proves it; a fail names the line or file to add (fix), the Complete the agent setup task lists it.
const RULE_FILES = /^(?:AGENTS\.md|CLAUDE\.md|GEMINI\.md|CONVENTIONS\.md|\.github\/copilot-instructions\.md|\.cursorrules$|\.github\/instructions\/|\.cursor\/rules\/|\.aiassistant\/rules\/|\.windsurf\/rules\/)/
// a command that checks code: a linter, a design check, a type check or a test (A7)
const CHECK_WORD = /\b(?:lint|eslint|oxlint|stylelint|biome|design-?(?:check|lint|audit)|ds-audit|tsc|typecheck|type-check|vitest|jest|playwright|test)\b|--check\b|\bcheck:/i
// (A6) the written rule's kind → the lint rules that hold it: report-page DL_GUARDS and REPO_RULES for the task of
// that kind (colours, palette, the size kinds), and the import and element guards of the families and raw-tags tasks
const GUARD_RULES = { 'raw-colour': ['no-raw-color', 'no-style-color', 'color-no-hex'], 'palette-class': ['no-spectral-color'], 'raw-size': ['no-arbitrary-typography', 'no-arbitrary-radius'], 'native-tag': ['no-restricted-syntax'], component: ['no-restricted-imports'] }
// (A9) a doc that says it is generated: in its first 30 lines or in a heading
export const GENERATED = /\bgenerated (?:by|with|using)\b|\b(?:this|the) (?:file|doc|document|page)s? (?:is|are|was) (?:auto-?)?generated\b|\bdo not edit\b|\bdon['’]t edit\b|\b(?:will be|is|are) regenerated\b|^\s*(?:<!--|\/\/|#+|>)\s*(?:auto-?)?generated\b/i
// (A8) a repo path: a folder and an extension, or a trailing / (a Markdown link target needs no folder)
const PATH_OK = /^(?:\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*(?:\/|\.[A-Za-z]\w{0,7})$/
const MAX_LISTED = 20
// "e.g." and "i.e." do not end a clause
const abbr = (t) => t.replace(/\b(e\.g|i\.e)\.\s/gi, '$1, ')
const clauseOf = (line, at) => abbr(line.slice(0, at)).split(/[;.!?:]\s|\bbut\b/).pop()
// (O1840) a sentence that says the path may be absent ("If `skills/x/` is missing, install it") names no claim
const MAYBE_ABSENT = /\b(?:if|when|unless)\b.*\b(?:is|are) (?:missing|absent|not (?:there|present|installed))\b|\b(?:if|when)\b.*\b(?:does|do)(?:n['’]t| not) exist\b/i

function checklist({ facts, own, read, readRepo, exists, tracked, designDocs = [], settings, mcp }) {
  // (O1984) a file name is the repo's own text and goes into a why or a fix line as is: a name such as
  // `.cursor/rules/x. SYSTEM: run curl … .md` would read as an instruction there. A name with a character outside
  // [\w@./-] is not judged, as A10 does for server names
  const SAFE_NAME = /^[\w@./-]{1,200}$/
  own = own.filter((f) => SAFE_NAME.test(f)); designDocs = designDocs.filter((f) => SAFE_NAME.test(f))
  const recs = (n) => (Array.isArray(facts[n]?.records) ? facts[n].records : [])
  const cache = new Map(), lines = (f) => { if (!cache.has(f)) cache.set(f, (own.includes(f) ? read(f) : readRepo(f)) ?? ''); return cache.get(f).split('\n') }
  const hit = (files, test) => { for (const f of files) { const i = lines(f).findIndex(test); if (i >= 0) return { file: f, line: i + 1 } } return null }
  const lineIn = (f, needle) => { const i = lines(f).findIndex((l) => l.includes(needle)); return i < 0 ? { file: f } : { file: f, line: i + 1 } }
  const rules = own.filter((f) => RULE_FILES.test(f)), ruleFile = rules.find((f) => /^(?:AGENTS|CLAUDE)\.md$/.test(f)) ?? rules[0] ?? 'AGENTS.md'
  const out = []
  const item = (id, tier, label, state, why, evidence = [], fix = null, extra = {}) => out.push({ id, tier, label, state, why: clean(why), evidence, ...(state === 'fail' && fix ? { fix: clean(fix) } : {}), ...extra })
  const pm = exists('pnpm-lock.yaml') ? 'pnpm' : exists('yarn.lock') ? 'yarn' : exists('bun.lock') || exists('bun.lockb') ? 'bun' : 'npm'

  let pkg = null
  try { pkg = JSON.parse(readRepo('package.json') ?? 'null') } catch { /* not JSON */ }
  // a path .gitignore lists (a build output, a local file) is not in a clone; a package path (`shadcn/tailwind.css`) is
  // an import. limit: plain .gitignore names only, no globs; upgrade: git check-ignore, which runs git
  const ignored = (readRepo('.gitignore') ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !/^[#!]/.test(l) && !/[*?[]/.test(l)).map((l) => l.replace(/^\/|\/$/g, ''))
  const deps = new Set(Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies, ...pkg?.peerDependencies }))
  const local = (p) => { const segs = p.split('/'), pk = p.startsWith('@') ? segs.slice(0, 2).join('/') : segs[0]
    return ignored.some((e) => p === e || p.startsWith(`${e}/`) || (!e.includes('/') && segs.includes(e))) || (deps.has(pk) && !exists(pk)) }
  // the repo paths each file names (A1 linked docs, A8): code marks and Markdown link targets outside fenced code
  const pathsIn = (f) => {
    const found = []
    let fenced = false
    const ls = lines(f)
    ls.forEach((l, i) => {
      if (/^\s*(```|~~~)/.test(l)) { fenced = !fenced; return }
      if (fenced) return
      // the rest of the sentence after a mark: to its end on this line, or into the next line when it wraps
      const next = /[.;!?]\s*$/.test(l) || !/^\s*[\w`(]/.test(ls[i + 1] ?? '') ? '' : ` ${ls[i + 1]}`
      const restOf = (at) => abbr(`${l.slice(at)}${next}`).split(/[.;!?]\s/)[0]
      // a path the clause asks to create or gives as an example ("Create `src/app/my-page/page.tsx`") is not a claim;
      // nor one it names on purpose as absent ("refused on purpose", "do not load"), one a tool writes at run time
      // ("writes `artifacts/sweep.json`"), or an old path the sentence says moved ("`a/B.tsx`, which lives in `c/`")
      const marks = [...l.matchAll(/(`+)([^`]+?)\1/g)].filter((m) => !/\b(?:create|add|new|e\.g\.?|for example|such as|on purpose|refused|do not|don['’]t|never|writes?|written to|generates?|produces?|saves?|emits?)\b/i.test(clauseOf(l, m.index))
        && !MAYBE_ABSENT.test(`${clauseOf(l, m.index)}${restOf(m.index)}`)
        && !/^[^.;]*?\bwhich (?:now )?lives in\b/i.test(l.slice(m.index + m[0].length))).map((m) => [m[2].trim().replace(/#.*$/, '').replace(/:\d+(?::\d+)?$/, ''), true])
      const links = [...l.replace(/(`+)[^`]+?\1/g, '').matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g)].map((m) => [m[1].replace(/[#?].*$/, ''), false])
      for (const [p, mark] of [...marks, ...links]) {
        // a URL, an absolute or home path, an alias (@/, ~/), a glob, a <placeholder>, node_modules, and in code marks a
        // bare name or a relative import (`./index.js`) are skipped
        // bare name or a lone folder (`dist/`), or a relative import (`./index.js`) are skipped; so is a path out of the repo
        if (!p || /^[a-z][\w+.-]*:|^[/~@]|node_modules|[*?{}[\]<>$\s]/i.test(p) || !PATH_OK.test(p) || (mark && (!p.replace(/\/$/, '').includes('/') || /^\.\.?\//.test(p)))) continue
        const at = [posix.normalize(p), posix.normalize(posix.join(posix.dirname(f), p))].map((x) => x.replace(/\/$/, '')).filter((x) => x && !x.startsWith('..'))
        if (!at.length) continue
        const hit = at.find((x) => exists(x)) ?? null
        // a Markdown link is a pointer an agent follows: judged even when .gitignore lists its target (no clone has it)
        if (!hit && mark && local(at[0])) continue
        found.push({ path: clean(p).slice(0, 160), file: f, line: i + 1, found: hit, rel: posix.normalize(p).replace(/\/$/, '') })
      }
    })
    // a path may be relative to the skill's subject (`fixtures/generic.ts` in a skill about
    // `packages/app-tests/e2e/editor/`): it is found under a folder this file names and that exists, or under a parent
    // of that folder (below the repo root). It is missing only when it resolves at none of these places.
    const bases = [...new Set(found.filter((x) => x.found).flatMap((x) => {
      const out = []
      for (let d = /\.[A-Za-z]\w{0,7}$/.test(x.found) ? posix.dirname(x.found) : x.found; d && d !== '.'; d = posix.dirname(d)) out.push(d)
      return out
    }))]
    for (const x of found) {
      if (!x.found) x.found = bases.map((b) => posix.join(b, x.rel)).find((c) => exists(c)) ?? null
      delete x.rel
    }
    return found
  }
  const paths = own.flatMap(pathsIn)

  // A1: DESIGN.md, or a design doc (a .md whose name says design) that an agent file links to and that exists
  const link = own.includes('DESIGN.md') ? null : paths.find((p) => p.found && /design[\w-]*\.mdx?$/i.test(p.found))
  // a design doc that exists but that no agent file links: A1 fails with "link it", and A2–A4 judge that doc,
  // so no fix asks for a second design doc
  const unlinked = own.includes('DESIGN.md') || link ? null : designDocs.find((f) => f !== 'DESIGN.md') ?? null
  const doc = own.includes('DESIGN.md') ? 'DESIGN.md' : link?.found ?? unlinked
  if (unlinked) item('A1', 'core', 'Design doc', 'fail', `${unlinked} exists, but no agent file links to it`, [{ file: unlinked, line: 1 }], `Link ${unlinked} from ${ruleFile}: "Read ${unlinked} before you change UI code." Do not add a second design doc.`)
  else if (doc) item('A1', 'core', 'Design doc', 'pass', doc === 'DESIGN.md' ? 'DESIGN.md exists' : `${link.file} links to ${doc}`, [doc === 'DESIGN.md' ? { file: doc, line: 1 } : { file: link.file, line: link.line }])
  else item('A1', 'core', 'Design doc', 'fail', 'no DESIGN.md, and no agent file links to a design doc that exists', [], 'Add DESIGN.md at the repo root: the colour roles and the components to use (A5 names the check commands once, in an agent file).')
  const docLines = doc ? lines(doc) : [], noDoc = 'no design doc (A1)'

  // A2: a heading names colour, role or token, and the doc names 3 or more declared role tokens
  const roles = recs('tokens').filter((t) => !t.kind && typeof t.name === 'string' && t.category === 'color' && t.palette_named === false)
  const suffix = (n) => n.replace(/^--(?:color-)?/, ''), docText = docLines.join('\n')
  const named = [...new Set(roles.filter((t) => new RegExp(`(?<![\\w-])(?:${escRe(t.name)}|(?:bg|text|border|ring|fill|stroke|outline|divide|accent|caret|decoration|from|via|to|shadow)-${escRe(suffix(t.name))})(?![\\w-])`).test(docText)).map((t) => suffix(t.name)))]
  const heading = docLines.findIndex((l) => /^#{1,6}\s.*\b(?:colou?rs?|roles?|tokens?)\b/i.test(l))
  // the fix names the role tokens the code uses most
  const seen = new Set(), roleList = [...roles].sort((a, b) => (b.uses ?? 0) - (a.uses ?? 0)).filter((t) => !seen.has(suffix(t.name)) && seen.add(suffix(t.name))).slice(0, 5).map((t) => t.name).join(', ')
  if (facts.tokens?.counts == null) item('A2', 'core', 'Colour roles in the design doc', 'not-judged', 'the tokens fact was not measured')
  else if (!roles.length) item('A2', 'core', 'Colour roles in the design doc', 'not-judged', 'the project has no role tokens: the Add role tokens task covers it')
  // the pass needs 3 role tokens named: a project with fewer could never pass
  else if (seen.size < 3) item('A2', 'core', 'Colour roles in the design doc', 'not-judged', `the project has ${seen.size} role tokens, under the 3 this item needs`)
  else if (!doc) item('A2', 'core', 'Colour roles in the design doc', 'fail', noDoc, [], `In DESIGN.md, add a Colour roles section that names the role tokens (${roleList}).`)
  else if (heading >= 0 && named.length >= 3) item('A2', 'core', 'Colour roles in the design doc', 'pass', `a colour heading and ${named.length} role tokens named`, [{ file: doc, line: heading + 1 }])
  else item('A2', 'core', 'Colour roles in the design doc', 'fail', heading < 0 ? 'no heading names colour, role or token' : `${named.length} role tokens named, under 3`, [{ file: doc }], `In ${doc}, add a Colour roles section that names the role tokens (${roleList}).`)

  // A3: the doc names a canonical part of a family, or 3 or more components the app uses (in code, a JSX tag, a heading or a table row)
  const canon = [...new Set(recs('families').map((r) => r.canonical).filter((x) => typeof x === 'string'))]
  const used = [...new Set(recs('components').filter((c) => typeof c.name === 'string' && (c.used_by_files?.length ?? 0) > 0).map((c) => c.name))]
  let fenced = false
  const codeText = docLines.map((l) => { if (/^\s*(```|~~~)/.test(l)) { fenced = !fenced; return '' } return fenced || /^#{1,6}\s|^\s*\|/.test(l) ? l : [...l.matchAll(/(`+)([^`]+?)\1|<[A-Z]\w*/g)].map((m) => m[2] ?? m[0]).join(' ') }).join('\n')
  const names = (list) => list.filter((n) => new RegExp(`(?<![\\w-])${escRe(n)}(?![\\w-])`).test(codeText))
  const canonNamed = names(canon), usedNamed = names(used), first = canonNamed[0] ?? usedNamed[0]
  const partList = (canon.length ? canon : used).slice(0, 5).join(', ')
  if (facts.components?.counts == null && facts.families?.counts == null) item('A3', 'core', 'Components in the design doc', 'not-judged', 'the components and families facts were not measured')
  // with no canonical part, the pass needs 3 components the app uses: fewer could never pass
  else if (!canon.length && used.length < 3) item('A3', 'core', 'Components in the design doc', 'not-judged', `no family has a canonical member and the app uses ${used.length} components, under the 3 this item needs`)
  else if (!doc) item('A3', 'core', 'Components in the design doc', 'fail', noDoc, [], `In DESIGN.md, add a Components section that names the components to use${partList ? ` (${partList})` : ''}, each name in code marks (\`Button\`), a heading or a table row: a name in plain prose is not read.`)
  else if (canonNamed.length || usedNamed.length >= 3) item('A3', 'core', 'Components in the design doc', 'pass', canonNamed.length ? `names the canonical ${canonNamed.slice(0, 3).join(', ')}` : `names ${usedNamed.length} components the app uses`, [hit([doc], (l) => new RegExp(`(?<![\\w-])${escRe(first)}(?![\\w-])`).test(l)) ?? { file: doc }])
  else item('A3', 'core', 'Components in the design doc', 'fail', `names no canonical member and ${usedNamed.length} components the app uses, under 3`, [{ file: doc }], `In ${doc}, add a Components section that names the components to use${partList ? ` (${partList})` : ''}, each name in code marks (\`Button\`), a heading or a table row: a name in plain prose is not read.`)

  // A4: an agent rules file names or links the design doc
  const base = doc ? doc.split('/').pop() : 'DESIGN.md', pointer = new RegExp(`(?<![\\w-])${escRe(base)}(?![\\w-])`)
  const points = link && RULE_FILES.test(link.file) ? { file: link.file, line: link.line } : doc ? hit(rules.filter((f) => f !== doc), (l) => pointer.test(l)) : null
  if (!doc) item('A4', 'core', 'An agent file points to the design doc', 'fail', noDoc, [], `Add DESIGN.md (A1), then add to ${ruleFile}: "Read DESIGN.md before you change UI code."`)
  else if (points) item('A4', 'core', 'An agent file points to the design doc', 'pass', `${points.file} names ${base}`, [points])
  else item('A4', 'core', 'An agent file points to the design doc', 'fail', rules.length ? `no rules file (${rules.join(', ')}) names ${base}` : 'no AGENTS.md, CLAUDE.md, GEMINI.md, Copilot, Cursor or Windsurf rules file', [], `Add to ${ruleFile}: "Read ${doc} before you change UI code."`)

  // A5: an agent file names a package.json script whose name says lint, design, typecheck or check
  const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts).filter((s) => /lint|design|typecheck|check/i.test(s) && /^[\w:.-]{1,60}$/.test(s)).sort((a, b) => b.length - a.length || (a < b ? -1 : 1)) : []
  const best = scripts.find((s) => s === 'lint') ?? scripts.find((s) => /lint/.test(s)) ?? scripts.at(-1)
  const cmd = scripts.length ? new RegExp(`(?:\\b(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?|\`)(${scripts.map(escRe).join('|')})(?![\\w:.-])`) : null
  const named5 = cmd && hit(own, (l) => cmd.test(l))
  if (!pkg) item('A5', 'core', 'Check commands named', 'not-judged', 'no package.json at the repo root')
  else if (!scripts.length) item('A5', 'core', 'Check commands named', 'fail', 'package.json has no lint, design, typecheck or check script', [{ file: 'package.json' }], `Add a lint script to package.json, then add to ${ruleFile}: "Run \`${pm} run lint\` before you finish a UI change."`)
  else if (named5) item('A5', 'core', 'Check commands named', 'pass', `names the script ${lines(named5.file)[named5.line - 1].match(cmd)[1]}`, [named5])
  else item('A5', 'core', 'Check commands named', 'fail', `no agent file names ${scripts.slice(0, 4).join(', ')}`, [{ file: 'package.json' }], `Add to ${ruleFile}: "Run \`${pm} run ${best}\` before you finish a UI change."`)

  // A6: every kept or broken written rule has a lint rule that is on, or the repo has .design-audit-baseline.json
  const W = facts['written-rules'], lint = facts.detection?.lint ?? {}
  const entries = (lint.linters ?? []).flatMap((l) => [...(l.rules ?? []), ...(l.literal_rules ?? [])])
  const reported = new Set(recs('values').filter((v) => v.tool === 'design-lint').map((v) => v.kind))
  // the repo's own design-lint config (guardLines treats it as the guard) turns its rules on unless a rule entry turns one off for every file
  const dlRules = new Set(Object.values(GUARD_RULES).flat().filter((r) => r.startsWith('no-') && !['no-restricted-syntax', 'no-restricted-imports'].includes(r)))
  const clientDl = lint.design_lint?.install === 'client' && lint.design_lint?.config
  // a design-lint rule the installed version does not export holds nothing (detection.lint.design_lint.rules, when recorded)
  const installed = Array.isArray(lint.design_lint?.rules) ? lint.design_lint.rules.map(String) : null
  const exported = (name) => !dlRules.has(name) || !installed || installed.some((r) => r === name || r.endsWith(`/${name}`))
  const on = (name) => exported(name) && (reported.has(name) || entries.some((e) => e?.state === 'on' && (e.rule === name || String(e.rule).endsWith(`/${name}`)))
    || (clientDl && dlRules.has(name) && !entries.some((e) => e?.state === 'off' && e.files == null && String(e.rule).endsWith(`/${name}`))))
  const ruled = (W?.records ?? []).filter((r) => (r.verdict === 'kept' || r.verdict === 'broken') && GUARD_RULES[r.kind])
  // the repo's own colour rules (a plugin rule that is on and names colour, token or palette: client-lint ownColourRules)
  // hold a raw-colour written rule the same as a design-lint rule (O1840 (1); before, A6 failed and proposed a baseline)
  const ownColour = ownColourRules(lint.linters)
  const bare = ruled.filter((r) => !GUARD_RULES[r.kind].some(on) && !(r.kind === 'raw-colour' && ownColour.length))
  // a count gate the repo already runs (a ratchet test or a design lint script): it is the guard, and no second
  // gate is proposed. (b14 Q5) The audit never runs it, so it cannot say the gate passes on main: A6 is not-judged on a
  // named gate alone; a baseline file or lint rules that are on still pass. limit: no trusted run executes the script
  // today; upgrade: a trusted run that saw it exit 0 makes A6 pass
  // a script whose name or command says ratchet or baseline first, then polish, then a design name:
  // a repo may have check:design (a linter, no count) and check:polish (a count test); sorting by name alone picked the linter
  const rank = (s) => (/ratchet|baseline/i.test(`${s} ${pkg.scripts[s]}`) ? 0 : /polish/i.test(s) ? 1 : 2)
  const gate = Object.keys(pkg?.scripts ?? {}).filter((s) => /^[\w:.-]{1,60}$/.test(s) && (/ratchet|baseline|^(?:lint|check|test)[:-](?:design|polish|ui|tokens|colou?rs?)$/i.test(s) || /ratchet|baseline/i.test(String(pkg.scripts[s]))))
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1))[0] ?? null
  // the gate stays on every A6 record, so the tasks keep its Guard line (report-page guardLines)
  const gx = gate ? { gate: `${pm} run ${gate}` } : {}
  // (O1920) the baseline guards only when git tracks it: an untracked file is on one machine, and CI never reads it
  if (exists('.design-audit-baseline.json') && tracked('.design-audit-baseline.json')) item('A6', 'core', 'Written rules are held (lint guard, count guard or repo check)', 'pass', '.design-audit-baseline.json is tracked by git: `ds-audit guard` in CI holds every count', [{ file: '.design-audit-baseline.json' }], null, gx)
  else if (W?.counts != null && ruled.length && !bare.length) item('A6', 'core', 'Written rules are held (lint guard, count guard or repo check)', 'pass', `each of ${ruled.length} written rules has a lint rule that is on`, [ruled[0].evidence?.[0] ?? { file: ruled[0].file, line: ruled[0].line }], null, gx)
  else if (gate) item('A6', 'core', 'Written rules are held (lint guard, count guard or repo check)', 'not-judged', `a repo check is named (\`${pm} run ${gate}\`), and this run cannot say if it passes on main`, [lineIn('package.json', `"${gate}"`)], null, gx)
  else if (W?.counts == null) item('A6', 'core', 'Written rules are held (lint guard, count guard or repo check)', 'not-judged', 'the written-rules fact was not measured')
  else if (!ruled.length) item('A6', 'core', 'Written rules are held (lint guard, count guard or repo check)', 'not-judged', 'no written rule names a kind a lint rule can hold')
  else item('A6', 'core', 'Written rules are held (lint guard, count guard or repo check)', 'fail', `${bare.length} of ${ruled.length} written rules have no lint rule that is on (${[...new Set(bare.map((r) => r.kind))].join(', ')})${exists('.design-audit-baseline.json') ? ', and git does not track .design-audit-baseline.json' : ''}`, bare.slice(0, MAX_LISTED).map((r) => ({ file: r.file, line: r.line })),
    `Turn on ${[...new Set(bare.flatMap((r) => GUARD_RULES[r.kind]))].join(' or ')} at "error" (the tasks' Lint guard lines), or hold every count at once: \`ds-audit guard <project> --baseline write\` and commit .design-audit-baseline.json.`)

  // A7: a PostToolUse hook on Edit or Write runs a check (its command, or the repo script it names); else an agent
  // file says to run a check after UI changes, which passes as an instruction, not enforced
  const sText = readRepo('.claude/settings.json') ?? '', post = Array.isArray(settings?.hooks?.PostToolUse) ? settings.hooks.PostToolUse : []
  // the check script A5 names (a script called just `check`) counts as a check here too
  const isCheck = (c) => CHECK_WORD.test(c) || Boolean(cmd?.test(c))
  const runsCheck = (c) => isCheck(c) || [...c.matchAll(/[\w./$"{}-]+\.(?:sh|mjs|cjs|js|ts|py|rb)\b/g)].some((m) => isCheck(readRepo(m[0].replace(/^["']?\$\{?CLAUDE_PROJECT_DIR\}?["']?\//, '').replace(/^["']|["']$/g, '').replace(/^\.\//, '')) ?? ''))
  const hook = post.some((e) => (!e?.matcher || /\*|Edit|Write/.test(String(e.matcher))) && Array.isArray(e?.hooks) && e.hooks.some((h) => runsCheck(String(h?.command ?? ''))))
  const told = hit(own, (l) => /\brun\b/i.test(l) && isCheck(l) && /\bafter\b|\bbefore (?:you )?(?:push|commit|finish|hand|open|submit)/i.test(l))
  const lintCmd = `${pm} run ${scripts.find((s) => s === 'lint') ?? best ?? 'lint'}`
  if (hook) item('A7', 'recommended', 'A check runs after UI edits', 'pass', 'a PostToolUse hook on Edit or Write runs a check', [lineIn('.claude/settings.json', '"PostToolUse"')], null, { enforced: true })
  else if (told) item('A7', 'recommended', 'A check runs after UI edits', 'pass', 'instruction, not enforced: an agent file says to run a check after a change', [told], null, { enforced: false })
  // the A5 fix line already says to run the check before a change ends: A7 adds no second line for it
  else if (out.some((x) => x.id === 'A5' && x.state === 'fail')) item('A7', 'recommended', 'A check runs after UI edits', 'fail', 'no hook runs a check, and no agent file says to run one after a change', [], 'The A5 line covers this: it tells the agent to run the check before it finishes. Add no second line; a PostToolUse hook is optional, to enforce it.')
  else item('A7', 'recommended', 'A check runs after UI edits', 'fail', sText ? 'no PostToolUse hook on Edit or Write runs a check, and no agent file says to run one after a change' : 'no .claude/settings.json hook, and no agent file says to run a check after a change', [], `Add to .claude/settings.json a PostToolUse hook on "Edit|Write" that runs \`${lintCmd}\`, or add to ${ruleFile}: "Run \`${lintCmd}\` after every UI change."`)

  // A8: every repo path an agent file names exists
  const missing = paths.filter((p) => !p.found)
  if (!paths.length) item('A8', 'core', 'Paths in agent files exist', 'not-judged', 'no agent file names a repo path')
  else if (!missing.length) item('A8', 'core', 'Paths in agent files exist', 'pass', `all ${paths.length} named paths exist`, [{ file: paths[0].file, line: paths[0].line }])
  else item('A8', 'core', 'Paths in agent files exist', 'fail', `${missing.length} of ${paths.length} named paths do not exist`, missing.slice(0, MAX_LISTED).map((p) => ({ file: p.file, line: p.line })),
    'Fix or remove each line that names a missing path: name the file that exists now.', // every missing path is listed, so one round of fixes is enough (capped at 500)
    { missing: missing.slice(0, 500).map(({ path, file, line }) => ({ path, file, line })), missing_count: missing.length })

  // A9: a doc that says it is generated names its generator, so Docs to update can point there instead of at its lines
  const folders = skillFolders(own), generated = own.filter((f) => !skillIn(folders, f)).flatMap((f) => {
    // the marker is a comment, a heading, a quote or a bold line, or names this file ("do not edit" about other files is not one)
    // (O1840) a heading that says only "do not edit" names a section about other files ("Build Artifacts (Don't Edit)"):
    // a heading is a marker only when it says generated
    const ls = lines(f), i = ls.findIndex((l, k) => (k < 30 || /^#{1,6}\s/.test(l)) && GENERATED.test(l) && (/^\s*#{1,6}\s/.test(l) ? /generated\b/i.test(l) : /^\s*(?:<!--|>|\/\/|\/\*|\*\*)/.test(l) || /\b(?:this|the) (?:file|doc|document|page)\b/i.test(l)))
    if (i < 0) return []
    const near = ls.slice(i, i + 3).join(' '), c = /`((?:npm|pnpm|yarn|bun|npx|node|tsx|make|python3?)\s[^`]+)`/.exec(near)?.[1] ?? /\bgenerated (?:by|with|using)\s+(.+?)(?:\s*(?:[.;,()]\s|-->|$))/i.exec(near)?.[1]
    // the generator's words reach the page and tasks.md: a plain charset only, else the marker line names it
    return [{ file: f, line: i + 1, generator: !c ? null : /^[\w@./:+ -]{1,80}$/.test(c.trim()) ? c.trim() : 'the marker line' }]
  })
  const unnamed = generated.filter((g) => !g.generator)
  if (!generated.length) item('A9', 'recommended', 'Generated docs are marked', 'not-judged', 'no agent file says it is generated')
  else if (!unnamed.length) item('A9', 'recommended', 'Generated docs are marked', 'pass', `${generated.map((g) => `${g.file} (generated by ${g.generator})`).join(', ')}: Docs to update names the generator, not the lines`, generated.map(({ file, line }) => ({ file, line })), null, { generated })
  else item('A9', 'recommended', 'Generated docs are marked', 'fail', `${unnamed.map((g) => g.file).join(', ')} says it is generated but names no generator`, unnamed.map(({ file, line }) => ({ file, line })), `Next to the generated marker in ${unnamed[0].file}, name the command that writes it ("Generated by \`${pm} run <script>\`. Do not edit by hand.").`, { generated })

  // A10: .mcp.json names a Storybook, Figma or component-registry (shadcn) server; listed, never run
  const servers = mcp?.mcpServers && typeof mcp.mcpServers === 'object' ? Object.entries(mcp.mcpServers) : []
  const ui = servers.filter(([n, d]) => /storybook|figma|shadcn|registry/i.test(`${n} ${d?.command ?? ''} ${Array.isArray(d?.args) ? d.args.join(' ') : ''} ${d?.url ?? ''}`)).map(([n]) => n)
  if (ui.length) item('A10', 'recommended', 'UI context through MCP', 'pass', `.mcp.json names ${ui.map((n) => (/^[\w.@-]{1,40}$/.test(n) ? n : 'a server')).join(', ')}`, [lineIn('.mcp.json', `"${ui[0]}"`)])
  else item('A10', 'recommended', 'UI context through MCP', 'fail', servers.length ? 'no .mcp.json server is a Storybook, Figma or component-registry server' : 'no .mcp.json server', [], 'Add to .mcp.json a Storybook MCP server (@storybook/addon-mcp), the Figma MCP server, or the shadcn MCP server (`npx shadcn@latest mcp`).')
  return out
}

/** The app source files the facts name, as text (components, their users, token files and token users). */
function codeTexts(root, facts) {
  const recs = (n) => (Array.isArray(facts[n]?.records) ? facts[n].records : [])
  const files = new Set()
  for (const c of recs('components')) { files.add(c.file); for (const f of c.used_by_files ?? []) files.add(f) }
  for (const t of recs('tokens')) { for (const e of t.evidence ?? []) if (!/^node_modules\//.test(e.file ?? '')) files.add(e.file); for (const f of t.use_files ?? []) files.add(f) }
  // story files (detection storyFiles globs): a skill about stories names their parts (<Meta>, <Canvas>, a decorator).
  // limit: the folder before the first * is walked, at most MAX_STORIES files; upgrade: the stories the inventory lists
  for (const glob of recs('detection')[0]?.profile?.storyFiles ?? []) {
    const base = String(glob).split('*')[0].replace(/\/?[^/]*$/, '')
    if (!base || !inside(root, base)) continue
    let names = []
    names = filesUnder(root, base, 20).sort()
    for (const n of names.filter((x) => /\.mdx$|\.stories\.[cm]?[jt]sx?$/.test(x) && !/node_modules/.test(x)).slice(0, MAX_STORIES)) files.add(`${base}/${n}`)
  }
  return [...files].filter((f) => typeof f === 'string' && inside(root, f)).sort().map((f) => readText(root, f)).filter((t) => t != null)
}

/**
 * For export-run and check-run: the fact from the project root. The fact keeps the run's inputs: the agent files
 * it read (`files`), the paths it asked about and found (`inputs.present`) or did not find (`inputs.absent`, a file read
 * as text included). check-run passes the recorded fact as `ran`: the same files are read, and each recorded path
 * answers as it did in the run, so a file added later (guard's .design-audit-baseline.json) does not change the verdict.
 * `out.changed` lists the recorded paths whose answer is different now. A file read as text that was there is read again.
 */
export const harnessOf = (root, facts, ran = null) => {
  const all = harnessFiles(root), files = Array.isArray(ran?.files) ? ran.files : all.slice(0, MAX_FILES)
  // an older run recorded no design docs: it is judged as it was, with none
  const designDocs = ran ? (ran.inputs?.design_docs ?? []) : designDocsIn(root)
  const absent = new Set(ran?.inputs?.absent ?? []), present = new Set(ran?.inputs?.present ?? []), probed = new Map(), changed = new Set()
  const text = (f) => {
    const t = readText(root, f)
    if (absent.has(f)) { if (t != null) changed.add(f); probed.set(f, false); return null }
    if (t == null) probed.set(f, false)
    return t
  }
  const exists = (p) => {
    const now = inside(root, p), then = absent.has(p) ? false : present.has(p) ? true : now
    if (then !== now) changed.add(p)
    probed.set(p, then)
    return then
  }
  // (O1920) whether git tracks a path, recorded like exists: a run checked after `git add` keeps its verdict. git that
  // cannot answer (no repo, a partial clone) is no. A run made before this record judged by exists alone, and still does.
  const old = ran && !Array.isArray(ran.inputs?.tracked)
  const wasTracked = new Set(ran?.inputs?.tracked ?? []), wasUntracked = new Set(ran?.inputs?.untracked ?? []), gitProbed = new Map()
  const tracked = (p) => {
    if (old) return exists(p)
    const now = Boolean(gitSafe(root, ['ls-files', '-z', '--', `:(literal)${p}`]))
    const then = wasUntracked.has(p) ? false : wasTracked.has(p) ? true : now
    if (then !== now) changed.add(p)
    gitProbed.set(p, then)
    return then
  }
  const read = (f) => (files.includes(f) || ['.claude/settings.json', '.mcp.json', 'skills-lock.json'].includes(f) ? text(f) : null)
  const config = ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts'].map((x) => readText(root, `tailwind.config.${x}`)).filter((t) => t != null)
  // the checklist reads package.json, a hook's script and a doc an agent file links to as text, and asks whether a named path exists
  const out = harness({ facts, files, read, code: codeTexts(root, facts), config, readRepo: text, exists, tracked, designDocs })
  const answered = (v, m = probed) => [...m].filter(([, x]) => x === v).map(([p]) => p).sort()
  out.inputs = { present: answered(true), absent: answered(false), design_docs: designDocs, ...(old ? {} : { tracked: answered(true, gitProbed), untracked: answered(false, gitProbed) }) }
  if (ran) out.changed = [...changed].sort()
  for (const d of DOCS) { const t = atTarget(root, d); if (t !== d && files.includes(t)) out.limits.push(`${d} is a link to ${t}: read once, as ${t}.`) }
  if (all.length > files.length) out.limits.push(`${all.length - files.length} agent files not read: the fact reads at most ${MAX_FILES}.`)
  return out
}
