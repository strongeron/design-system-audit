// unused-code.mjs — unused parts (our own check, source 'audit') and unused files, exports, types and packages (Knip,
// source 'knip').
//
//   node unused-code.mjs <project>     prints Knip's { tool, reason?, records, counts, limits? }
//
// ownUnused() reads the inventory's dead list (export-run.mjs calls it); it adds no second dead rule.
// Knip reads the project's config, which is project code, so it runs only for a project on the trust list
// (design-check.sh --trust), and only from a real path inside node_modules/knip/. It installs nothing into the project.
// With no Knip, or no trust, `tool` is null and `reason` says why.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { gitSafe, readSafe, within } from './safe-write.mjs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isTrusted, scopesOf, stillTrusted, walk } from './parse.mjs'

const KINDS = { exports: 'export', types: 'type', dependencies: 'dependency', devDependencies: 'devDependency', unlisted: 'unlisted' }

/** Knip's JSON report as flat records. Knip 5 lists unused files at the top; Knip 6 lists them in each row. */
export function mapKnip(report) {
  const records = (report.files ?? []).map((file) => ({ kind: 'file', file, name: basename(file, extname(file)) }))
  for (const row of report.issues ?? []) {
    if (row.files?.length) records.push({ kind: 'file', file: row.file, name: basename(row.file, extname(row.file)) })
    for (const [key, kind] of Object.entries(KINDS))
      for (const item of row[key] ?? []) records.push({ kind, file: row.file, name: item.name, ...(item.line ? { line: item.line } : {}) })
  }
  // the audit's own run folders are never project code: a record under .ui-audit/ is dropped
  return records.filter((r) => !/^\.ui-audit(\/|$)/.test(r.file)).sort((a, b) => a.file.localeCompare(b.file) || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
}

/**
 * `certain`: no other file mentions the name. `likely`: one does, so a use that Knip cannot follow may exist.
 * `unverifiable`: there is no file list to search (`texts` is null).
 * An export or a type must match a whole identifier; a file or a package name may sit anywhere in a text.
 */
export function withConfidence(records, texts) {
  if (!texts) return records.map((r) => ({ ...r, confidence: 'unverifiable' }))
  const words = new Map() // identifier → up to 4 code files that hold it
  for (const [file, text] of texts) if (CODE.test(file))
    for (const w of new Set(text.match(/[A-Za-z_$][\w$]*/g))) { const s = words.get(w) ?? words.set(w, new Set()).get(w); if (s.size < 4) s.add(file) }
  // the other files that name it, at most 3: a `likely` finding says where to look (a story is often the one).
  // only a code file counts; a doc (.md, .mdx) that names a part does not use it. A package keeps every
  // text: a CI file or a Dockerfile that runs it is a use.
  const namedIn = (r) => {
    if (['export', 'type', 'component'].includes(r.kind)) return [...(words.get(r.name) ?? [])].filter((f) => f !== r.file).slice(0, 3)
    const out = [], pkg = PACKAGE_KINDS.has(r.kind)
    for (const [file, text] of texts) if (file !== r.file && (pkg || CODE.test(file)) && text.includes(r.name) && out.push(file) >= 3) break
    return out
  }
  return records.map((r) => { const n = namedIn(r); return n.length ? { ...r, confidence: 'likely', named_in: n } : { ...r, confidence: 'certain' } })
}

// A code file: source, markup, styles and JSON config. Not a doc (.md, .mdx, .txt) or any other text.
const CODE = /\.(?:[cm]?[jt]sx?|mts|cts|vue|svelte|astro|html?|erb|rb|py|css|scss|sass|less|json)$/
const PACKAGE_KINDS = new Set(['dependency', 'devDependency', 'unlisted'])
// Not searched for a mention: the package list itself, lockfiles, and the reports this bundle writes.
const SKIP = /(^|\/)(package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Gemfile\.lock)$|^\.storybook\/.*\.json$/

/** The git top level of `root` (a hoisted workspace keeps node_modules there), or null. gitSafe, as trackedTexts. */
function gitTop(root) { return gitSafe(root, ['rev-parse', '--show-toplevel'])?.trim() || null }

/**
 * Every tracked text file under 512 KB, or null when git cannot list them. The repo is untrusted: its config may name an
 * fsmonitor or a hook that git would run, so git runs through gitSafe (safe-write.mjs): no outside config, no fsmonitor, hooks, lazy fetch or partial clone.
 */
export function trackedTexts(root) {
  const out = gitSafe(root, ['ls-files', '-z'], { maxBuffer: 1 << 28 })
  if (out === null) return null
  const names = out.split('\0').filter(Boolean)
  const texts = new Map()
  for (const name of names) {
    if (SKIP.test(name)) continue
    // a tracked symlink (to /dev/zero, or out of the project) is not read; nor a file under a linked
    // folder whose real path leaves the project
    const text = readSafe(join(root, name), { max: 512 * 1024, inside: root })
    if (text !== null && !text.includes('\0')) texts.set(name, text)
  }
  return texts
}

/**
 * A test, a story or a Storybook config file is loaded by its runner (Jest, Storybook), not imported, so it is never an
 * unused file. Knip says it is when it could not load that runner's config (grafana: 347 files, most of them tests and
 * stories). Such records are dropped and counted. With no scope (python cannot say), nothing is dropped and a limit says so.
 */
export function dropRunnerFiles(records, scope) {
  if (!scope) return { records, limits: ['Unused files are not checked against the file scope (file_scope.py did not run), so a test or a story may be listed.'] }
  const runner = (r) => r.kind === 'file' && ['story', 'test', 'workbench'].includes(scope.get(r.file))
  const left = records.filter((r) => !runner(r)), n = records.length - left.length
  return { records: left, limits: n ? [`${n} file record(s) left out: Knip named a test, a story or a Storybook config file as unused; its runner loads it.`] : [] }
}

const IMPORT = /\b(?:import|export)\s+(?:type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]/g
const stem = (p) => p.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '')

/**
 * What a test, a story or a Storybook config file uses (`runners`: path → text, paths relative to the project). Knip
 * does not follow such a file when it cannot load its runner's config (grafana: Jest, Storybook), so an export, a file
 * or a package only they use reads as unused. Such a record is used: dropped and counted. A package counts as used
 * when a runner names it in any string (`loader: 'expose-loader'` in .storybook/main.ts). limit: a relative
 * specifier is resolved by path; an alias or a barrel re-export is not followed.
 */
export function dropRunnerUses(records, runners) {
  const named = new Map(), files = new Set()
  for (const [file, text] of runners) {
    for (const m of text.matchAll(IMPORT)) {
      const spec = m[2] ?? m[3] ?? m[4]
      if (!spec?.startsWith('.')) continue
      const target = stem(join(dirname(file), spec))
      files.add(target)
      const inner = /\{([^}]*)\}/.exec(m[1] ?? '')?.[1] ?? ''
      for (const s of inner.split(',')) { const n = s.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]; if (n) named.set(`${target}#${n}`, file) }
    }
  }
  const used = (r) => {
    if (r.kind === 'export' || r.kind === 'type') return named.has(`${stem(r.file)}#${r.name}`)
    if (r.kind === 'file') return files.has(stem(r.file))
    const pkg = new RegExp(`['"]${r.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(/[^'"]*)?['"]`)
    return [...runners.values()].some((t) => pkg.test(t))
  }
  const left = records.filter((r) => !used(r)), n = records.length - left.length
  return { records: left, limits: n ? [`${n} record(s) left out: a test, a story or a Storybook config file uses them (an import, or a package named in .storybook/main.*), and Knip did not follow that file.`] : [] }
}

/** The project's test, story and Storybook config files with their text, or null when file_scope.py cannot say. */
function runnerTexts(root) {
  const all = walk(root).map((f) => relative(root, f))
  const scope = scopesOf(root, all)
  if (!scope) return null
  return new Map(all.filter((f) => ['story', 'test', 'workbench'].includes(scope.get(f))).map((f) => { try { return [f, readFileSync(join(root, f), 'utf8')] } catch { return [f, ''] } }))
}

/**
 * Stacks (profile.router) where a truth sample of the sbw check passed 90% on n >= 10. Elsewhere a record is `likely` at most.
 * limit: empty until a truth round grades sbw unused records per stack; add the router name of each stack that passes.
 */
export const VALIDATED_STACKS = []

export const OWN_LIMITS = [
  'Unused parts (source audit) come from the inventory\'s dead list: a part no other app file imports. The rule does not follow an aliased import it cannot resolve, a renamed re-export, a part reached through data or a registry, or a .jsx file the scan does not declare parts from; two parts with one name share their mentions.',
]

/**
 * Unused parts from the inventory's own dead list: one record per part the dead
 * file declares (usage.declared), else one named by the file. A `mounted` file (a page the router loads, a redirect())
 * is never listed. Confidence: `certain` only when the parser ran, the tsGraph ran, no other tracked file names the part,
 * the scope is `app` and the stack is validated; `likely` otherwise; `unverifiable` with no file list (`texts` null).
 */
export function ownUnused({ dead, runnerDead = [], declared = {}, declaredAt = {}, parser, tsGraph, texts, stack }) {
  const byFile = {}
  for (const [name, file] of Object.entries(declared)) (byFile[file] ??= []).push(name)
  // a dead file that declares no part is listed by its file name only when that name is a component name
  // (PascalCase). A file route's param file ($recoveryToken.tsx: TanStack mounts src/routes/** itself) and a dotted or
  // lower-case file (.__pr_check.tsx) are not components; they are counted in a limits line instead.
  const FILE_ROUTE = /(^|\/)routes\/(.*\/)?[$_][^/]*\.[jt]sx?$/, COMPONENT = /^[A-Z][A-Za-z0-9]*$/
  let skipped = 0
  const named = (d) => { if (byFile[d.file]) return byFile[d.file].sort(); const stem = basename(d.file, extname(d.file)); if (FILE_ROUTE.test(d.file) || !COMPONENT.test(stem)) { skipped++; return [] } return [stem] }
  // a file of a runner's scope (file_scope.py story, test, workbench: *.test.*, __tests__/, __stories__/)
  // is loaded by its runner, so a part it defines is no app part and no finding; the inventory's runnerDead lists the
  // story and workbench files it left out of dead. Both are counted in a limits line.
  const RUNNER = ['story', 'test', 'workbench'], runner = [...dead.filter((d) => RUNNER.includes(d.scope)), ...runnerDead].length
  const recs = dead.filter((d) => d.scope !== 'mounted' && !RUNNER.includes(d.scope)).flatMap((d) => named(d).map((name) => ({
    source: 'audit', kind: 'component', name, file: d.file, ...(declaredAt[name] && declared[name] === d.file ? { line: declaredAt[name] } : {}), scope: d.scope,
  })))
  const strong = parser && tsGraph && VALIDATED_STACKS.includes(stack)
  const records = withConfidence(recs, texts).map(({ scope, ...r }) => ({ ...r, confidence: r.confidence === 'certain' && !(strong && scope === 'app') ? 'likely' : r.confidence }))
  const counts = { component_certain: 0, component_likely: 0, component_unverifiable: 0 }
  for (const r of records) counts[`component_${r.confidence}`]++
  const limits = [...OWN_LIMITS, ...(runner ? [`${runner} file(s) that no app file imports are in a story or test file or folder (file_scope.py scope story, test or workbench, such as a __stories__/ or __tests__/ folder), so their parts are not listed as unused components: a runner loads them, and they are no app part.`] : []), ...(skipped ? [`${skipped} dead file(s) that declare no part and whose name is not a component name (a file route like $param.tsx, a dotted or lower-case file) are not listed as unused components.`] : []),
    ...(texts ? [] : ['Every sbw record is unverifiable: git could not list the tracked files, so no mention was searched.']),
    ...(strong ? [] : [`audit records are likely at most: ${[!parser && 'the regex path ran (no parser)', !tsGraph && 'the checker graph did not run', !VALIDATED_STACKS.includes(stack) && `no truth sample has validated this stack (${stack ?? 'unknown'})`].filter(Boolean).join('; ')}.`])]
  return { records, counts, limits }
}

/**
 * The one Knip version `--with-knip` runs when the project has none: exact, never a range.
 * limit: 6.14.2 is the newest Knip on this machine (grafana-source) and the one the Knip 6 mapping was tested on; it was
 * not checked against the registry (no network). Upgrade: pick the current release, run unused-code.test.mjs and one real run.
 */
export const KNIP_PIN = '6.14.2'

/**
 * The Knip command, or { reason } when Knip cannot run. The project's own Knip comes first. With `withKnip` and no project
 * Knip, npx runs KNIP_PIN with a per-user npm cache outside the project (`cache`, default ~/.cache/storybook-workbench/knip,
 * 0700, refused when another user owns it or others may write it), in a fresh 0700 folder inside that cache that holds an
 * empty package.json and is npm's prefix (so npm never walks up to a planted package.json or .npmrc), with no user or
 * global .npmrc (/dev/null) and the public registry pinned. No package.json, lockfile or
 * node_modules in the project changes; Knip reads the project through `--directory`. Without `withKnip` nothing is fetched.
 * limit: the pinned tarball's integrity is npm's own registry check only (no lockfile hash of ours). Upgrade: pin the
 * tarball's sha512 and pass it through a one-package lockfile in the temp folder.
 */
export function knipCommand(root, { withKnip = false, cache = npxCacheDir('knip') } = {}) {
  const flags = ['--reporter', 'json', '--no-exit-code', '--no-progress']
  if (!isTrusted(root)) return { reason: withKnip ? '--with-knip refused: the project is not trusted (design-check.sh --trust), and Knip reads its config, which is project code' : 'the project is not trusted (design-check.sh --trust)' }
  const stranger = strangerModules(root)
  if (stranger) return { reason: `Knip did not run: ${stranger}` }
  try {
    const require = createRequire(join(realpathSync(root), 'package.json'))
    // Knip from 5.76 on has an `exports` map with no ./package.json, so resolve its entry and take the folder.
    const dir = realpathSync(require.resolve('knip')).match(/^(.*[\\/]node_modules[\\/]knip)[\\/]/)
    if (!dir) throw new Error('outside node_modules')
    // a knip in a parent folder's node_modules (another user's /tmp/node_modules) is not the project's
    // a knip only a parent folder has is not the project's; the project's own node_modules counts at its real
    // path (a linked or shared install)
    if (!confineRoots(root).some((t) => within(dir[1], t))) throw new Error('outside the project')
    const pkgPath = join(dir[1], 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    // every module Knip loads must resolve in the project or its git top, native bindings too
    return { cmd: process.execPath, args: ['--require', CONFINE, '--import', pathToFileURL(CONFINE_ESM).href, join(dirname(pkgPath), pkg.bin.knip), ...flags], cwd: root, env: { ...process.env, SBW_CONFINE: confineRoots(root).join(delimiter) }, version: pkg.version }
  } catch {
    if (!withKnip) return { reason: 'the project has no knip in node_modules (pass --with-knip to run a pinned Knip)' }
  }
  const n = npxCache(root, { cache, flag: '--with-knip', pins: { knip: KNIP_PIN } })
  if (n.reason) return n
  // npx runs this file's --knip-pinned step, which refuses a Knip whose installed version is not KNIP_PIN (as
  // design-lint-run.mjs does for its pins), then runs that Knip
  return { cmd: 'npx', args: ['--yes', `--package=knip@${KNIP_PIN}`, '--', process.execPath, fileURLToPath(import.meta.url), '--knip-pinned', KNIP_PIN, '--directory', realpathSync(root), ...flags], ...n, version: `${KNIP_PIN} (pinned, npx)` }
}

/** The per-user npx cache of an opt-in pinned tool: `<XDG_CACHE_HOME or ~/.cache>/storybook-workbench/<name>`. */
export const CONFINE = join(dirname(fileURLToPath(import.meta.url)), 'confine-require.cjs'), CONFINE_ESM = join(dirname(fileURLToPath(import.meta.url)), 'confine-import.mjs')
// the project and its git top, with the real folder of each one's own node_modules (a linked or shared install keeps
// the real files elsewhere); a package only a parent folder has is refused
const realOr = (p) => { try { return realpathSync(p) } catch { return null } }
// pnpm keeps each package and native binding in node_modules/.pnpm/<name>, which may itself link elsewhere
export const confineRoots = (root) => [root, gitTop(root)].filter(Boolean).flatMap((t) => [t, realOr(join(t, 'node_modules')), realOr(join(t, 'node_modules/.pnpm'))]).filter(Boolean)

/**
 * A reason to refuse when a node_modules above the project or its git top belongs to another user or others may
 * write it (/tmp/node_modules), else null. Loaders inside Knip and design-lint (jiti, Tailwind's @plugin) resolve bare
 * names with their own resolver, which walks those folders, and some run the file without a hook seeing it (security
 * scan of pre-release 21, F3, F4). A node_modules the person owns and only they may write (~/node_modules) is their own.
 * ponytail: on Windows (no getuid) nothing is refused; the confine hooks are the only guard there.
 */
export function strangerModules(root) {
  if (typeof process.getuid !== 'function') return null
  const uid = process.getuid(), seen = new Set()
  for (const top of [realOr(root), gitTop(root)].filter(Boolean)) {
    for (let d = dirname(top); !seen.has(d); d = dirname(d)) {
      seen.add(d)
      // a folder others may write (a sticky /tmp too) can get a node_modules after this check, so it is refused
      // as well; root's own folders (/, /Users) are fine
      let dir; try { dir = statSync(d) } catch { continue }
      if ((dir.uid !== uid && dir.uid !== 0) || (dir.mode & 0o022)) return `a folder above the project (${d}) belongs to another user or others may write it, so a node_modules a tool's loader reads can appear in it; audit a copy of the project in a folder of your own`
      let st; try { st = statSync(join(d, 'node_modules')) } catch { continue }
      if (st.uid !== uid || (st.mode & 0o022)) return `a node_modules folder above the project (${join(d, 'node_modules')}) belongs to another user or others may write it, and a tool's loader could run a package from it; remove it or audit a copy of the project in a folder of your own`
    }
  }
  return null
}

export const npxCacheDir = (name) => join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'storybook-workbench', name)

/**
 * A fresh working folder for `npx --yes --package=<exact pin>`, or { reason } (`flag` names the option in it). The cache
 * must sit outside the project, be owned by this user and be writable by no one else (0700 when created). The folder is a
 * mkdtemp inside it with an empty package.json, and it is npm's prefix, so npm never walks up to a planted package.json
 * or .npmrc; no user or global .npmrc is read (two empty files in that folder) and the public registry is pinned. Used by --with-knip and
 * --with-design-lint (design-lint-run.mjs). A cache this process may not write (EPERM, EACCES, EROFS: a sandbox) gives a reason that
 * names the folder and the fix, not a throw. With `pins` ({ package: exact version }) all in the cache already, npm runs
 * prefer-offline, so a run with no network can still start the cached pin.
 */
export function npxCache(root, { cache, flag, pins = {} }) {
  if (!relative(realpathSync(root), resolve(cache)).startsWith('..')) return { reason: `${flag} refused: the npx cache must be outside the project` }
  let cwd
  try {
    mkdirSync(cache, { recursive: true, mode: 0o700 })
    const st = statSync(cache)
    if ((process.getuid && st.uid !== process.getuid()) || st.mode & 0o022) return { reason: `${flag} refused: the npx cache ${tilde(cache)} is not owned by this user or others may write it` }
    cwd = mkdtempSync(join(cache, 'run-'))
    writeFileSync(join(cwd, 'package.json'), '{}\n')
    // two empty npmrc files of our own: npm 10.9 refuses one path for both ("double-loading config /dev/null as global")
    for (const f of ['user.npmrc', 'global.npmrc']) writeFileSync(join(cwd, f), '')
  } catch (e) {
    // (O1904) a sandbox (Codex workspace-write) may refuse a write outside the workspace; say so, not "did not run"
    if (!['EPERM', 'EACCES', 'EROFS'].includes(e.code)) throw e
    return { reason: `${flag} could not run: the npx cache ${tilde(cache)} is not writable here (${e.code}). A sandbox (such as Codex workspace-write) may block it: run \`sbw-audit run <project> ${flag}\` in your own terminal, or allow that folder` }
  }
  // every pin already in the cache: npm reads its cached metadata and needs no network (a sandbox may have none).
  // prefer-offline, not offline: a cache entry npm cannot use still falls back to the registry.
  const cached = Object.keys(pins).length > 0 && Object.entries(pins).every(([pkg, pin]) => cachedPin(cache, pkg, pin))
  const env = { ...process.env, npm_config_cache: cache, npm_config_prefix: cwd, npm_config_local_prefix: cwd, npm_config_registry: 'https://registry.npmjs.org/', npm_config_userconfig: join(cwd, 'user.npmrc'), npm_config_globalconfig: join(cwd, 'global.npmrc'), npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false', ...(cached ? { npm_config_prefer_offline: 'true' } : {}) }
  return { cwd, env, cached }
}

/** Is `pkg` at exactly `pin` already installed by an earlier npx run in this cache? Then a run downloads nothing. */
export const cachedPin = (cache, pkg, pin) => {
  const base = join(cache, '_npx')
  try { return readdirSync(base).some((d) => { try { return JSON.parse(readFileSync(join(base, d, 'node_modules', pkg, 'package.json'), 'utf8')).version === pin } catch { return false } }) } catch { return false }
}

/** The nearest existing folder of `dir` is writable by this user (access(2); a sandbox may still refuse a write). */
export const cacheWritable = (dir) => {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(d)) { try { accessSync(d, constants.W_OK); return true } catch { return false } }
    if (d === dirname(d)) return false
  }
}

// a home path is shown as ~ (a reason reaches the report)
const tilde = (p) => (homedir() && homedir() !== '/' ? p.split(homedir()).join('~') : p)

/**
 * Knip calls a file unused when no import reaches it, but tooling may still load it: a
 * package.json script (`tsc electron/main.ts`), a bundler alias template (`purchases.${target}.ts` in vite.config.ts) or
 * editor config (`.vscode/settings.json` prettier.configPath). A file such a config names (its path, its path with no
 * extension, or that path with its last dot part gone, for an alias template) is left out and counted.
 */
const TOOLING = ['package.json', 'vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vitest.config.ts', 'webpack.config.js', 'electron-builder.json', 'electron-builder.yml', 'tsconfig.json', '.vscode/settings.json', '.vscode/launch.json', 'Procfile', 'Makefile', 'turbo.json', 'nx.json']
export function dropToolingFiles(records, root) {
  const texts = TOOLING.map((f) => readSafe(join(root, f), { max: 1 << 20, inside: root })).filter(Boolean)
  if (!texts.length) return { records, limits: [] }
  const named = (file) => {
    const noExt = file.replace(/\.[^./]+$/, ''), noPart = noExt.replace(/\.[^./]+$/, '')
    // an alias template names the file without its platform part, and a regex alias may start from any folder
    // (`/^.*\/convenience\/purchases\/purchases$/`): the last 2 or more folders of that path count too
    const segs = noPart !== noExt ? noPart.split('/') : []
    const tails = segs.slice(0, -1).map((_, i) => segs.slice(i).join('/')).filter((t) => t.split('/').length >= 2)
    const cands = [...new Set([file, noExt, noPart !== noExt ? noPart : null, ...tails].filter(Boolean))]
    // a regex alias writes the path with escaped slashes (`/^.*\\/convenience\\/purchases\\/purchases$/`)
    return texts.some((t) => cands.some((c) => t.includes(c) || t.includes(c.replace(/\//g, '\\/'))))
  }
  const left = records.filter((r) => !(r.kind === 'file' && named(r.file))), n = records.length - left.length
  return { records: left, limits: n ? [`${n} file record(s) left out: a package.json script, a bundler config or editor config names them, so tooling loads them although no import does.`] : [] }
}

// sandboxes refuse these: no network, or no write outside the workspace
const SANDBOXED = /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|ETIMEDOUT|EPERM|EACCES|EROFS)\b/
const KNIP_TIMEOUT = 300_000

/** Why a Knip run gave no report, in one line: the cause first, then, for the pinned npx run, what a person can do. */
export function failure(run, e, k) {
  if (run.error?.code === 'ETIMEDOUT') return `it did not finish in ${KNIP_TIMEOUT / 1000} s and was stopped`
  if (run.error?.code === 'ENOENT') return `${basename(k.cmd)} was not found on PATH`
  // Knip's own error line says more than "Command failed"; npm's says why npx failed. npm's "complete log" line and
  // node's version line say nothing, and the log line holds a home path.
  const lines = `${run.stderr ?? ''}\n${e.message}`.split('\n').map((l) => l.trim()).filter((l) => l && !/complete log of this run|^Node\.js v\d/.test(l))
  // npm's code line and its first line that says what failed ("request to … failed, reason: …")
  const npmSaid = lines.filter((l) => /^npm (error|ERR!)/.test(l)).map((l) => l.replace(/^npm (error|ERR!)\s*/, ''))
  const npm = [npmSaid.find((l) => /^code /.test(l)), npmSaid.find((l) => /failed|reason:|not permitted|denied/i.test(l))].filter(Boolean).join('; ')
  const said = tilde(lines.find((l) => /^\w*error/i.test(l)) ?? (npm || lines.at(-1))).slice(0, 200)
  if (k.cmd !== 'npx' || !SANDBOXED.test(run.stderr ?? '')) return said
  return `${said}. ${k.cached ? '' : `The pinned Knip ${KNIP_PIN} is not in the per-user cache yet, so npx needed the npm registry. `}A sandbox with no network or no write outside the workspace (such as Codex workspace-write) may cause this: run \`sbw-audit run <project> --with-knip\` in your own terminal`
}

/** Run Knip (knipCommand). Returns { tool, reason } with no records when it cannot run. `spawn` is spawnSync; a test stubs it. */
export function unusedCode(root, { withKnip = false, cache, spawn = spawnSync } = {}) {
  const k = knipCommand(root, { withKnip, cache })
  if (k.reason) return { tool: null, reason: k.reason }
  const { version } = k
  // spawnSync, not execFileSync: a run that exits 0 still has a stderr to read.
  // (rc scan) the folder Knip runs in must still be the one trusted
  if (!stillTrusted(root)) return { tool: null, reason: 'the project folder changed after the trust check, so Knip did not run' }
  const run = spawn(k.cmd, k.args, { cwd: k.cwd, env: k.env, encoding: 'utf8', maxBuffer: 1 << 28, timeout: KNIP_TIMEOUT, stdio: ['ignore', 'pipe', 'pipe'] })
  let report
  try {
    if (run.error) throw run.error
    if (run.status !== 0) throw new Error(`Command failed with exit ${run.status ?? run.signal}`)
    report = JSON.parse(run.stdout.slice(run.stdout.indexOf('{')))
  } catch (e) {
    return { tool: null, reason: `knip ${version} did not give a report: ${failure(run, e, k)}` }
  }
  // Knip 6 exits 0 after "ERROR: Error loading <config>": a plugin's entries are missing, so a use may be missing too.
  const loadError = run.stderr?.match(/^.*Error loading .*$/m)?.[0].trim().slice(0, 200)
  const mapped = mapKnip(report)
  const kept = dropRunnerFiles(mapped, scopesOf(root, [...new Set(mapped.filter((r) => r.kind === 'file').map((r) => r.file))]))
  const runners = runnerTexts(root)
  const tooling = dropToolingFiles(kept.records, root)
  kept.records = tooling.records; kept.limits = [...kept.limits, ...tooling.limits]
  const usedByRunners = runners ? dropRunnerUses(kept.records, runners) : { records: kept.records, limits: ['Records are not checked against what tests and stories use (file_scope.py did not run), so a use only a test or a story makes may be missing.'] }
  const records = withConfidence(usedByRunners.records, loadError ? null : trackedTexts(root))
  const counts = {}
  for (const r of records) counts[`${r.kind}_${r.confidence}`] = (counts[`${r.kind}_${r.confidence}`] ?? 0) + 1
  return {
    tool: `knip ${version}`, records, counts: Object.fromEntries(Object.entries(counts).sort()),
    ...(loadError || kept.limits.length || usedByRunners.limits.length ? { limits: [...(loadError ? [`Every record is unverifiable: Knip could not load a config file, so a use it would follow may be missing. Knip said: ${loadError}`] : []), ...kept.limits, ...usedByRunners.limits] } : {}),
  }
}

/** Inside npx: the first `knip` on PATH (npx puts its .bin first) must be the pinned version, or nothing runs. */
export function pinnedKnip(pin, path = process.env.PATH ?? '') {
  for (const d of path.split(':')) {
    let bin; try { bin = realpathSync(join(d, 'knip')) } catch { continue }
    for (let p = dirname(bin); p !== dirname(p); p = dirname(p)) {
      try { const pkg = JSON.parse(readFileSync(join(p, 'package.json'), 'utf8')); if (pkg.name === 'knip') return pkg.version === pin ? { bin, modules: dirname(p) } : { reason: `knip ${pkg.version} is not the pinned ${pin}` } } catch {}
    }
    return { reason: 'the knip on PATH is not inside a knip package' }
  }
  return { reason: 'no knip on PATH' }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === '--knip-pinned') {
  const k = pinnedKnip(process.argv[3])
  if (k.reason) { console.error(`Error: ${k.reason}`); process.exit(2) }
  // the pinned Knip loads its modules from its own npx folder and reads the project; nothing else resolves
  const dir = process.argv[process.argv.indexOf('--directory') + 1]
  const r = spawnSync(process.execPath, ['--require', CONFINE, '--import', pathToFileURL(CONFINE_ESM).href, k.bin, ...process.argv.slice(4)], { stdio: 'inherit', env: { ...process.env, SBW_CONFINE: [k.modules, ...(dir ? confineRoots(dir) : [])].join(delimiter) } })
  process.exit(r.status ?? 2)
} else if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  console.log(JSON.stringify(unusedCode(args.find((a) => !a.startsWith('--')) ?? '.', { withKnip: args.includes('--with-knip') })))
}
