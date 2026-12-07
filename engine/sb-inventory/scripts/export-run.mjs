// export-run.mjs — the scan's facts in the reference layout, with file:line evidence on every record.
//
//   node export-run.mjs <project> [--out <dir>]     default <project>/.storybook/run/, overwritten each run
//
// A pure mapping: it reads the reports the layers already wrote under <project>/.storybook/ and runs no layer.
// A record is written only when its report gives a file and a line for it; the others are counted in that fact's
// `limits` ("N records left out: …"). A value a report did not measure stays null. Writes facts/<name>.json,
// run.json, summary.json and judgements.json.
import { iconSvg } from './icon-svg.mjs'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HARD_CODED_COLOUR, ROLE_RULE, STOCK, VALUES, roleTokens, signals } from './grades.mjs'
import { stackReason } from './design-lint-run.mjs'
const CONTRAST_TOOL = await import('./contrast-run.mjs').then((m) => m.CONTRAST_TOOL, () => null) // null: a build without contrast
const NO_CONTRAST = () => !CONTRAST_TOOL || process.env.SBW_NO_CONTRAST === '1'
import { allowedBy, clientLint, inside } from './client-lint.mjs'
import { families } from './families.mjs'
import { writtenRulesOf } from './written-rules.mjs'
import { statesOf } from './states.mjs'
import { harnessOf } from './harness.mjs'
import { renderRun } from './render-run.mjs'
import { copyPrecision } from './precision.mjs'
import { ownUnused, trackedTexts } from './unused-code.mjs'
/**  Why unused exports and types are not measured. Knip that ran and gave no report is said as a failure, with
 * its error and the fix, never as "without Knip" (unused-code.mjs writes that reason as "knip <v> did not give a report: …"). */
export function knipGap(reason) {
  const failed = /^knip \S+ did not give a report: (.*)$/s.exec(reason ?? '')
  if (!failed) return `Unused exports and types are not measured without Knip: ${reason ?? 'no reason given'}.`
  const fix = /native binding|Cannot find module|ERR_MODULE_NOT_FOUND/i.test(failed[1])
    ? 'Knip could not load a package it needs: run the project\'s install so node_modules is complete inside the project (a node_modules that links outside the project fails this way), then run the audit again with --with-knip'
    : 'fix the error above in the project, then run the audit again with --with-knip'
  return `Knip ran and failed, so unused exports and types are not measured: ${failed[1].replace(/\.$/, '')}. Fix: ${fix}.`
}
import { readSafe, writeSafe } from './safe-write.mjs'
import { applyKeeps, applyPlanKeeps } from './keep.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
// the Design Panel's CSS reader, beside this file in an export (sb-health/scripts), in the addon in the repo
const CSS = await import('./css.mjs').catch(() => import('../addons/sb-tokens/css.mjs'))
// the Workbench settings reader: not shipped in the Design System Audit, so the settings are {} there
const { workbenchSettings } = await import('../addons/sb-tokens/workbench-settings.mjs').catch(() => import('./workbench-settings.mjs')).catch(() => ({ workbenchSettings: () => ({}) }))
const REPORTS = ['project-inventory.json', 'component-usage.json', 'design-system-health.json', 'flows.json', 'app-graph.json', 'component-pages.json']
// The run folder is shared with us; a client's absolute paths name their user and folders, so none is written.
// A root is a path (written as <project>) or [path, label], such as [out, '<out>']: the output folder or the plugin can
// sit outside both the project and the home folder (/tmp), and its path names the machine as much as the project's does.
export function scrubPaths(text, ...given) {
  const real = (r) => { try { return realpathSync(r) } catch { return r } }
  const roots = given.flatMap((g) => { const [r, label] = Array.isArray(g) ? g : [g, '<project>']; return [[resolve(r), label], [real(r), label]] })
    .sort((a, b) => b[0].length - a[0].length)
  for (const [r, label] of roots) text = text.split(r).join(label)
  return homedir() && homedir() !== '/' ? text.split(homedir()).join('~') : text
}
const RENDERED = ['rendered-a11y', 'rendered-components', 'rendered-icons', 'rendered-stories', 'rendered-values']

// a planted link or device at a fact name is not read
const read = (path) => { try { return JSON.parse(readSafe(path, { max: 256 << 20 })) } catch { return null } }
const plural = (n) => `${n} record${n === 1 ? '' : 's'} left out`
/** "src/a.css:12" → { file, line }; no line → null. */
export const at = (s) => { const m = /^(.+):(\d+)$/.exec(s ?? ''); return m && +m[2] > 0 ? { file: m[1], line: +m[2] } : null }
/**
 * One evidence item: `{file, line}` with an integer line ≥ 1, or, for a fact about a whole file or a package entry,
 * `{file, text}` with no line, where `text` names what in the file the fact is about. A line that is there but not
 * a line (0, '', a string) fails: a bad line is never read as "no line", and no line is ever made up.
 */
const isEvidence = (e) => typeof e?.file === 'string' && e.file !== '' &&
  (Number.isInteger(e.line) && e.line > 0 || (e.line === undefined && typeof e.text === 'string' && e.text.trim() !== ''))

/**
 * The evidence rule: a record is kept only when it has evidence and every item passes `isEvidence`.
 * Returns the kept records and the limits line for the rest ("N records left out: <why>"), or no line.
 */
// the value a raw-size finding names: `(max-h-[90vh])`, `(maxWidth: "calc(…)")`, or a CSS rule's `{ height: 50svh }`
const sizeText = (r) => r.value ?? /\((.*)\) — /.exec(r.message ?? '')?.[1] ?? /\{([^{}]*)\}\s*$/.exec(r.message ?? '')?.[1] ?? ''
// b14 fix-sizes: the rule holds for every scale kind; `translate-x-[-50%]` (a centring) is a %, so it is out too
const SCALE_KINDS = new Set(['raw-size', 'raw-radius', 'raw-offset', 'raw-spacing', 'raw-type'])
const NOT_FIXED_SIZE = /\d(?:[dsl]?v(?:h|w|i|b|min|max)|cq(?:h|w|i|b|min|max)|%)(?![a-z])|(?:^|[^\w-])(?:calc|min|max|clamp)\(/

export function withEvidence(records, why) {
  const kept = records.filter((r) => r.evidence?.length && r.evidence.every(isEvidence))
  const left = records.length - kept.length
  return { records: kept, limits: left ? [`${plural(left)}: ${why}`] : [] }
}

/** A fact whose report gives no line yet: no record, the measured counts, and how many records it leaves out. */
const noLines = (n, why) => (n ? [`${plural(n)}: ${why}`] : [])
const missing = (report) => ({ counts: null, records: [], limits: [`not measured: .storybook/${report} is missing`] })
const len = (x) => (x == null ? null : Array.isArray(x) ? x.length : Object.keys(x).length)
const sum = (xs) => xs.reduce((n, x) => n + x, 0)
// a profile field is one value or a list of them (tokenSource: 'css' or ['css', 'kit-theme']); len() of a string counts its letters
const items = (x) => (x == null ? null : [x].flat().length)

/**
 * The config files the profile (file_scope.py detect_profile) and the inventory read, each with what is read from it.
 * A file that is not there is not evidence. limit: the list mirrors the reads in file_scope.py and
 * inventory-project.sh by hand; a new read there needs a line here.
 */
const CONFIG_READS = [
  [/^package\.json$/, 'dependencies and devDependencies (libraries, profile.router), main, exports and workspaces'],
  [/^components\.json$/, 'aliases.ui (profile.kit) and its presence (libraries.shadcn)'],
  [/^tailwind\.config\.(t|j|mj|cj)s$/, 'theme (profile.tokenSource tailwind-config)'],
  [/^next\.config\.(js|mjs|ts|cjs)$/, 'its presence (profile.router next-app)'],
  [/^adonisrc\.ts$/, 'its presence (profile.router inertia-adonis)'],
  [/^Gemfile$/, 'gem inertia_rails (profile.router inertia-rails)'],
]
const SB_READS = [
  [/^main\.(t|j|mj|cj)s$/, 'stories globs (profile.storyFiles)'],
  [/^workbench\.json$/, 'profile overrides'],
]
export function configEvidence(root, scanRoots = []) {
  const ls = (d) => { try { return readdirSync(join(root, d)).sort() } catch { return [] } }
  const pick = (dir, reads) => ls(dir).flatMap((f) => reads.filter(([re]) => re.test(f)).map(([, text]) => ({ file: dir ? `${dir}/${f}` : f, text })))
  // each scan root's nearest package.json and components.json, as inventory-project.sh `nearest` reads them
  // (excalidraw: radix from packages/excalidraw/package.json; linkwarden: shadcn from apps/web/components.json)
  const nearest = (f) => scanRoots.flatMap((r) => {
    for (let d = r.replace(/^\.\//, ''); d && d !== '.' && d !== '/'; d = dirname(d)) if (existsSync(join(root, d, f))) return [`${d}/${f}`]
    return []
  })
  const own = [...new Set([...nearest('package.json'), ...nearest('components.json')])].sort()
    .map((file) => ({ file, text: CONFIG_READS.find(([re]) => re.test(basename(file)))[1] }))
  // SBW_AUDIT=1 (the Design System Audit): Storybook Workbench settings are out of scope, so workbench.json is no config read
  const sbReads = process.env.SBW_AUDIT === '1' ? SB_READS.filter(([re]) => !re.test('workbench.json')) : SB_READS
  return [...pick('', CONFIG_READS).map((e) => e.file === 'Gemfile' ? gemfile(root, e) : e), ...own, ...pick('.storybook', sbReads)]
}
// a Gemfile was cited as "gem inertia_rails" even when it has no such gem (mastodon, g7). Say what the read found.
function gemfile(root, e) {
  const lines = (readSafe(join(root, e.file), { inside: root }) ?? '').split('\n') // a Gemfile linked to /dev/zero is not read
  const i = lines.findIndex((l) => /^\s*gem\s+['"]inertia_rails['"]/.test(l))
  return i < 0 ? { ...e, text: 'read for gem inertia_rails; none (profile.router is not inertia-rails)' } : { ...e, line: i + 1 }
}

/**
 * The colour counts of the tokens fact, and each colour record's dark_value, set in place. palette_named (it
 * replaces step_named) is token-usage.py is_palette_named, as the inventory wrote it: measured text, a CSS named colour or a
 * Tailwind family word with a step or only shade words. A colour record that is not palette-named is a role token. dark_value (role tokens only): the token, or the token its alias_of chain names, has a declaration in a
 * dark scope, read as text from the CSS files that declare it with the Design Panel's reader and darkSelectors (server.mjs).
 */
function colourFacts(root, records) {
  const colour = records.filter((r) => r.category === 'color')
  const limits = colour.length ? ['colour_tokens counts records of category color: token-usage.py gives it from the name and the resolved value, so a token whose value is not a colour may be in it (an alpha factor such as --border-alpha: 1).'] : []
  if (colour.some((r) => typeof r.palette_named !== 'boolean')) {
    for (const r of colour) delete r.palette_named
    return { themes: null, counts: { colour_tokens: colour.length, palette_named: null, no_dark_value: null }, limits: [...limits, 'palette_named and no_dark_value are not measured: project-inventory.json gives no paletteNamed for its colour tokens (an older inventory).'] }
  }
  const css = (r) => [...new Set(r.evidence.map((e) => e.file).filter((f) => /\.(css|scss|pcss)$/.test(f)))]
  const audit = process.env.SBW_AUDIT === '1', sel = workbenchSettings(root).figma?.darkSelectors
  // each declaration's theme: a dark scope is dark; [data-theme=x], [data-mode=x], .theme-x, .x-theme name theme x;
  // the rest is light. theme_values keeps the value text per theme, so a plan can show and require every theme.
  // limit: a theme class with another name (.ocean) reads as light; add it to workbench.json figma.darkSelectors or name it .theme-ocean
  const dark = new Map(), themed = new Map()
  const themeOf = (d) => { if (d.scope !== 'light') return 'dark'
    const m = /^\s*(?::root|html|body)?\s*(?:\[data-(?:theme|mode)=["']?([\w-]+)["']?\]|\.theme-([\w-]+)|\.([\w-]+)-theme)\s*$/.exec(d.selector ?? '')
    const t = m && (m[1] ?? m[2] ?? m[3]); return t && t !== 'light' ? t : null }
  for (const f of new Set(colour.flatMap(css))) {
    let text
    if ((text = readSafe(join(root, f), { inside: root })) === null) continue
    for (const d of CSS.declarations(text, sel ?? undefined)) { const t = themeOf(d); if (!t) continue
      if (t === 'dark') dark.set(d.name, true); (themed.get(d.name) ?? themed.set(d.name, {}).get(d.name))[t] = d.value }
  }
  const alias = new Map(records.map((r) => [r.name, r.alias_of]))
  const hasDark = (name, seen = new Set()) => dark.has(name) || (!!alias.get(name) && !seen.has(name) && hasDark(alias.get(name), seen.add(name)))
  let outside = 0
  for (const r of colour) if (!r.palette_named) { r.dark_value = css(r).length ? hasDark(r.name) : null; if (r.dark_value === null) outside++; if (themed.has(r.name)) r.theme_values = themed.get(r.name) }
  return { themes: ['light', ...new Set(colour.flatMap((r) => Object.keys(themed.get(r.name) ?? {})))],
    counts: { colour_tokens: colour.length, palette_named: colour.filter((r) => r.palette_named).length, no_dark_value: colour.filter((r) => r.dark_value === false).length },
    limits: [...limits,
      'palette_named reads the name only, against two published lists (CSS named colours, Tailwind 4 palette families). A custom family word (--charcoal-300, --sand-1, --color-brand-500) is on neither, so such a token counts as not palette-named, a role token, and role_tokens leans to present.',
      `no_dark_value counts role tokens with no declaration in a dark scope (.dark, [data-theme=dark], prefers-color-scheme: dark${audit ? '' : ', or workbench.json figma.darkSelectors'}), on the token or on the token its alias_of names. A token that reads another through color-mix() is not followed, and a project with no dark theme counts every role token.`,
      ...(outside ? [`${outside} role tokens are declared outside a CSS file (a style object in a .tsx), so dark_value is null and no_dark_value does not count them.`] : [])],
  }
}

function facts({ inventory: inv, usage, health, flows, pages: cp, appGraph, root, keep = null, plan = null }) {
  const invLimits = inv?.limits ?? []
  const usageLimits = usage?.meta?.limits ?? []
  const out = {}
  // the client's own lint system, read as text; a later step compares values with it
  const cl = clientLint(root, { scanRoots: inv?.profile?.scanRoots ?? [], health })

  if (!inv) out.detection = missing('project-inventory.json')
  else {
    const kept = withEvidence([{
      profile: inv.profile ?? null, libraries: inv.libraries ?? null, design_system: inv.designSystem ?? null,
      evidence: [...configEvidence(root, inv.profile?.scanRoots ?? []), ...cl.evidence],
    }], 'no config file the profile reads (package.json, components.json, .storybook/main.*) is in the project')
    out.detection = {
      counts: { token_sources: items(inv.profile?.tokenSource), scan_roots: items(inv.profile?.scanRoots), config_files: kept.records[0]?.evidence.length ?? 0,
        linters: cl.lint.linters.length, lint_suppressions: cl.lint.suppressions.length, lint_ignores: cl.lint.ignores.length },
      records: kept.records,
      count_rules: { token_sources: 'count project-inventory.json profile.tokenSource.*', scan_roots: 'count project-inventory.json profile.scanRoots.*', config_files: 'sum len records evidence',
        linters: 'len fact lint.linters', lint_suppressions: 'len fact lint.suppressions', lint_ignores: 'len fact lint.ignores' },
      limits: ['tsconfig is no evidence here: file_scope.py and inventory-project.sh do not read it (an alias folder is found by existence, _alias_path).', ...cl.limits, ...kept.limits],
      lint: cl.lint,
    }
  }

  const declared = usage?.declared ?? {}
  const idOf = (name) => `${declared[name] ?? ''}#${name}`
  if (!inv || !usage) out.components = missing(!inv ? 'project-inventory.json' : 'component-usage.json')
  else {
    // evidence: the line that declares the part (component-usage.json declaredAt); an .astro, .svelte or .vue part is its whole file
    const recs = Object.entries(declared).map(([name, file]) => {
      const u = usage.components?.[name], line = usage.declaredAt?.[name] ?? null
      const evidence = line ? [{ file, line }] : /\.(astro|svelte|vue)$/.test(file) ? [{ file, text: basename(file) }] : []
      return { id: idOf(name), name, file, line, in_ui_dir: /(^|\/)ui\//.test(file), call_sites: u?.callSites ?? 0, value_uses: u?.valueUses ?? (usage.meta?.parser ? 0 : null), used_by_files: u?.files ?? [], evidence }
    })
    // a part a second file declares again (component-usage.json localParts, keyed file#Name): its own record
    for (const [id, u] of Object.entries(usage.localParts ?? {})) {
      recs.push({ id, name: u.name, file: u.file, line: u.line ?? null, in_ui_dir: /(^|\/)ui\//.test(u.file), call_sites: u.callSites ?? 0, value_uses: u.valueUses ?? (usage.meta?.parser ? 0 : null), used_by_files: u.files ?? [], evidence: u.line ? [{ file: u.file, line: u.line }] : [] })
    }
    // on the TypeScript path the regex clause is not true, and render-issues reads "regex path" as a setup step
    const kept = withEvidence(recs, usage.meta?.parser ? 'component-usage.json found no line that declares them (a name taken from a file name or an export list with no declaring statement)'
      : 'component-usage.json found no line that declares them (a name taken from a file name or an export list with no declaring statement; a file the regex path read with no match)')
    out.components = {
      counts: { files: inv.components?.totalFiles ?? null, real: inv.components?.realCount ?? null, dead: inv.components?.deadCount ?? null, vendor: inv.components?.vendorCount ?? null, declared: len(usage.declared), used: usage.meta?.componentsUsed ?? null, declarations: recs.length },
      // declared and used count component names; a name two files declare is one name and two records (declarations)
      count_rules: { files: 'project-inventory.json components.totalFiles', real: 'project-inventory.json components.realCount', dead: 'project-inventory.json components.deadCount', vendor: 'project-inventory.json components.vendorCount', declared: 'len component-usage.json declared', used: 'component-usage.json meta.componentsUsed', declarations: 'len records +left_out' },
      records: kept.records,
      limits: [...invLimits.filter((l) => /^A component/.test(l)), ...kept.limits],
    }
  }

  if (!cp) out.graph = missing('component-pages.json')
  else {
    // evidence: in each file that renders the part, the line of the import that brings it in; build-component-pages.py
    // adds importLines for the edges the usage scan does not link (an aliased default import, an import(), a component map).
    // A parent is a declared component or a page: a name made from a hook's file (UseTimeSync) or a constant is no parent, and is counted.
    const pageNames = new Set(Object.keys(cp.pageFiles ?? {}).map((f) => cp.fileIndex?.[f]?.component).filter(Boolean))
    const isParent = (p) => p in declared || pageNames.has(p)
    let notParents = 0
    // A node is a part in its file (`file#Name`, component-pages.json nodes), so two parts of one name stay two, and
    // its parents and children are nodes too. An older report has only the name-keyed components, read below.
    // With the checker graph (component-pages.json tsGraph), a node's evidence is each use's own line (nodes[*].uses: the
    // tag, the import() or the map entry that names it), beside the import lines of the files the checker does not read.
    // A page's or a Next layout's own part is mounted by the router, not by an import: its file is its evidence (`mount`).
    const recs = cp.nodes ? Object.entries(cp.nodes).map(([id, n]) => ({
      id, name: n.name, file: n.file, rendered: !!(n.usedByFiles?.length || Object.keys(n.importLines ?? {}).length || n.uses?.length || n.mount),
      pages: n.pages ?? [], parents: n.parents ?? [], children: n.children ?? [],
      // reach through a value or a helper (a registry, a component map, a `viewFor` handle): not tag-written, so apart
      pages_via_value: n.pagesViaValue ?? [], children_via_value: n.childrenViaValue ?? [],
      imported_by: Object.keys(n.importLines ?? {}), used_by_files: n.usedByFiles ?? [],
      ...(n.uses ? { uses: n.uses, same_file: !!n.sameFile } : {}), ...(n.entries ? { entries: n.entries } : {}), ...(n.mount ? { mount: n.mount } : {}),
      evidence: [...(n.mount ? [{ file: n.file, text: n.mount }] : []), ...Object.entries(n.importLines ?? {}).map(([file, line]) => ({ file, line })),
        // a library entry's `export * from` names a part with no line of its own: {file, text}, as a whole-file fact
        ...[...new Map((n.uses ?? []).map((u) => [`${u.file}\n${u.line ?? u.text}`, u.line != null ? { file: u.file, line: u.line } : { file: u.file, text: u.text }])).values()]],
    })) : Object.entries(cp.components ?? {}).map(([name, c]) => {
      notParents += (c.parents ?? []).filter((p) => !isParent(p)).length
      const u = usage?.components?.[name], imports = { ...(c.importLines ?? {}), ...(u?.imports ?? {}) }
      return {
        id: idOf(name), name, file: declared[name] ?? null, rendered: !!u || !!c.importLines,
        pages: (c.pages ?? []).map((p) => p.file ?? p.path ?? null), parents: (c.parents ?? []).filter(isParent), children: c.children ?? [],
        imported_by: Object.keys(imports), used_by_files: u?.files ?? [],
        evidence: Object.entries(imports).map(([file, line]) => ({ file, line })),
      }
    })
    const unrendered = withEvidence(recs.filter((r) => !r.rendered), cp.tsGraph ? 'no app file renders or names them (the checker found no use)' : 'no app file renders them, so no import line links them to a page or a parent')
    const rendered = withEvidence(recs.filter((r) => r.rendered), 'component-usage.json has no import line for them and build-component-pages.py found none (rendered only in their own file, an import() it could not resolve, or an old report with no imports)')
    // D5: a part .storybook/workbench.json declares is no measured record: it has no evidence and sits apart, counted apart
    const declaredParts = (cp.declared ?? []).map((d) => ({ id: d.id, name: d.name, file: d.file, pages: d.page ? [d.page] : [], reason: d.reason ?? null, declared: true, source: 'declared' }))
    out.graph = {
      counts: { components: len(cp.nodes ?? cp.components), page_files: len(cp.pageFiles), files: len(cp.fileIndex),
        same_file: cp.tsGraph ? rendered.records.filter((r) => r.same_file).length : null, declared: declaredParts.length },
      count_rules: { components: `len component-pages.json ${cp.nodes ? 'nodes' : 'components'}`, page_files: 'len component-pages.json pageFiles', files: 'len component-pages.json fileIndex', same_file: 'count records where same_file=true', declared: 'len fact declared' },
      declared: declaredParts,
      records: rendered.records.map(({ rendered: _, ...r }) => r),
      limits: [...(cp.limits ?? []), ...rendered.limits, ...unrendered.limits,
        ...(notParents ? [`${notParents} parent names left out: neither a declared component nor a page (a name made from a file that declares no component, such as a hook's file)`] : [])],
    }
  }

  if (!flows) out.pages = missing('flows.json')
  else {
    // the navigation edges written in each file (flows.json edges carry file and line)
    const edgesIn = {}
    // a computed href that fits a route keeps its expression in `computed` (extract-flows.sh)
    for (const e of flows.edges ?? []) if (e.file && Number.isInteger(e.line) && e.line > 0) (edgesIn[e.file] ??= []).push({ to: e.to ?? null, kind: e.kind ?? null, file: e.file, line: e.line, ...(e.computed ? { computed: e.computed } : {}) })
    // A code route (a <Route> tag, a nanostores route map) is declared in the router file, but its page is the component
    // it names: app-graph.json resolves that file (node.page), so the route's file is the page and graph.json's
    // node.pages reach it. The declaration line stays in route_file, route_line and the evidence.
    const pageOf = new Map((appGraph?.nodes ?? []).filter((n) => n.page).map((n) => [n.id, n.page]))
    const pageFor = (r) => (r.line != null && !('pageFile' in r) && typeof r.path === 'string' ? pageOf.get(r.path.split(/[?#]/)[0].replace(/\/+$/, '') || '/') : null)
    const routes = Object.entries(flows.routes ?? {}).flatMap(([router, rs]) => rs.map((r, _, __, page = pageFor(r)) => page ? ({
      router, path: r.path, name: r.name ?? null, file: page, line: null, route_file: r.file, route_line: r.line,
      evidence: [{ file: r.file, line: r.line }, { file: page, text: `the page ${r.path} renders (app-graph.json)` }],
      links: edgesIn[page] ?? [],
    }) : ({
      router, path: r.path, name: r.name ?? null, file: r.file, line: r.line ?? null,
      // a backend lister's route (rails, adonis) names its Inertia page and the handler line that renders it
      ...('pageFile' in r ? { page: r.page ?? null, page_file: r.pageFile ?? null } : {}),
      // a route read from code keeps its line; a file route is the whole file, so its evidence names the route, not a
      // line; an AdonisJS route is start/routes.ts and "<METHOD> <pattern>" (T2)
      evidence: [r.line != null ? { file: r.file, line: r.line } : { file: r.file, text: r.text ?? r.path },
        // the handler line, unless it is the route's own line (`inertia :x` in routes.rb names its page there)
        ...(r.pageFrom && !(r.pageFrom.file === r.file && r.pageFrom.line === r.line) ? [{ file: r.pageFrom.file, line: r.pageFrom.line }] : [])],
      // a code route's file is the router config, not the page, so its edges are no page's links: null. A backend
      // route's links are the edges written in its page file.
      links: 'pageFile' in r ? (r.pageFile ? edgesIn[r.pageFile] ?? [] : null) : r.line != null ? null : edgesIn[r.file] ?? [],
    })))
    const kept = withEvidence(routes, 'flows.json gives no file, or a line that is not a line, for them')
    // every nav edge (each flows.json edges call site) is listed with its source screens, its target and its
    // file:line, or is unresolved with the reason, so nav_edges = listed + unresolved. The source screens come from
    // app-graph.json (flows-to-app-graph.mjs walks the imports up to the pages that render the file).
    // limit: a call site is matched by its "file:line" in app-graph edges.via; two edges on one line share sources.
    const drawn = {}, why = {}
    for (const g of appGraph?.edges ?? []) for (const v of g.via ?? []) (drawn[v] ??= { to: g.to, from: new Set() }).from.add(g.from)
    for (const u of appGraph?.unresolvedEdges ?? []) why[`${u.file}:${u.line}`] ??= u.reason
    const navEdges = [], unresolved = []
    for (const e of flows.edges ?? []) {
      const site = `${e.file}:${e.line}`, hit = drawn[site], extra = { kind: e.kind ?? null, ...(e.computed ? { computed: e.computed } : {}) }
      const evidence = [{ file: e.file, line: e.line }]
      if (!(typeof e.file === 'string' && e.file && Number.isInteger(e.line) && e.line > 0)) unresolved.push({ file: e.file ?? null, line: e.line ?? null, href: e.to ?? null, ...extra, reason: 'flows.json gives no file and line for it' })
      else if (hit) navEdges.push({ from: [...hit.from].sort(), to: hit.to, href: e.to ?? null, ...extra, file: e.file, line: e.line, evidence })
      else unresolved.push({ file: e.file, line: e.line, href: e.to ?? null, ...extra, evidence,
        reason: why[site] ?? (!appGraph ? 'app-graph.json is missing, so no source screen is measured' : appGraph.edges == null ? 'app-graph.json measured no edges (see its limits), so no source screen'
          : 'app-graph.json neither draws nor lists this call site (written by an older build)') })
    }
    // a request handler is no page a user sees; it is counted apart, each with its file and route as evidence
    const eps = withEvidence((flows.endpoints ?? []).map((e) => ({
      router: e.router ?? null, path: e.path, file: e.file, ...(e.verb ? { verb: e.verb } : {}),
      evidence: [e.line != null ? { file: e.file, line: e.line } : { file: e.file, text: e.text ?? e.path }],
    })), 'flows.json gives no file for them')
    // extract-flows.sh's under-extraction alarm: navigation call sites no edge pass read, so edgeCount is a lower
    // bound. An unmeasured count is null, never the number that was read (the listed and unresolved edges stay).
    const under = flows.underExtraction
    out.pages = {
      counts: { routes: flows.routeCount ?? null, endpoints: flows.endpointCount ?? null, page_files: len(cp?.pageFiles), nav_edges: under ? null : flows.edgeCount ?? null, nav_edges_listed: navEdges.length, nav_edges_unresolved: unresolved.length, unresolved_edges: len(flows.unresolvedEdges),
        // a GET route from a backend lister whose page could not be read: neither a page nor an endpoint
        ...('unresolvedRoutes' in flows ? { unresolved_routes: len(flows.unresolvedRoutes) } : {}) },
      count_rules: { routes: 'flows.json routeCount', endpoints: 'flows.json endpointCount', page_files: 'len component-pages.json pageFiles', nav_edges: 'flows.json edgeCount', nav_edges_listed: 'len fact nav_edges', nav_edges_unresolved: 'len fact unresolved', unresolved_edges: 'len flows.json unresolvedEdges', unresolved_routes: 'len flows.json unresolvedRoutes' },
      endpoints: eps.records,
      nav_edges: navEdges, unresolved,
      records: kept.records,
      limits: [...(under ? [`nav_edges not measured: extract-flows.sh found ${under.uncaptured} navigation-shaped call site(s) that no edge pass captured (${under.routes} routes, ${under.edges} edges read), so the app navigates in a way it does not read yet; the edges it read (nav_edges_listed + nav_edges_unresolved) are a lower bound. The call sites are in flows.json underExtraction.sites.`] : []),
        ...(flows.limits ?? []).filter((l) => !/^profile\./.test(l)), ...(cp?.limits ?? []).filter((l) => !/^graph:/.test(l)), ...kept.limits, ...eps.limits,
        ...(flows.routes && flows.endpointCount === undefined ? ['endpoints not measured: flows.json was written before endpoints were counted apart; rerun sb-flows.'] : []),
        ...(flows.routes ? ['links: on a file route, the navigation edges written in the page file itself; an edge in a component the page renders, or in a layout, is not in the links of a page: it is in nav_edges with its source screens, or in unresolved with the reason. A route read from code has links null: its file is the router config, not the page. A route from the backend lister (Rails, AdonisJS) lists the edges written in its page file.'] : [])],
    }
  }

  if (!usage) { out.props = missing('component-usage.json'); out['raw-tags'] = missing('component-usage.json') } else {
    const comps = Object.values(usage.components ?? {})
    // evidence: the line of each prop's name in the part's own props type (component-usage.json declaredProps)
    const propRecs = [...Object.entries(usage.components ?? {}), ...Object.entries(usage.localParts ?? {})].map(([key, c]) => {
      const name = c.name ?? key, decl = c.declaredProps ?? null, file = c.file ?? declared[name] ?? null
      const props = Object.entries(decl ?? {}).map(([p, line]) => ({ name: p, line, passed: c.props?.[p]?.count ?? 0, values: c.props?.[p]?.values ?? {} }))
      return {
        id: c.name ? key : idOf(name), name, file, props,
        passed_but_not_own_declared: decl ? Object.keys(c.props ?? {}).filter((p) => !(p in decl)).sort() : null,
        // an installed library part (component-usage.json vendored, the components fact's vendor rule): its props no call
        // site passes are listed apart in vendored_unused, never counted
        declared_but_unused: c.vendored ? [] : c.declaredButUnused ?? [],
        ...(c.vendored ? { vendored: true, vendored_unused: c.declaredButUnused ?? [] } : {}),
        // declared, named by no call site, while a site spreads props or the part is used as a value: may be passed
        declared_but_unknown: c.declaredButUnknown ?? null,
        // passed by a story or a test only: used, but not by the app; not counted. null: an older report
        declared_story_only: c.declaredStoryOnly ?? null,
        ...(c.storyFiles?.length ? { story_files: c.storyFiles } : {}),
        evidence: file ? props.map((p) => ({ file, line: p.line })) : [],
      }
    })
    const keptProps = withEvidence(propRecs, usage.meta?.parser ? 'no props type with a prop is written in the part\'s own file (imported, untyped or empty): the parser does not follow an imported props type'
      : 'no props type with a prop is written in the part\'s own file (imported, untyped or empty), or the regex path ran (declaredProps is null)')
    // the declared props of a .svelte or .vue part are not read (tier 3): when every part is one, props are not
    // measured (null, never a zero); when some are, the run says how many parts it left out
    // (O1893) the usage step reads them now: meta.sfcPropsUnread counts the parts whose props form it does not read, and its
    // own limits line names them. A report with no such count read none.
    const sfcFiles = Object.values(declared).filter((f) => /\.(svelte|vue)$/.test(f))
    const sfcRead = usage.meta?.sfcPropsUnread != null, sfcUnread = sfcRead ? usage.meta.sfcPropsUnread : sfcFiles.length
    const sfcOnly = sfcFiles.length > 0 && sfcFiles.length === len(declared) && sfcUnread === sfcFiles.length
    const sfcStack = [...new Set(sfcFiles.map((f) => (f.endsWith('.vue') ? 'Vue' : 'Svelte')))].sort().join(' and ')
    const sfcLimit = !sfcFiles.length ? [] : sfcRead ? (sfcOnly ? [`props not measured: every part is a .svelte or .vue file, and none declares its props in a form the audit reads.`] : []) : sfcOnly
      ? [`props not measured: ${sfcStack} files are not read for props (every part is a .svelte or .vue file, and their declared props are not read yet).`]
      : [`props not measured for ${sfcFiles.length} ${sfcStack} parts: ${sfcStack} files are not read for props, so the counts hold the .tsx, .jsx and .astro parts only.`]
    out.props = {
      counts: sfcOnly ? { components_scanned: null, components_used: null, props_passed: null, declared_but_unused: null, story_only: null, vendored_unused: null } : { components_scanned: usage.meta?.componentsScanned ?? null, components_used: usage.meta?.componentsUsed ?? null, props_passed: sum(comps.map((c) => len(c.props) ?? 0)), declared_but_unused: sum(keptProps.records.map((r) => r.declared_but_unused.length)), story_only: sum(keptProps.records.map((r) => r.declared_story_only?.length ?? 0)), vendored_unused: sum(keptProps.records.map((r) => r.vendored_unused?.length ?? 0)) },
      count_rules: { components_scanned: 'component-usage.json meta.componentsScanned', components_used: 'component-usage.json meta.componentsUsed', props_passed: 'sum len component-usage.json components.*.props', declared_but_unused: 'sum len records declared_but_unused', story_only: 'sum len records declared_story_only', vendored_unused: 'sum len records vendored_unused' },
      records: sfcOnly ? [] : keptProps.records,
      limits: [...sfcLimit, ...usageLimits.filter((l) => !/rawTags/.test(l)), ...(sfcOnly ? [] : keptProps.limits)],
    }
    const tags = usage.rawTags
    // evidence: the line of each use (component-usage.json rawTags[tag].lines)
    const tagRecs = Object.entries(tags ?? {}).map(([tag, t]) => ({
      tag, parts: t.parts ?? [], uses: t.uses ?? null, files: t.files ?? {},
      evidence: Object.entries(t.lines ?? {}).flatMap(([file, ls]) => ls.map((line) => ({ file, line }))),
    }))
    const keptTags = withEvidence(tagRecs, 'component-usage.json has no use lines for them (an old report with no rawTags lines)')
    out['raw-tags'] = {
      counts: tags == null ? { tags: null, uses: null } : { tags: len(tags), uses: sum(Object.values(tags).map((t) => t.uses ?? 0)) },
      count_rules: { tags: 'len records +left_out', uses: 'sum component-usage.json rawTags.*.uses' },
      records: keptTags.records,
      limits: [...usageLimits.filter((l) => /rawTags|^(parser|astro): /.test(l)), ...keptTags.limits],
    }
  }

  if (!inv) out.tokens = missing('project-inventory.json')
  else {
    const t = inv.tokens ?? {}
    const recs = (t.map ?? []).map((m) => {
      const decl = (m.declarations ?? []).map((d) => at(d.at)).filter(Boolean)
      return {
        name: m.token, category: m.category ?? null, status: m.status ?? null, value: m.value ?? null, alias_of: m.aliasOf ?? null,
        uses: m.count ?? null, use_files: m.files ?? [],
        ...(m.category === 'color' ? { palette_named: m.paletteNamed ?? null } : {}),
        ...(m.notJudged ? { reason: m.notJudged } : {}), // why a not-judged token is neither used nor orphan (g6 mastodon)
        ...(m.readBy?.length ? { read_by: m.readBy.map((r) => ({ token: r.token, ...at(r.at) })) } : {}), // the token declarations that read it
        evidence: decl.length ? decl : [at(m.declaredIn)].filter(Boolean),
      }
    })
    const kept = withEvidence(recs, 'project-inventory.json gives no declaring line for them')
    // a colour class whose token is not declared (it paints nothing) is a record, with each file that writes it
    const unknown = withEvidence((t.unknownUtilities ?? []).map((u) => ({
      kind: 'unknown-utility', name: u.class, token: u.token ?? null, use_files: u.files ?? [],
      evidence: (u.files ?? []).map((file) => ({ file, text: u.class })),
    })), 'project-inventory.json names no file that writes them')
    // a Tailwind default key that a counted utility looks up, with the line in the installed tailwindcss that
    // declares it (tailwind_defaults.py, read as text). Never in `declared`: the project does not declare it.
    const tw = t.tailwind ?? null, defaults = new Map()
    for (const u of tw?.file ? t.utilities ?? [] : []) for (const k of u.keys ?? []) {
      const r = defaults.get(k.name) ?? { kind: 'tailwind-default', name: k.name, category: u.category ?? null, value: k.value ?? null, utilities: [], uses: 0, use_files: [], evidence: [{ file: tw.file, line: k.line }] }
      r.utilities.push(u.token); r.uses += u.count ?? 0; r.use_files = [...new Set([...r.use_files, ...(u.files ?? [])])].sort()
      defaults.set(k.name, r)
    }
    const twDefault = withEvidence([...defaults.values()], 'project-inventory.json gives no line in the installed tailwindcss for them')
    // each read of a palette-named token outside the token files, one record per read with its line
    const prim = withEvidence((t.primitiveReads ?? []).map((r) => ({ kind: 'primitive-read', name: r.token, text: r.text ?? null, evidence: [at(r.at)].filter(Boolean) })), 'project-inventory.json gives no line for them')
    const noKey = (t.utilities ?? []).filter((u) => u.source === 'tailwind-default' && !u.keys?.length).map((u) => u.token)
    const notJudged = recs.filter((r) => r.status === 'not-judged').length
    const tw3 = [inv.profile?.tokenSource].flat().includes('tailwind-config')
    const colour = colourFacts(root, kept.records)
    out.tokens = {
      themes: colour.themes,
      counts: { declared: t.totalDeclared ?? null, used: t.usedCount ?? null, orphan: t.orphanCount ?? null, not_judged: t.map ? notJudged : null, utilities: len(t.utilities), unknown_utilities: len(t.unknownUtilities), tailwind_defaults: tw && tw.keys != null ? twDefault.records.length : null, primitive_reads_outside_tokens: len(t.primitiveReads), ...colour.counts },
      count_rules: { declared: 'project-inventory.json tokens.totalDeclared', used: 'project-inventory.json tokens.usedCount', orphan: 'project-inventory.json tokens.orphanCount', not_judged: 'count project-inventory.json tokens.map.* where status=not-judged', utilities: 'len project-inventory.json tokens.utilities', unknown_utilities: 'count records where kind=unknown-utility +left_out=unknown-utility',
        tailwind_defaults: 'count records where kind=tailwind-default', primitive_reads_outside_tokens: 'count records where kind=primitive-read +left_out=primitive-read', colour_tokens: 'count records where category=color', palette_named: 'count records where palette_named=true', no_dark_value: 'count records where dark_value=false' },
      records: [...kept.records, ...unknown.records, ...twDefault.records, ...prim.records],
      limits: [...invLimits.filter((l) => /^tokens/.test(l)), 'Evidence is the declaring line; use_files lists the files that use a token, with no line (run-folder part 2 adds use lines).',
        ...(unknown.records.length ? ['A kind unknown-utility record is a colour class whose token is not declared, so it paints nothing. no line: token-usage.py records files only.'] : []),
        ...unknown.limits.map((l) => l.replace(' left out:', ' left out (unknown-utility):')),
        ...(notJudged ? [`${notJudged} tokens have status not-judged, neither used nor orphan: code builds their names at run time from a prefix (a variablePrefix, '--x-' + key, var(--theme-\${k})), or only a component's style sets them and the library CSS that may read them is not scanned (token-usage.py).`] : []),
        ...(tw3 ? ['tailwind.config is not run: a utility counts for a token when the class names the token (bg-sand-1 for --sand-1), so a theme key that maps a token under another name is not seen, and that token may read as orphan.'] : []),
        ...(tw ? tw.limits ?? [] : ['tailwind defaults: not measured: project-inventory.json has no tokens.tailwind (an older inventory).']),
        ...(tw?.file ? [`A kind tailwind-default record is a key of tailwindcss ${tw.version} ${tw.file.split('/').pop()} that a used utility looks up, with its value as written there (a --theme() call stays as written); it is not counted in declared.`] : []),
        ...(tw?.file && noKey.length ? [`${noKey.length} Tailwind default utilities look up no key, so no record and value null: ${noKey.join(', ')} (leading-<n> is calc(var(--spacing) * n), leading-none a static value, or the key is the project's own).`] : []),
        ...(tw?.file || !t.utilities?.length ? [] : ['Tailwind default utilities keep value null and the colour families are the hard-coded list (Tailwind 4.1, 22 families): no installed tailwindcss theme was read.']),
        ...twDefault.limits.map((l) => l.replace(' left out:', ' left out (tailwind-default):')),
        ...(t.primitiveReads ? [`A kind primitive-read record is one read of a palette-named colour token (palette_named) in a file that is not a token file, with its line. The token files are the .css files with a declaration in @theme, :root, html, :host or a dark scope: ${(t.tokenFiles ?? []).join(', ') || 'none'}. Test and story files are left out, and a Tailwind 3 config class is not read.`] : ['primitive_reads_outside_tokens: not measured: project-inventory.json has no tokens.primitiveReads (an older inventory, or a kit theme).']),
        ...prim.limits.map((l) => l.replace(' left out:', ' left out (primitive-read):')),
        'A var() read inside another token\'s declaration, in any scope (:root, @media, [data-theme], .dark, @theme), counts as a use when the reading token is used, and read_by gives its line; a token read only by an orphan token stays orphan (token-usage.py).',
        ...colour.limits, ...kept.limits],
    }
  }

  if (!health) out.values = missing('design-system-health.json')
  else {
    // a value names a token only when it equals that token's declared value, text for text.
    // limit: exact match only (no px↔rem, no nearest step); a near match is a design choice, not a fact.
    const norm = (v) => String(v).toLowerCase().replace(/\s+/g, '')
    const byValue = new Map()
    for (const t of out.tokens?.records ?? []) if (t.value != null) byValue.set(norm(t.value), [...(byValue.get(norm(t.value)) ?? []), t.name])
    const literal = (f) => f.value ?? (f.message?.match(/\[([^\]]+)\]/) ?? f.message?.match(/:\s*"([^"]+)"/))?.[1] ?? null
    // the regex path's undefined-token (from tokens.unknownUtilities) names one file and no line: it is the tokens
    // fact's kind unknown-utility record, with every file, so it is not a values record and not one left out
    const inTokens = (f) => f.kind === 'undefined-token' && !f.line && /^Class \S+ reads /.test(f.message ?? '')
    const fromTokens = (health.findings ?? []).filter(inTokens).length
    // --with-design-lint: checksRun names the pinned tool, "design-lint 0.2.0 (pinned opt-in: <config>)"; every design-lint record carries it
    const dlTool = (health.summary?.checksRun ?? []).map((c) => /^(design-lint \S+) \(pinned opt-in\b/.exec(c)?.[1]).find(Boolean) ?? 'design-lint'
    const recs = (health.findings ?? []).filter((f) => VALUES.has(f.kind) && !inTokens(f)).map((f) => {
      const lit = literal(f), tokens = lit == null ? [] : (byValue.get(norm(lit)) ?? []).slice(0, 3)
      // part (b): a finding the client's lint already allows stays here with allowed_by, and is no issue
      const allowed = allowedBy(f, cl)
      return {
        // limit: a design-lint rule is named no-* or token-constraints; no regex-path kind is. Upgrade: a tool field per finding in the health report.
        id: f.id ?? null, kind: f.kind, tool: /^no-|^token-constraints$/.test(f.kind) ? dlTool : 'validate-design-system.sh',
        value: f.value ?? null, severity: f.severity ?? null, message: f.message ?? null, file: f.file, line: f.line ?? null,
        ...(tokens.length ? { literal: lit, tokens } : {}),
        ...(allowed ? { allowed_by: allowed } : {}),
        evidence: [{ file: f.file, line: f.line }],
      }
    })
    // a scale value that is not a fixed size (max-h-[90vh], w-[34%], rounded-[calc(var(--radius)-1px)], clamp())
    // sizes to its screen or container, so it is no step to put on a scale: no record; not_fixed_size lists it with its line
    const notFixed = recs.filter((r) => SCALE_KINDS.has(r.kind) && NOT_FIXED_SIZE.test(sizeText(r)))
    const sized = recs.filter((r) => !notFixed.includes(r))
    const kinds = {}
    for (const r of sized) kinds[r.kind] = (kinds[r.kind] ?? 0) + 1
    const kept = withEvidence(sized, 'design-system-health.json gives no line for them')
    const by = { suppression: 0, ignore: 0, 'rule-off': 0 }
    for (const r of kept.records) if (r.allowed_by) by[r.allowed_by.kind]++
    const allowedN = by.suppression + by.ignore + by['rule-off']
    const allowedLine = allowedN ? [`allowed by the client's lint: ${allowedN} of ${kept.records.length} records (${Object.entries(by).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ')}). They stay here with allowed_by and are left out of the issues count.`] : []
    // the colour findings of either path, through grades.mjs STOCK and HARD_CODED_COLOUR, less those the client's lint allows
    const colourRule = (set) => `count records where kind=${[...set].sort().join('|')} where !allowed_by`
    const colourN = (set) => kept.records.filter((r) => set.has(r.kind) && !r.allowed_by).length
    const notFixedLine = notFixed.length ? [`${notFixed.length} raw size, spacing, type, offset or radius values are not records (count not_fixed_size): a viewport or container unit (vh, vw, dvh, svh, lvh, vmin, vmax, cqw), a percentage, or calc(), min(), max() or clamp() sizes to the screen, the container or a token, so it is not a fixed size to put on the scale. not_fixed_size lists each one with its kind, file and line.`] : []
    out.values = { counts: { values: sized.length, ...kinds, allowed_by_client_lint: allowedN, stock_colour: colourN(STOCK), hard_coded_colour: colourN(HARD_CODED_COLOUR), not_fixed_size: notFixed.length }, count_rules: { values: 'len records +left_out', ...Object.fromEntries(Object.keys(kinds).map((k) => [k, `count records where kind=${k}`])), allowed_by_client_lint: 'count records where allowed_by.kind=suppression|ignore|rule-off', stock_colour: colourRule(STOCK), hard_coded_colour: colourRule(HARD_CODED_COLOUR), not_fixed_size: 'len fact not_fixed_size' }, records: kept.records, not_fixed_size: notFixed.map((r) => ({ kind: r.kind, file: r.file, line: r.line, value: sizeText(r) })), limits: [...(health.limits ?? []), ...kept.limits, ...allowedLine, ...notFixedLine, ...(fromTokens ? [`${fromTokens} undefined-token findings of the regex path (a colour class whose token is not declared) name a file and no line, so they are not values records: facts/tokens.json lists each class as a kind unknown-utility record, with every file that writes it.`] : [])] }
  }

  if (!inv) out.icons = missing('project-inventory.json')
  else {
    const ic = inv.icons ?? {}
    const local = ic.local ?? null, localN = len(local?.icons) ?? 0
    if (!ic.package && !localN) {
      const why = !local ? 'icon-usage.mjs did not run (project-inventory.json has icons: {})'
        : local.defined ? `no icon package installed, and none of the ${local.defined} local icon components found is imported`
          // (O1840) say where it looked: it reads only the app's src/ (or app/frontend/, app/, components/, pages/), so
          // a monorepo's icons in packages/* were "not found" though there were 378
          : Array.isArray(local.roots) && !local.roots.length ? 'no icon package installed, and local icon components were not read: the project has no src/, app/frontend/, app/, components/ or pages/ folder at its root (a workspace package\'s icons are not read)'
            : `no icon package installed and no local icon components found${Array.isArray(local.roots) ? ` in ${local.roots.map((r) => `${r}/`).join(', ')} (a workspace package's icons are not read)` : ''}`
      out.icons = { counts: { icons: null, files: null, namespaces: null }, records: [], limits: [`icons not measured: ${why}`], icon_sets: [] }
    } else {
      // evidence: the import line and each JSX and value use, from icon-usage.mjs; an older inventory has none.
      // source: package (an icon package such as lucide-react) or local (a component the app defines, with its definition line)
      // package: the icon package of a package record; via svg-import: an svg file imported as a component
      const row2rec = (source, pkg = null) => ([name, row]) => ({
        name, source: row.source ?? source, ...((row.package ?? pkg) ? { package: row.package ?? pkg } : {}), ...(row.via ? { via: row.via } : {}),
        glyph: row.glyph ?? null, jsx_uses: row.jsx ?? null, value_uses: row.value ?? null, files: row.files ?? [], evidence: row.evidence,
      })
      const sets = [...(ic.package ? [ic] : []), ...(ic.others ?? [])]
      const recs = [...sets.flatMap((s) => Object.entries(s.icons ?? {}).map(row2rec('package', s.package))), ...Object.entries(local?.icons ?? {}).map(row2rec('local'))]
      // svg: the icon's drawing, read as text from its package file or its component (icon-svg.mjs), for the report grid
      for (const r of recs) { const d = iconSvg(root, r); if (d) r.svg = d }
      const kept = withEvidence(recs, 'project-inventory.json lists the files that use each icon, with no line: rerun sb-inventory (icon-usage.mjs writes the lines)')
      const allFiles = ic.all_files != null
      const svgN = recs.filter((r) => r.source === 'local' && r.via === 'svg-import').length, compN = recs.filter((r) => r.source === 'local' && !r.via).length
      const localLine = localN ? [`local icons: ${compN} of ${local.defined} icon components defined are used, plus ${svgN} svg files imported as components, in ${local.files} files. An icon component is a .jsx or .tsx file in an Icons/, icons/ or svg/ folder, or named Icon*.tsx or *Icon.tsx, that draws an <svg> and exports a function or arrow component; logos are left out. An svg file counts when imported with ?react or ?component, or drawn as JSX (in .astro, or with SVGR); an svg from a dependency is a package record. A createIcon factory, an <Icon name> wrapper, an icon map object and a namespace import are not counted.`] : []
      out.icons = {
        counts: { icons: len(recs), files: allFiles ? ic.all_files : ic.files ?? null, namespaces: ic.namespaces ?? null, ...(local ? { local_icons: kept.records.filter((r) => r.source === 'local').length } : {}) },
        count_rules: { icons: 'len records +left_out', files: `project-inventory.json icons.${allFiles ? 'all_files' : 'files'}`, namespaces: 'project-inventory.json icons.namespaces', ...(local ? { local_icons: 'count records where source=local' } : {}) },
        records: kept.records, limits: [...kept.limits, ...localLine],
        icon_sets: [...sets.map((s) => ({ package: s.package, version: s.version ?? null })), ...(localN ? [{ package: null, source: 'local', defined: local.defined }] : [])],
      }
    }
  }

  if (!inv) out.unused = missing('project-inventory.json')
  else {
    const u = inv.unused ?? {}
    // our own check (source audit) from the inventory's dead list; an older inventory with no dead list has none
    const own = Array.isArray(inv.components?.dead) ? ownUnused({ dead: inv.components.dead, runnerDead: inv.components.runnerDead ?? [], declared: usage?.declared, declaredAt: usage?.declaredAt, parser: usage?.meta?.parser, tsGraph: cp?.tsGraph, texts: trackedTexts(root), stack: inv.profile?.router }) : null
    const ownRecs = (own?.records ?? []).map((r) => ({ source: 'audit', kind: r.kind, name: r.name, file: r.file, line: r.line ?? null, confidence: r.confidence, ...(r.named_in ? { named_in: r.named_in } : {}), evidence: [r.line != null ? { file: r.file, line: r.line } : { file: r.file, text: 'the whole file' }] }))
    // Knip's line where it gives one; an unused file is the whole file, and a package entry with no line is named by
    // its package. An export or a type with no line has no evidence and is left out.
    const ev = (r) => r.line != null ? { file: r.file, line: r.line }
      : r.kind === 'file' ? { file: r.file, text: 'the whole file' }
        : ['dependency', 'devDependency', 'unlisted'].includes(r.kind) ? { file: r.file, text: r.name } : { file: r.file }
    const recs = (u.tool ? u.records ?? [] : []).map((r) => ({ source: 'knip', kind: r.kind, name: r.name, file: r.file, line: r.line ?? null, confidence: r.confidence, ...(r.named_in ? { named_in: r.named_in } : {}), evidence: [ev(r)] }))
    const kept = withEvidence(recs, 'Knip names an unused export or type with no line')
    // limit: an sbw part and a Knip unused file can name one file twice; both stay, each with its source.
    const tool = [own && 'audit', u.tool].filter(Boolean).join(' + ') || null
    const counts = own || u.tool ? { ...(own?.counts ?? {}), ...(u.tool ? u.counts ?? {} : {}) } : null
    const rules = { ...Object.fromEntries(Object.keys(own?.counts ?? {}).map((k) => [k, `count records where source=audit where confidence=${k.split('_')[1]}`])), ...(u.tool ? Object.fromEntries(Object.keys(u.counts ?? {}).map((k) => [k, `project-inventory.json unused.counts.${k}`])) : {}) }
    const noKnip = u.tool ? [] : [knipGap(u.reason)]
    out.unused = { tool, counts, ...(counts ? { count_rules: rules } : {}), records: [...ownRecs, ...kept.records], limits: [...noKnip, ...(own?.limits ?? []), ...(u.tool ? u.limits ?? [] : []), ...kept.limits] }
  }

  // contrast: contrast_pairs.py found the pairs, contrast-run.mjs scored them with
  // colorjs.io (--with-contrast). With no score there are no records: a pair is never shown as a pass it was not measured to be.
  if (!inv) out.contrast = missing('project-inventory.json')
  else {
    const c = inv.contrast ?? {}
    out.contrast = c.tool
      ? { tool: c.tool, themes: c.themes ?? [], counts: c.counts, count_rules: c.count_rules, records: c.records ?? [], limits: c.limits ?? [] }
      : { tool: null, counts: null, records: [], limits: [`Contrast is not measured: ${c.reason ?? 'project-inventory.json has no contrast report'}.`, ...(Number.isInteger(c.found) ? [`The scan found ${c.found} contrast pairs; WCAG 2 and APCA are computed only with --with-contrast.`] : [])] }
  }
  if (NO_CONTRAST()) delete out.contrast // a build without contrast writes no contrast fact

  // the reviewed keeps, applied to the finding facts before the facts that read them (families, written-rules,
  // harness), so check recomputes those from the same records
  const keeps = keep ? applyKeeps(out, keep.keeps, { sha256: keep.sha256, was: keep.was }) : null
  // then the approved colour plan's keep rows (a record the keep file keeps stays the keep file's)
  const planKeeps = plan ? applyPlanKeeps(out, plan.plan, { sha256: plan.sha256, from: plan.from }) : null
  // the colour counts leave allowed records out by their rule (`where !allowed_by`), so they are counted again after the keeps
  if (out.values?.counts) for (const [k, set] of [['stock_colour', STOCK], ['hard_coded_colour', HARD_CODED_COLOUR]]) if (Number.isInteger(out.values.counts[k])) out.values.counts[k] = out.values.records.filter((r) => set.has(r.kind) && !r.allowed_by).length
  // component families: read from the facts above, plus each member's own file for its root tag
  if (!out.components?.records) out.families = missing('component-usage.json')
  else {
    const readSource = (file) => { try { return inside(root, file) ? readFileSync(join(root, file), 'utf8').slice(0, 1_000_000) : null } catch { return null } }
    out.families = families({ components: out.components.records, values: out.values?.records ?? [], unused: out.unused?.records ?? [], props: out.props?.records ?? [], readSource })
  }
  // the client's written rules: read as text, judged by the facts above
  out['written-rules'] = writtenRulesOf(root, out)
  // the agent setup: the names the agent files claim, judged by the facts above
  out.harness = harnessOf(root, out)
  // visual states read from code: the files the facts above name, judged again by check
  out.states = out.components?.records ? statesOf(root, out) : missing('component-usage.json')
  levels(out, { parser: !!usage?.meta?.parser, astImporters: inv?.components?.importers === 'ast' })
  return { out, keeps, planKeeps }
}

// how each finding record is known. proved: a parser, the checker graph or a CSS parse shows it. pattern:
// a regex or a name match. A source that cannot say is pattern, never proved. Each fact counts its records per level with
// a rule, so check recounts them; the task counts stay the same totals.
//   values      design-lint (oxlint, a syntax tree) proved; validate-design-system.sh (grep) pattern
//   tokens      token-usage.py reads names in text: pattern
//   unused      Knip (its module graph) proved; audit parts proved when the inventory resolved importers from a syntax
//               tree (components.importers "ast"), pattern on its text match or when the inventory does not say
//   props, components   the parser path proved; the regex path pattern
//   raw-tags    read from the syntax tree only (no rawTags without a parsed file): proved
//   families    a name or role match: pattern (set in families.mjs, which check runs again)
//   contrast    contrast_pairs.py pairs classes and CSS rules by regex: pattern
export const LEVELS = ['proved', 'pattern']
export function levels(out, { parser, astImporters }) {
  const how = {
    values: (r) => (/^design-lint\b/.test(r.tool ?? '') ? 'proved' : 'pattern'), tokens: () => 'pattern',
    unused: (r) => (r.source === 'knip' || (r.source === 'audit' && astImporters) ? 'proved' : 'pattern'),
    // a .svelte or .vue part is read as text on every path: pattern
    props: () => (parser ? 'proved' : 'pattern'), components: (r) => (parser && !/\.(svelte|vue)$/.test(r.file ?? '') ? 'proved' : 'pattern'),
    'raw-tags': () => 'proved', contrast: () => 'pattern', // families: families.mjs sets pattern itself, as check recomputes it
  }
  for (const [name, level] of Object.entries(how)) {
    const f = out[name]
    if (!Array.isArray(f?.records) || !f.counts || Object.values(f.counts).every((v) => v == null)) continue
    for (const r of f.records) r.level = level(r)
    for (const l of LEVELS) { f.counts[`level_${l}`] = f.records.filter((r) => r.level === l).length; (f.count_rules ??= {})[`level_${l}`] = `count records where level=${l}` }
  }
}

const DEFINITIONS = {
  detection: 'What the scan found about the project before reading its parts: scan roots, router, token sources, component library, story files, libraries and the dominant design system, as one record whose evidence is the config files read. Under lint: the client\'s own lint system, read as text and never run: its linters with the rules they turn on and off, the design-lint state, the suppression comments with file:line, and the paths it ignores.',
  components: 'One record per component that the app source declares, with the line that declares it and the files that use it.',
  graph: 'One record per component linked by the render graph, with its pages, parent and child components, and entry roots. A parent writes the part\'s tag (or names it in an import()); pages are the routes that reach it through such renders. pages_via_value and children_via_value list the reach through a value or a helper (a registry, a component map, a viewFor handle): they are not tag-written pages or children. Evidence points to source uses; on the fallback graph it points to imports.',
  pages: 'One record per route a user sees: its path, the file and line that declare it (a file route: the page file and its route; an AdonisJS route: start/routes.ts and its method and pattern), with the Inertia page of a backend route and the handler line that renders it, and the links written in a file route. A request handler (an API route, an endpoint, a route.ts) is not a page: it is counted in counts.endpoints and listed under endpoints. Each navigation edge is listed under nav_edges (its source screens from, its target screen to, the href and its file:line) or under unresolved with the reason: nav_edges = nav_edges_listed + nav_edges_unresolved.',
  props: 'One record per component with the props its call sites pass and the declared props no call site passes.',
  'raw-tags': 'One record per native HTML tag written in app code where a kit component renders the same tag.',
  tokens: 'One record per design token (CSS custom property) the project declares, with the line that declares it and the files that use it; and one record of kind unknown-utility per colour class whose token is not declared, with the files that write it; and one record of kind tailwind-default per Tailwind default key that a counted utility reads, with the line in the installed tailwindcss that declares it (never counted in declared).',
  values: 'One record per hard-coded design value in app source: a raw colour, an inline style colour, an arbitrary Tailwind value, or a raw spacing, size, type, offset or radius value; a stock palette class (palette-class, no-spectral-color); a class or var() whose token is not declared; and, when design-lint ran, its strict-preset findings (opacity modifier, dark: variant, component colour override, token role). Each record keeps its kind and names its tool. A raw size, spacing, type, offset or radius value that is not a fixed size (a viewport or container unit, a percentage, calc(), min(), max(), clamp()) is no record: not_fixed_size lists it.',
  icons: 'One record per icon in use, from an icon package (source package, with its package) or one the app defines (source local): a component in an Icons/, icons/ or svg/ folder or a file named Icon*.tsx or *Icon.tsx, with its definition line, or an svg file imported as a component (via svg-import). Each has its import line and every JSX use and every place it is passed as a value.',
  families: 'One record per component family: two or more app components that play one role (the last word of the name, or the native tag the component returns), with its canonical member and each member\'s role (canonical, copy, wrapper, library, same-root, other-root, not-judged), call sites, hard-coded values and props never passed. The canonical member is the ui/ folder part named by the family word alone (Card, not PaginationLink). A copy returns the same native tag as the canonical member, and the tag is the family\'s own (<button>, <a>) or the two share props; the same tag with no shared prop is same-root, not a copy. A copy\'s guard_pattern never matches the canonical file. Another part in a ui/ folder is a library part, never a copy.',
  'written-rules': 'One record per line of the client\'s own agent or design docs (AGENTS.md, CLAUDE.md, DESIGN.md, CONVENTIONS.md, Copilot and Cursor rules) that has a rule word, read as text: the thing it names, the fact that measures it and the verdict (broken, kept, not-judged, or unmapped when it names nothing a fact measures), with the count and the first record that breaks it; and one record per colour DESIGN.md claims, kept when a declared token holds it.',
  harness: 'One record per design claim in the repo\'s agent files (AGENTS.md, CLAUDE.md, DESIGN.md, CONVENTIONS.md, Copilot and Cursor rules, .claude/skills and .agents/skills SKILL.md), read as text: a token name, a colour class naming a theme token, a colour value or a JSX component name, with its line and its verdict (held: the facts or the app code have it; stale: they do not; not-judged: the fact it needs was not measured); and one record per hook in .claude/settings.json and per MCP server in .mcp.json, listed, never run. Its checklist holds one item per agent setup check A1–A10 (pass, fail or not-judged, core or recommended), each with its why, the line that proves it and, for a fail, the line or file to add.',
  contrast: 'One record per contrast pair: a foreground colour (text, or a border, ring, outline, fill or stroke) on the background it sits on, in one theme and one state, with its level (1 same element or CSS rule, 2 a parent in the same file or the page background, 3 role tokens that name each other), its confidence (measured, likely, not_measured with the reason), both resolved values, the WCAG 2.1 ratio and AA result (4.5:1 text, 3:1 non-text; disabled states exempt), the APCA Lc and its band (fail under 60, below_75, pass), computed by colorjs.io, and the file:line of the element.',
  states: 'One record per place where a visual state may be missing, read from code and never rendered: a class or CSS rule that removes the focus ring (outline-none, ring-0, outline: none), with replaced: true when a focus-visible style is near it; and a component file that renders and styles a native interactive element (button, input, select, textarea, a with onClick, role=button) with no hover (judged on buttons, <a onClick> and role=button only), focus or disabled style in the file or the local stylesheets it imports. A hidden element is skipped; in a project without Tailwind, an element with a class the run cannot find in those files is not judged (not_judged_list): its states come from a global or library stylesheet.',
  unused: 'One record per unused part (source audit: a part in a file the inventory lists as dead, its file scope not mounted) and, when Knip ran, per file, export, type or package Knip names (source knip); each has a confidence.',
}
// One tool run: the string kept in `tools` (one release) and its structured form in `tool_runs`, built together
// so both name the same tools in the same order. `pkg` is "<name> <version>" as the layers write it ("typescript 5.9.3").
const run = (label, script, pkg = script, ran = true, reason) => {
  const i = pkg.lastIndexOf(' '), named = i > 0 && /^v?\d[\w.+-]*$/.test(pkg.slice(i + 1))
  return { label, run: { name: named ? pkg.slice(0, i) : pkg, version: named ? pkg.slice(i + 1) : null, script, ran, ...(ran ? {} : { reason }) } }
}
const TOOLS = (usage, inv, flows, cp, health) => {
  // the source-rule path that ran, from the health report's summary.checksRun (validate-design-system.sh CHECKS_RUN)
  const checks = health?.summary?.checksRun ?? []
  const pinned = checks.filter((c) => /^design-lint \S+ \(pinned opt-in\b/.test(c)) // --with-design-lint
  const rules = pinned.length ? pinned.map((c) => run(c, 'design-lint-run.mjs', c.replace(/ \(.*/, '')))
    : checks.some((c) => /^design-lint\b/.test(c)) ? [run('design-lint (oxlint)', 'validate-design-system.sh', 'design-lint')]
      : checks.some((c) => /\(regex fallback\)$/.test(c)) ? [run('regex fallback', 'validate-design-system.sh', 'regex fallback')] : []
  // limit: the regex path is named as its own engine (ran: true), not as typescript ran: false, because no single parser
  // is the one that did not run (typescript, @typescript/typescript6 or oxc-parser); upgrade: parse.mjs names the one it tried.
  const parser = usage?.meta?.parser ? run(`parse.mjs (${usage.meta.parser})`, 'parse.mjs', usage.meta.parser) : run('parse.mjs (regex path)', 'parse.mjs', 'regex path')
  // the project's Astro compiler, when it read the .astro templates (component-usage.json meta.astroCompiler)
  const astro = usage?.meta?.astroCompiler ? [run(`parse.mjs (${usage.meta.astroCompiler})`, 'parse.mjs', usage.meta.astroCompiler)] : []
  const s = (...names) => names.map((n) => run(n, n))
  // the backend lister that ran (extract-flows.sh pass 0), named in flows.json's first limits line
  const lister = /^routes: from `([^`]+)`/.exec(flows?.limits?.[0] ?? '')?.[1]
  const knip = inv?.unused?.tool ? run(inv.unused.tool, 'unused-code.mjs', inv.unused.tool) : run('knip (not run)', 'unused-code.mjs', 'knip', false, inv?.unused?.reason ?? 'no reason given')
  return {
    detection: s('file_scope.py', 'inventory-project.sh'), components: [...s('inventory-project.sh'), parser, ...astro],
    graph: [...s('build-component-pages.py'), cp?.tsGraph ? run(`ts-graph.mjs (${cp.tsGraph.parser})`, 'ts-graph.mjs', cp.tsGraph.parser) : parser, ...astro],
    // limit: the lister's command stands as its name (no version): flows.json names only the command
    pages: [...s('extract-flows.sh'), ...(lister ? [run(lister, 'extract-flows.sh', lister)] : []), ...s('build-component-pages.py')], props: [parser, ...astro], 'raw-tags': [parser, ...astro], tokens: [...s('token-usage.py'), ...(inv?.tokens?.tailwind?.file ? [run(`tailwindcss ${inv.tokens.tailwind.version} ${inv.tokens.tailwind.file.split('/').pop()}`, 'token-usage.py', `tailwindcss ${inv.tokens.tailwind.version}`)] : [])],
    values: [...s('validate-design-system.sh'), ...rules], icons: s('icon-usage.mjs'), unused: [run('unused-code.mjs (audit)', 'unused-code.mjs'), knip],
    families: [run('families.mjs', 'families.mjs')], 'written-rules': [run('written-rules.mjs', 'written-rules.mjs')], harness: [run('harness.mjs', 'harness.mjs')], states: [run('states.mjs', 'states.mjs')],
    contrast: [...s('contrast_pairs.py'), inv?.contrast?.tool ? run(inv.contrast.tool, 'contrast-run.mjs', CONTRAST_TOOL) : run('colorjs.io (not run)', 'contrast-run.mjs', 'colorjs.io', false, inv?.contrast?.reason ?? 'no reason given')],
  }
}

function version() {
  for (const p of [join(HERE, '../../bundle.json'), join(HERE, '../bundle.json')]) { const v = read(p)?.version; if (v) return v }
  try { return readFileSync(join(HERE, '../SKILL.md'), 'utf8').match(/^\s*version:\s*'?([\w.-]+)/m)?.[1] ?? null } catch { return null }
}

/** commit and dirty from the one git rule (file_scope.py git); null when git cannot say. */
function gitState(root) {
  const run = spawnSync('python3', ['-I', join(HERE, 'file_scope.py'), 'git', root], { encoding: 'utf8' })
  try { return JSON.parse(run.stdout) } catch { return { commit: null, dirty: null, limits: ['git: file_scope.py git did not run, so commit and dirty are not measured.'] } }
}

/** The project judgements: role_tokens, with its rule, the inputs check-run recomputes it from, and its limits. */
export function projectJudgements(all, inventory, root) {
  const inputs = {
    tailwind_v4: inventory?.libraries?.tailwindV4 === true, stack_reason: inventory ? stackReason(root, inventory.profile ?? null) : 'project-inventory.json is missing',
    token_source: inventory?.profile?.tokenSource ?? null,
    colour_tokens: all.tokens?.counts?.colour_tokens ?? null, palette_named: all.tokens?.counts?.palette_named ?? null, stock_colour: all.values?.counts?.stock_colour ?? null,
  }
  return { role_tokens: { ...roleTokens(inputs), rule: ROLE_RULE, inputs } }
}

/** judgements.json from health `grades`: one record per graded file that is not an A, and the project judgements. */
function judgements(health, inventory, usage, root, project) {
  const g = health?.grades
  if (!g) return { note: 'Not measured: design-system-health.json has no grades.', rules: null, records: [], project }
  const names = {}
  for (const [name, file] of Object.entries(usage?.declared ?? {})) (names[file.replace(/^\.\//, '')] ??= []).push(name)
  const sig = usage?.declared ? signals({ health, inventory, usage, root }).files : {}
  const rule = Object.fromEntries((g.rules ?? []).map((r) => [r.id, r]))
  return {
    note: `${g.note} Files graded A are counted in summary.judgements.grades, not listed.`,
    rules: { grades: [...(g.limits ?? []).map(([grade, max]) => ({ grade, max_points: max })), { grade: 'F', max_points: null }], rules: g.rules ?? [] },
    records: Object.entries(g.files ?? {}).map(([file, r]) => ({
      id: file, file, name: (names[file] ?? []).sort().join(', ') || null, grade: r.grade, points: r.points,
      fired: r.fired.map((id) => rule[id] ?? { id }), signals: sig[file] ?? null, not_checked: g.notJudged ?? [],
    })),
    project,
  }
}

// `reports`: the folder the stage reports are in (the audit passes its run folder's raw/discovery); default .storybook.
// `keep`: the keep file the audit read and copied to raw/keep.json ({ keeps, sha256, was }, keep.mjs); null applies none.
// `plan`: the approved colour plan the audit copied to raw/colour-plan.json ({ plan, sha256, from }, keep.mjs newestPlan).
// limit: export-run alone (the Workbench path) applies no keep file; upgrade: read it here and snapshot it beside --out
export function exportRun(project, outDir, { reports, keep = null, plan = null } = {}) {
  const root = resolve(project)
  const sb = join(root, '.storybook'), from = reports ? resolve(reports) : sb
  const out = resolve(outDir ?? join(sb, 'run'))
  // --out may name any folder: clear and fill only an empty one or an earlier run folder (it has run.json), never a project
  // the repo decides what sits at .storybook/run: a symlinked .storybook, run folder or facts folder is refused, and every
  // file below goes through writeSafe, which refuses a symlinked file
  for (const d of [sb, out, join(out, 'facts')]) { let st = null; try { st = lstatSync(d) } catch { /* absent */ } if (st && !st.isDirectory()) throw new Error(`refused: ${d} is a symlink or not a folder`) }
  if (existsSync(out) && readdirSync(out).length && !existsSync(join(out, 'run.json'))) throw new Error(`${out} is not empty and holds no run.json: give an empty folder or an earlier run folder as --out`)
  const started = new Date().toISOString()
  const r = Object.fromEntries(REPORTS.map((n) => [n, read(join(from, n))]))
  const absent = REPORTS.filter((n) => !r[n])
  if (absent.length === REPORTS.length) throw new Error(`no report under ${from}: run the layers first (sb-inventory, sb-health, sb-flows)`)
  const inventory = r['project-inventory.json'], usage = r['component-usage.json'], health = r['design-system-health.json']
  const flows = r['flows.json'], pages = r['component-pages.json']
  const { out: all, keeps, planKeeps } = facts({ inventory, usage, health, flows, pages, appGraph: r['app-graph.json'], root, keep, plan })
  const tools = TOOLS(usage, inventory, flows, pages, health)
  const ver = version()
  const git = gitState(root)

  // a build that ships without contrast (the design-system-audit 0.1 package sets SBW_NO_CONTRAST=1 in its bins) has no
  // contrast fact at all, so the page and tasks.md never mention it
  const noContrast = NO_CONTRAST()
  const notLooked = [...absent.map((n) => `${n} is missing: the layer that writes it did not run, so its facts are not measured.`)]
  for (const l of [...(inventory?.limits ?? []), ...(flows?.limits ?? []), ...(r['app-graph.json']?.limits ?? [])]) if (/^profile\./.test(l) && !notLooked.includes(l)) notLooked.push(l)
  if (inventory && !inventory.contrast?.tool && !noContrast) notLooked.push(`Contrast (WCAG 2, APCA) is not measured: ${inventory.contrast?.reason ?? 'no reason given'}.`)
  if (inventory && !inventory.unused?.tool) notLooked.push(knipGap(inventory.unused?.reason))
  if (usage && !usage.meta?.parser) notLooked.push('component-usage.json ran the regex path (the project is not trusted or has no typescript), so states, classes and raw tags were not judged.')
  notLooked.push(...(git.limits ?? []))
  if (!git.commit) notLooked.push('git: no commit, so commit and dirty are null.')
  for (const n of REPORTS) {
    const c = r[n]?.commit ?? r[n]?.meta?.commit
    if (c && git.commit && c !== git.commit) notLooked.push(`${n} was written at commit ${c}; the project is at ${git.commit}.`)
  }
  notLooked.push(...RENDERED.map((f) => `${f}: rendered facts need a running Storybook; not run`))

  rmSync(join(out, 'facts'), { recursive: true, force: true })
  mkdirSync(join(out, 'facts'), { recursive: true })
  // the run folder is an output, never committed (spec constraint 2)
  writeSafe(join(out, '.gitignore'), '*\n')
  const write = (p, v) => writeSafe(join(out, p), scrubPaths(JSON.stringify(v, null, 2), root, [out, '<out>'], [resolve(HERE, '../..'), '<plugin>']) + '\n')
  for (const [fact, f] of Object.entries(all)) {
    const { counts, limits, records, ...extra } = f
    write(`facts/${fact}.json`, { fact, definition: DEFINITIONS[fact], source: 'source', tools: tools[fact].map((t) => t.label), tool_runs: tools[fact].map((t) => t.run), counts, limits, ...extra, records })
  }
  const j = judgements(health, inventory, usage, root, projectJudgements(all, inventory, root))
  write('judgements.json', j)
  write('run.json', {
    command: ['node', ...process.argv.slice(1)].join(' '), started_at: started, commit: git.commit ?? null, dirty: git.dirty ?? null,
    reports: Object.fromEntries(REPORTS.map((n) => [n, r[n] ? { generatedAt: r[n].generatedAt ?? r[n].meta?.generatedAt ?? null, commit: r[n].commit ?? r[n].meta?.commit ?? null, dirty: r[n].dirty ?? r[n].meta?.dirty ?? null } : null])),
    tools: { 'export-run': ver, node: process.version, parser: usage?.meta?.parser ?? null, knip: inventory?.unused?.tool ?? null },
  })
  const summary = {
    tool: 'design-system-audit export-run', version: ver,
    project: { name: basename(root), scan_roots: inventory?.profile?.scanRoots ?? null, router: inventory?.profile?.router ?? null, stack: inventory?.profile?.stack ?? null },
    facts: Object.keys(all), counts: Object.fromEntries(Object.entries(all).map(([k, f]) => [k, f.counts])),
    judgements: health?.grades ? { grades: health.grades.summary, rules: (health.grades.rules ?? []).map((x) => x.id) } : null,
    not_looked_at: notLooked,
    ...(keeps ? { keeps } : {}),
    ...(planKeeps ? { plan_keeps: planKeeps } : {}),
  }
  write('summary.json', summary)
  copyPrecision(out) // the review the page and tasks.md quote, frozen with the run so check renders the same text
  renderRun(out)
  return { out, absent, facts: all, judgements: j, keeps }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const i = args.indexOf('--out')
  const outDir = i >= 0 ? args[i + 1] : undefined
  const project = args.filter((_, k) => k !== i && k !== i + 1)[0]
  if (!project || (i >= 0 && !outDir) || !existsSync(project)) { console.log('usage: node export-run.mjs <project> [--out <dir>]'); process.exit(2) }
  let res
  try { res = exportRun(project, outDir) } catch (e) { console.error(e.message); process.exit(1) }
  console.log(`wrote ${res.out}`)
  if (res.absent.length) console.log(`missing reports (their facts are not measured): ${res.absent.join(', ')}`)
  for (const [fact, f] of Object.entries(res.facts)) {
    const left = f.limits.map((l) => /^(\d+) records? left out/.exec(l)?.[1]).filter(Boolean).map(Number)
    console.log(`  ${fact}: ${f.records.length} records${left.length ? `, ${sum(left)} left out for want of a line` : ''}${f.counts === null ? ' (not measured)' : ''}`)
  }
  console.log(`  judgements: ${res.judgements.records.length} graded files below A`)
}
