// design-lint-run.mjs — `sbw-audit --with-design-lint`:
// @evilmartians/design-lint and its peers at exact pins, through npx, from the per-user cache, for a trusted
// project whose own design-lint did not run. validate-design-system.sh calls it only then: the client's install is first.
//
//   node design-lint-run.mjs <project> --with-design-lint [--meta <file>] [-- <path> ...]
//       prints the design findings as lint-source.mjs rows (toRows). --meta gets the tool on line 1 ('' when it did not
//       run), then one limits line per line: why it did not run, or what it did not measure.
//   node design-lint-run.mjs --inner <run folder> <config name> <project> [<path> ...]
//       the step npx runs: it links the pinned install into the run folder, then runs that oxlint on the project.
//
// Nothing is written to the project. The oxlint config is the client's own (copied into the run folder) or a generated
// `basic` one, both in the cache, never in the project. There is no own copy of any design-lint rule.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { readSafe } from './safe-write.mjs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isTrusted } from './parse.mjs'
import { CONFINE, CONFINE_ESM, confineRoots, npxCache, npxCacheDir, strangerModules } from './unused-code.mjs'

// beside this file in an export (sb-health/scripts), in the addon in the repo
const LS = await import('./lint-source.mjs').catch(() => import('../addons/sb-tokens/lint-source.mjs'))
const SRC = await import('./sources.mjs').catch(() => import('../addons/sb-tokens/sources.mjs'))
const SELF = fileURLToPath(import.meta.url)

/**
 * The exact versions `--with-design-lint` runs, never a range. design-lint's peer ranges: oxlint >=1.82.0,
 * @tailwindcss/node >=4.1.18.
 * limit: pinned to the versions on this machine (the maintainer's dev install), not checked against the
 * registry (no network). Upgrade: pick the current releases, run design-lint-run.test.mjs and one real run.
 */
export const DESIGN_LINT_PINS = { '@evilmartians/design-lint': '0.2.0', oxlint: '1.90.0', '@tailwindcss/node': '4.3.3' }
export const DESIGN_LINT_TOOL = `design-lint ${DESIGN_LINT_PINS['@evilmartians/design-lint']}`
// the rules the pinned design-lint exports (the keys of its src/rules/index.js, read in the per-user cache).
// A guard line names no other rule. Upgrade: read the list again when the pin moves.
export const DESIGN_LINT_RULES = ['no-arbitrary-radius', 'no-arbitrary-typography', 'no-component-color-override', 'no-dark-variant', 'no-opacity-modifier', 'no-raw-color', 'no-spectral-color', 'no-style-color', 'no-undefined-token', 'no-useless-hover', 'token-constraints']
// design-lint's strict-preset rules: they judge token roles, so they run only with a role policy
const STRICT = ['token-constraints', 'no-component-color-override', 'no-dark-variant', 'no-opacity-modifier']
const MIN_TAILWIND = '4.1.18' // design-lint's own floor (src/policy/load.js MIN_TAILWIND)
const older = (a, b) => {
  const x = a.split('.').map((n) => parseInt(n, 10) || 0), y = b.split('.').map((n) => parseInt(n, 10) || 0)
  const i = [0, 1, 2].find((k) => x[k] !== y[k])
  return i !== undefined && x[i] < y[i]
}
// the repo is untrusted: no link, FIFO, device or file over 4 MB is read (commit review of 092234c8; doctor reads here too)
const readText = (p) => readSafe(p, { max: 4 << 20 })

/** The stack profile the inventory wrote, or null. */
export function stackProfile(root) {
  // SBW_REPORTS: the stage reports' folder (default .storybook); the audit points it at its run folder
  try { return JSON.parse(readFileSync(join(process.env.SBW_REPORTS ? resolve(process.env.SBW_REPORTS) : join(root, '.storybook'), 'project-inventory.json'), 'utf8')).profile ?? null } catch { return null }
}

/**
 * A node_modules that is a link to a folder outside the project. design-lint loads the project's own Tailwind,
 * and this run loads no package from outside the project (stackReason reads it with `inside: root`), so design-lint
 * cannot run; doctor and the run say so in these words, never "not installed".
 */
export const NM_LINKED_OUT = 'node_modules is a link to a folder outside the project, and the audit loads no code from outside the project, so design-lint cannot run (it can when node_modules is a real folder in the project)'
export function nodeModulesLinkedOut(root) {
  try {
    if (!lstatSync(join(root, 'node_modules')).isSymbolicLink()) return false
    const top = realpathSync(root), real = realpathSync(join(root, 'node_modules'))
    return real !== top && !real.startsWith(top + sep)
  } catch { return false }
}

/** Before any run (doctor): why design-lint cannot apply here, or null. The same floor as stackReason, read from the
 * installed tailwindcss and the CSS files, as no inventory has run yet. */
export function appliesHere(root) {
  if (nodeModulesLinkedOut(root)) return NM_LINKED_OUT
  let version = null
  try { const t = readSafe(join(root, 'node_modules/tailwindcss/package.json'), { max: 1 << 20 }); if (t !== null) version = JSON.parse(t).version } catch { /* not JSON */ }
  if (!version) return 'tailwindcss is not installed in the project'
  if (older(version, MIN_TAILWIND)) return `tailwindcss ${version} is older than ${MIN_TAILWIND}`
  if (!tokenFiles(root, ['.']).length) return 'no CSS file with a Tailwind 4 @theme block'
  return null
}

/** Why design-lint cannot read this stack, or null: it needs Tailwind 4.1.18+ installed and a CSS token file. */
export function stackReason(root, profile) {
  if (!profile) return 'no stack profile: .storybook/project-inventory.json (sb-inventory) is not there'
  if (![profile.tokenSource].flat().includes('css')) return `profile.tokenSource is ${JSON.stringify(profile.tokenSource ?? null)}, not a CSS token file`
  if (nodeModulesLinkedOut(root)) return NM_LINKED_OUT
  let version = null
  // a node_modules/tailwindcss/package.json linked to /dev/zero is not read, and the resolver never sees it
  try { const p = join(root, 'node_modules/tailwindcss/package.json'); if (readSafe(p, { inside: root }) !== null) version = JSON.parse(readSafe(createRequire(join(realpathSync(root), 'package.json')).resolve('tailwindcss/package.json'), { inside: root }) ?? '{}').version } catch { /* not installed */ }
  if (!version) return 'tailwindcss is not installed in the project, and design-lint loads the project\'s own Tailwind'
  if (older(version, MIN_TAILWIND)) return `tailwindcss ${version} is older than ${MIN_TAILWIND}`
  return null
}

const cssUnder = (dir) => { try { return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.name.startsWith('.') || e.name === 'node_modules' ? [] : e.isDirectory() ? cssUnder(join(dir, e.name)) : e.isFile() && e.name.endsWith('.css') ? [join(dir, e.name)] : [])) } catch { return [] } }

/** The token stylesheets of a generated config: the Design Panel's theme sources, else the scan roots' Tailwind CSS. */
export function tokenFiles(root, scanRoots = []) {
  let sources = SRC.resolveThemeSources(root)
  // limit: with no Storybook preview to follow, every .css under the scan roots that holds @theme or imports tailwindcss
  // is a source and an entry. Upgrade: follow the app's own CSS entry (layout.tsx, main.tsx).
  if (!sources.files.length) {
    const css = scanRoots.flatMap((r) => cssUnder(join(root, r))).map((f) => relative(root, f)).filter((f) => /@theme\b|@import\s+["']tailwindcss/.test(readText(join(root, f)) ?? ''))
    sources = { files: css, entries: css }
  }
  const files = SRC.lintTokenFiles(root, sources)
  return SRC.hasThemeBlock(root, files) ? files : []
}

const IMPORTS = /\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g
const COPYABLE = new Set(['oxlint', '@evilmartians/design-lint/preset'])

/**
 * The config the pinned run uses. The client's own, when an oxlint config names design-lint: it holds their rule choices
 * and role policy, and the flag already needs trust. It is copied verbatim into the run folder, whose node_modules links
 * to the pinned install, so its bare imports and design-lint's `jsPlugins` specifier resolve there. A client config that
 * imports anything else or reads a file cannot load from the cache: the generated `basic` config runs, and a limits line
 * says why. Returns { config: { name, text, source }, limits } or { reason }.
 */
export function plan(root, profile) {
  const limits = []
  const name = LS.OXLINT_CONFIGS.find((f) => existsSync(join(root, f)))
  const text = name ? readText(join(root, name)) : null
  if (text && LS.wired([text])) {
    const other = [...text.matchAll(IMPORTS)].map((m) => m[1]).filter((s) => !COPYABLE.has(s))
    if (!other.length && !/\brequire\s*\(|import\.meta|readFileSync/.test(text)) {
      // measured on next16-tw4: oxlint matches `overrides[].files` from the config's folder, and the copy sits in the cache.
      // limit: the client's overrides do not apply in the pinned run; allowed_by (client-lint.mjs) reads the literal ones.
      // Upgrade: run the config in place with an ESM resolve hook to the pinned packages; it also needs a way to point
      // design-lint's jsPlugins at the pinned plugin, which oxlint resolves from the config's folder.
      limits.push(`design-lint ran the client's ${name} from the per-user cache: oxlint matches its overrides from the config's folder, so they do not apply there (ignorePatterns may not either); allowed_by applies the literal rule-offs and ignores.`)
      return { config: { name, text, source: `client ${name}` }, limits }
    }
    limits.push(`${name} names design-lint but imports ${other[0] ?? 'a file'}, which a copy in the per-user cache cannot load, so the generated basic config ran instead of it.`)
  }
  const files = tokenFiles(root, profile?.scanRoots ?? [])
  if (!files.length) return { reason: 'design-lint did not run: no Tailwind v4 @theme block with --color-* tokens in the theme sources' }
  const colors = existsSync(join(root, 'design-system/lint/colors.json'))
  // limit: colors.json holds property families (check-property-tokens.py), not design-lint's token-constraints shape, so it is not translated; upgrade: a role map the owner approves
  limits.push(`design-lint strict rules (${STRICT.join(', ')}): no role policy: not measured${colors ? '. design-system/lint/colors.json holds property families for property-token-family, not design-lint roles' : ''}.`)
  const generated = `// generated by storybook-workbench design-lint-run.mjs (--with-design-lint), in the per-user cache, never in the project\nimport { designLint } from "@evilmartians/design-lint/preset";\nexport default await designLint({ preset: "basic", tokenFiles: ${JSON.stringify(files)} });\n`
  return { config: { name: 'oxlint.config.mjs', text: generated, source: 'generated basic' }, limits }
}

/**
 * The npx command, or { reason } when the pinned design-lint cannot run. Opt-in only; a trusted project only (its oxlint
 * config and its Tailwind are project code); a stack design-lint can read only. The cache rules are --with-knip's
 * (unused-code.mjs npxCache). The config is written into the fresh run folder in the cache.
 */
export function designLintCommand(root, { withDesignLint = false, cache = npxCacheDir('design-lint'), paths = [] } = {}) {
  if (!withDesignLint) return { reason: 'design-lint (pinned) is not run without --with-design-lint' }
  if (!isTrusted(root)) return { reason: '--with-design-lint refused: the project is not trusted (design-check.sh --trust), and design-lint runs its oxlint config and loads its Tailwind, which are project code' }
  const stranger = strangerModules(root)
  if (stranger) return { reason: `design-lint did not run: ${stranger}` }
  const profile = stackProfile(root)
  const why = stackReason(root, profile)
  if (why) return { reason: `design-lint did not run: ${why}` }
  const p = plan(root, profile)
  if (p.reason) return p
  const n = npxCache(root, { cache, flag: '--with-design-lint' })
  if (n.reason) return n
  writeFileSync(join(n.cwd, p.config.name), p.config.text, { flag: 'wx' })
  // a scan path that starts with - would read as an oxlint flag
  const scan = (paths.length ? paths : ['.']).map((x) => (x.startsWith('-') ? `./${x}` : x))
  const pkgs = Object.entries(DESIGN_LINT_PINS).map(([k, v]) => `--package=${k}@${v}`)
  return { cmd: 'npx', args: ['--yes', ...pkgs, '--', process.execPath, SELF, '--inner', n.cwd, p.config.name, realpathSync(root), ...scan], cwd: n.cwd, env: n.env, config: p.config.source, limits: p.limits }
}

const removeRun = (dir) => {
  try { if (lstatSync(join(dir, 'node_modules')).isSymbolicLink()) unlinkSync(join(dir, 'node_modules')) } catch { /* no link */ }
  rmSync(dir, { recursive: true, force: true })
}

/** Run the pinned design-lint. Returns { tool, config, findings, limits }; tool is null when it did not run. `spawn` is spawnSync; a test stubs it. */
export function designLintRun(root, { spawn = spawnSync, ...o } = {}) {
  const k = designLintCommand(root, o)
  if (k.reason) return { tool: null, config: null, findings: [], limits: [k.reason] }
  let run
  try { run = spawn(k.cmd, k.args, { cwd: k.cwd, env: k.env, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 600_000, stdio: ['ignore', 'pipe', 'pipe'] }) }
  finally { removeRun(k.cwd) }
  const failed = run.error ? run.error.message : LS.oxlintFailure(run.stdout ?? '', run.stderr ?? '')
  if (failed) return { tool: null, config: k.config, findings: [], limits: [`${DESIGN_LINT_TOOL} (pinned opt-in) failed: ${String(failed).replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 200)}`] }
  return { tool: DESIGN_LINT_TOOL, config: k.config, findings: LS.fromOxlint(run.stdout), limits: k.limits }
}

/**
 * Inside npx: the pinned install is the first oxlint on PATH (npx puts its .bin first). It must sit in
 * <npm cache>/_npx/ and hold every pin, or nothing runs. The run folder's node_modules links to it, and NODE_PATH lets
 * design-lint find the pinned @tailwindcss/node when the project has none (it looks in the project first).
 */
function inner([run, name, root, ...paths]) {
  const cache = process.env.npm_config_cache
  const bin = (process.env.PATH ?? '').split(delimiter).filter(Boolean).map((d) => join(d, 'oxlint')).find((f) => existsSync(f))
  const nm = bin ? dirname(dirname(dirname(realpathSync(bin)))) : null // <node_modules>/oxlint/bin/oxlint
  const ok = nm && cache && !relative(join(realpathSync(cache), '_npx'), nm).startsWith('..')
    && Object.entries(DESIGN_LINT_PINS).every(([k, v]) => { try { return JSON.parse(readFileSync(join(nm, k, 'package.json'), 'utf8')).version === v } catch { return false } })
  if (!ok) { console.error('Error: the pinned design-lint install was not found in the npx cache'); process.exit(2) }
  symlinkSync(nm, join(run, 'node_modules'))
  // (rc scan) every module the pinned run loads resolves in the pinned install, the run folder or the project's own
  // node_modules (its Tailwind and @plugin packages); one in a parent folder's node_modules is refused
  const env = { ...process.env, NODE_PATH: join(run, 'node_modules'), SBW_CONFINE: [nm, realpathSync(run), ...confineRoots(root)].join(delimiter),
    // oxlint may start its JS plugin host as another node process: it is confined too
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${CONFINE}`, `--import=${pathToFileURL(CONFINE_ESM).href}`].filter(Boolean).join(' ') }
  const r = spawnSync(process.execPath, ['--require', CONFINE, '--import', pathToFileURL(CONFINE_ESM).href, join(nm, 'oxlint/bin/oxlint'), '-c', join(run, name), '--format=json', ...paths], { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] })
  process.exit(r.status ?? 1)
}

if (process.argv[1] && realpathSync(process.argv[1]) === SELF) {
  const args = process.argv.slice(2)
  if (args[0] === '--inner') inner(args.slice(1))
  else {
    const cut = args.indexOf('--'), own = cut < 0 ? args : args.slice(0, cut), paths = cut < 0 ? [] : args.slice(cut + 1)
    const meta = own.includes('--meta') ? own[own.indexOf('--meta') + 1] : null
    const root = own.find((a, i) => !a.startsWith('--') && own[i - 1] !== '--meta') ?? '.'
    const r = designLintRun(root, { withDesignLint: own.includes('--with-design-lint'), paths })
    if (meta) writeFileSync(meta, [r.tool ? `${r.tool}\x1f${r.config}` : '', ...r.limits].join('\n') + '\n')
    const rows = LS.toRows(r.findings)
    if (rows) process.stdout.write(`${rows}\n`)
  }
}
