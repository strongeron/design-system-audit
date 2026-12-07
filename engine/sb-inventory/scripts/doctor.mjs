// doctor.mjs — before an app audit: which fact runs at which tier, why, and the one action that raises it.
//
//   ds-audit doctor <project> [--json]      (or: node doctor.mjs <project> [--json])
//
// Read-only: it checks that files exist and reads the trust list. It loads no project package and runs no project
// command, so it is safe on a repo nobody trusts yet. It never installs or trusts: it prints the command for the person
// to run. Exit 0 always (advice, not a gate); 2 on bad arguments.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isTrusted } from './parse.mjs'
import { KNIP_PIN, cacheWritable, cachedPin as inCache, npxCacheDir } from './unused-code.mjs'
import { DESIGN_LINT_PINS, NM_LINKED_OUT, appliesHere } from './design-lint-run.mjs'

// Is this exact pin already in the per-user npx cache? Then an opt-in run downloads nothing.
const cachedPin = (name, pkg, pin) => inCache(npxCacheDir(name), pkg, pin)

const has = (root, p) => existsSync(join(root, p))

const HERE = fileURLToPath(new URL('.', import.meta.url))
export const CHECK = [resolve(HERE, '../../skills/sb-health/scripts/design-check.sh'), resolve(HERE, '../../sb-health/scripts/design-check.sh')].find(existsSync) ?? '<plugin>/skills/sb-health/scripts/design-check.sh'
// a <project> or <plugin>/… placeholder stays as written (the report's portable form); a real path is quoted when needed
const q = (p) => (/^[\w./~-]+$/.test(p) || /^<(project|plugin)>(\/[\w./-]*)?$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`)
/** The one trust command: doctor, the audit's Refused line, the report and tasks.md all print this. */
export const trustCommand = (root, check = CHECK) => `cd ${q(root)} && bash ${q(check)} --trust`
const TRUST = (root) => trustCommand(root)
// the report's form, with no path of this machine: the run folder names the plugin <plugin>, as export-run.mjs scrubs it
// <plugin> is the folder that holds .claude-plugin (installed: engine/sb-inventory/scripts → three up), so the
// path keeps its engine/ (or skills/) part
export const pluginRoot = (here) => [resolve(here, '../..'), resolve(here, '../../..')].find((d) => existsSync(join(d, '.claude-plugin'))) ?? resolve(here, '../..')
export const PLUGIN_ROOT = pluginRoot(HERE)
export const TRUST_PORTABLE = trustCommand('<project>', CHECK.startsWith('<') ? CHECK : `<plugin>/${relative(PLUGIN_ROOT, CHECK)}`)

/**
 * The plugin this engine ships in: name and version from its .claude-plugin/plugin.json (repo layout:
 * shared/scripts → plugin root; installed: engine/sb-inventory/scripts → plugin root). Read on each call, so a server
 * that keeps running after a reinstall can compare what it started with against the files now on disk.
 */
export function pluginInfo() {
  for (const p of [join(PLUGIN_ROOT, '.claude-plugin/plugin.json')]) {
    try { const j = JSON.parse(readFileSync(p, 'utf8')); if (typeof j.version === 'string') return { name: String(j.name ?? ''), version: j.version } } catch { /* next layout */ }
  }
  return { name: null, version: null }
}

// profile.stack (file_scope.py STACKS) as a person reads it: "Svelte", "Astro + React". An older run has no
// profile.stack: "not given"; a project whose dependencies name no UI framework: "not detected".
const STACK_NAMES = { astro: 'Astro', svelte: 'Svelte', vue: 'Vue', nuxt: 'Nuxt', solid: 'Solid', preact: 'Preact', react: 'React' }
export function stackLabel(stack) { return !Array.isArray(stack) ? 'not given' : stack.map((k) => STACK_NAMES[k] ?? String(k)).join(' + ') || 'not detected' }

/** The rows for a project. Each: { fact, tool, state: found|absent|untrusted, tier: full|fallback|not measured, why, action }. */
export function doctor(project) {
  const root = realpathSync(resolve(project))
  if (!statSync(root).isDirectory()) throw new Error('project must be a directory')
  const trusted = isTrusted(root)
  const rows = []
  const row = (fact, tool, found, full, fallback, why, action) => rows.push({
    fact, tool, state: !found ? 'absent' : trusted ? 'found' : 'untrusted',
    tier: found && trusted ? 'full' : fallback ? 'fallback' : 'not measured',
    why: found && trusted ? full : why(found), action: found && trusted ? null : action(found) === TRUST(root) ? 'trust the project (the command is below)' : action(found),
  })
  // never suggest a dependency install (sb-audit-app "Never"): say what is lost and what adds it
  const ownInstall = (lost, what = 'packages') => `no install is suggested: without them, ${lost}. The person's own install of the project's ${what}${trusted ? '' : ' and trust (the command is below)'} add it.`

  const parser = ['typescript', '@typescript/typescript6', 'oxc-parser'].find((p) => has(root, `node_modules/${p}/package.json`)) ?? null
  for (const fact of ['props', 'raw-tags', 'components']) row(fact, parser ?? 'typescript', Boolean(parser),
    `the project's own ${parser} parses JSX, so states, classes and raw tags are judged.`, true,
    (f) => (f ? `${parser} is installed, but the project is not trusted, so the regex path runs (states, classes and raw tags are not judged).` : 'no typescript in node_modules, so the regex path runs.'),
    // never suggest a dependency install (sb-audit-app "Never"): say what is lost and what adds it. parse.mjs loads the
    // parser only from the project's own node_modules, and only for a trusted project.
    (f) => (f ? TRUST(root) : `no install is suggested: without the project's own typescript, states, classes and raw tags are not judged (the regex path runs). If the project lists typescript in package.json, the person's own install of its packages${trusted ? '' : ' and trust (the command is below)'} add it.`))

  row('unused', 'knip', has(root, 'node_modules/knip/package.json'),
    'Knip runs with the project config.', false,
    (f) => (f ? 'Knip is installed, but the project is not trusted, so Knip does not run.' : 'Knip is not in node_modules, so unused files, exports and packages are measured only with --with-knip.'),
    // never suggest installing a package in the client repo (sb-audit-app "Never"): --with-knip runs the pinned
    // Knip through npx from a per-user cache outside the repo, and installs nothing in the project
    // (owner, 2026-11-28) check what is already there before offering a download: the project's own Knip runs as it is;
    // else the pinned one, from the per-user cache when it is there, and a download is the person's choice
    (f) => {
      if (f) return TRUST(root)
      // (O1904) unused-code.mjs writes a run folder in that cache: a sandbox that refuses the write stops the run, so
      // doctor never says "nothing is downloaded" for a cache it cannot write. limit: access(2) only; a sandbox may refuse more.
      if (!cacheWritable(npxCacheDir('knip'))) return `the per-user cache for the pinned Knip is not writable here (a sandbox, such as Codex workspace-write, may block it), so --with-knip cannot run in this shell: ${trusted ? '' : 'a person trusts the project (the command is below), then '}runs the audit with --with-knip in their own terminal (nothing is installed in the project)`
      const get = cachedPin('knip', 'knip', KNIP_PIN) ? `the pinned Knip ${KNIP_PIN} is already in your per-user cache, so nothing is downloaded and npx needs no network` : `ask the person first: it downloads the pinned Knip ${KNIP_PIN} from the npm registry into a per-user cache outside the repo`
      return `${trusted ? '' : 'a person trusts the project (the command is below), then '}run the audit with --with-knip (${get}; nothing is installed in the project)`
    })
  const dlOwn = has(root, 'node_modules/@evilmartians/design-lint/package.json'), dlWhy = appliesHere(root)
  const dlPins = Object.entries(DESIGN_LINT_PINS).map(([k, v]) => `${k} ${v}`).join(', ')
  row('lint rules (design-lint)', 'design-lint', dlOwn,
    'the project\'s own design-lint runs in the health stage.', false,
    (f) => (f ? 'design-lint is installed, but the project is not trusted, so its oxlint config does not run.'
      // a node_modules linked out of the project is said as it is, never "found" or "not installed"
      : dlWhy ? `${dlWhy === NM_LINKED_OUT ? '' : 'design-lint does not apply here: '}${dlWhy}. The Lint rules pull request names a rule for the ESLint, stylelint or Biome the repo has.` : 'design-lint is not in node_modules, so its rules run only with --with-design-lint.'),
    // the opt-in is offered after the first run (the audit skill, step 7), so doctor names no download yet
    (f) => (f ? TRUST(root) : dlWhy ? 'no opt-in: guard the counts with `ds-audit guard <project> --baseline write` (no install)'
      : `${trusted ? '' : 'a person trusts the project (the command is below); '}offered after the first run: once the person has seen the report, a second run with --with-design-lint adds its rules (${Object.entries(DESIGN_LINT_PINS).every(([k, v]) => cachedPin('design-lint', k, v)) ? 'the pinned tools are already in your per-user cache, so nothing is downloaded' : `that run downloads ${dlPins} from the npm registry into a per-user cache outside the repo, if the person agrees`}; nothing is installed in the project)`))

  if (has(root, 'node_modules/astro/package.json') || has(root, 'astro.config.mjs') || has(root, 'astro.config.ts')) row('components (astro)', '@astrojs/compiler', has(root, 'node_modules/@astrojs/compiler/package.json') || has(root, 'node_modules/astro/package.json'),
    'the Astro compiler parses .astro templates.', true,
    (f) => (f ? 'the compiler is installed, but the project is not trusted, so .astro templates are read by regex.' : 'no Astro compiler in node_modules, so .astro templates are read by regex.'),
    (f) => (f ? TRUST(root) : ownInstall('.astro templates are read by regex')))

  if (has(root, 'bin/rails') && has(root, 'config/routes.rb')) row('pages (rails routes)', 'bin/rails routes', has(root, 'Gemfile.lock'),
    'bin/rails routes lists the backend routes.', false,
    (f) => (f ? 'the project is not trusted, so bin/rails does not run and routes are not measured.' : 'Gemfile.lock is missing, so bin/rails cannot run.'),
    (f) => (f ? TRUST(root) : ownInstall('backend routes are not measured', 'gems')))

  if (has(root, 'ace') && has(root, 'start/routes.ts')) row('pages (adonis routes)', 'node ace list:routes', has(root, 'node_modules/@adonisjs/core/package.json'),
    'node ace list:routes lists the backend routes.', false,
    (f) => (f ? 'the project is not trusted, so ace does not run and routes are not measured.' : '@adonisjs/core is not in node_modules, so ace cannot run.'),
    (f) => (f ? TRUST(root) : ownInstall('backend routes are not measured')))

  // the UI stack and scan roots, from the one profile rule (file_scope.py reads files only; no project code runs).
  // Svelte and Vue files are read as text: components, tokens, values and the common props forms (O1893).
  const prof = (() => { try { return JSON.parse(spawnSync('python3', ['-I', join(HERE, 'file_scope.py'), 'profile', root], { encoding: 'utf8', timeout: 60000 }).stdout).profile } catch { return null } })()
  for (const k of ['svelte', 'vue']) if (prof?.stack?.includes(k)) rows.push({ fact: `props (${k})`, tool: 'the audit\'s own scripts', state: 'found', tier: 'fallback',
    why: `.${k} files are read as text (a <style> block plus a template): components, tokens and values are measured; declared props are read from the <script> text (${k === 'svelte' ? '$props() destructuring, export let' : 'defineProps, the props: option'}) and passed props from the template, so a part that declares its props another way is not measured.`, action: null })
  rows.push({ fact: 'tokens values icons graph', tool: 'the audit\'s own scripts', state: 'found', tier: 'full', why: 'source text only; no project code runs.', action: null })
  // what the trust command changes, in one line the person can read before they run it
  const trustFile = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'storybook-workbench', 'trusted-projects')
  return { project: root, engine: pluginInfo(), stack: prof?.stack ?? null, scan_roots: prof?.scanRoots ?? null, trusted, rows, trust_command: trusted ? null : TRUST(root),
    trust_explain: trusted ? null : `It asks you to type yes, then adds this folder's path as one line to ${trustFile}. Nothing else changes; delete that line to undo. It needs a person at a terminal, so an agent cannot trust a project. The path names the installed plugin version: after an update, doctor gives the new one.` }
}

export function formatDoctor(d) {
  const w = (s, n) => String(s ?? '').padEnd(n)
  // each column is as wide as its longest cell plus two spaces, so a long tool name never runs into the state
  const col = (k, head) => Math.max(head.length, ...d.rows.map((r) => String(r[k] ?? '').length)) + 2
  const [cf, ct, cs, ci] = [col('fact', 'fact'), col('tool', 'tool'), col('state', 'state'), col('tier', 'tier')]
  return [
    `doctor: ${d.project} (${d.trusted ? 'trusted' : 'not trusted: tools that run project code stay off'})${d.engine?.version ? `, engine ${d.engine.name} ${d.engine.version}` : ''}`,
    `stack: ${stackLabel(d.stack)} · scan roots: ${d.scan_roots?.length ? d.scan_roots.join(', ') : 'none found (pass --scope)'}`,
    `${w('fact', cf)}${w('tool', ct)}${w('state', cs)}${w('tier', ci)}why`,
    ...d.rows.map((r) => `${w(r.fact, cf)}${w(r.tool, ct)}${w(r.state, cs)}${w(r.tier, ci)}${r.why}${r.action ? `\n${' '.repeat(cf)}→ ${r.action}` : ''}`),
    d.trust_command ? `\nTo raise the tiers, a person runs the trust command at a terminal (an agent must not):\n  ${d.trust_command}\n${d.trust_explain}\nThen run the audit.` : '',
  ].join('\n')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const a = process.argv.slice(2), dir = a.find((x) => !x.startsWith('--'))
  if (!dir) { console.error('Usage: ds-audit doctor <project> [--json]'); process.exit(2) }
  try { const d = doctor(dir); console.log(a.includes('--json') ? JSON.stringify(d, null, 2) : formatDoctor(d)) } catch (e) { console.error(`doctor: ${e?.code === 'ENOENT' && e.path ? `no such file or folder: ${e.path}` : e.message}`); process.exit(2) }
}
