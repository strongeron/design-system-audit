// The oxlint → findings mapping, in one place. `validate-design-system.sh` shells out to it for the
// batch run and the dev server imports it for the watch, so a finding reads the same whichever path
// produced it. Writing this twice is the drift this stack keeps catching in its own work.
//
// Pure except for `runOxlint`, which is the only part that needs a child process.

/** Is this project wired for design-lint? An oxlint config that names the package. */
export function wired(files = []) {
  return files.some((f) => /@evilmartians\/design-lint/.test(f))
}

/** The config files oxlint reads, in the order sb-health tries them. One list, one owner. */
export const OXLINT_CONFIGS = ['oxlint.config.ts', 'oxlint.config.mts']

/** The one line a project needs to get the deterministic source rules. */
const LOCKS = [['pnpm-lock.yaml', 'pnpm add -D'], ['yarn.lock', 'yarn add -D'], ['bun.lock', 'bun add -d'], ['bun.lockb', 'bun add -d']]
export const LINT_PACKAGES = ['@evilmartians/design-lint', 'oxlint', '@tailwindcss/node']
/**
 * (owner test, pre-release 8 on pnpm) The design-lint packages this project cannot load. A package counts as installed when it
 * sits at the top of node_modules or Node resolves it from design-lint's own folder: pnpm keeps a dependency of a
 * dependency (@tailwindcss/node) only in node_modules/.pnpm, which the top-level check missed (LINT_NOT_INSTALLED on a
 * project whose design-lint ran). Reads package.json files only; loads no module.
 */
import { existsSync as _existsSync, realpathSync as _realpathSync } from 'node:fs'
import { basename as _basename, dirname as _dirname, join as _join } from 'node:path'
export function missingLintPackages(root) {
  const top = (p) => _existsSync(_join(root, 'node_modules', p, 'package.json'))
  // pnpm keeps design-lint's peers beside its real path, not at the top level. Walk up from there,
  // the way Node resolves, and check the folder (some packages export no ./package.json).
  let dirs = []
  try {
    let d = _dirname(_realpathSync(_join(root, 'node_modules/@evilmartians/design-lint')))
    while (d !== _dirname(d)) { if (_basename(d) === 'node_modules') dirs.push(d); d = _dirname(d) }
  } catch { /* design-lint is not installed */ }
  const viaDl = (p) => dirs.some((d) => _existsSync(_join(d, p, 'package.json')))
  return LINT_PACKAGES.filter((p) => !top(p) && !viaDl(p))
}
/** The install line in the project's own package manager, read from its lockfile. */
export const installLine = (exists) => `${LOCKS.find(([lock]) => exists(lock))?.[1] ?? 'npm i -D'} ${LINT_PACKAGES.join(' ')}`

const OTHER_LINTERS = {
  // (O1999) every config file name each linter reads; a YAML one is found but its rules are not read (no YAML parser)
  ESLint: ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts', '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml'],
  Biome: ['biome.json', 'biome.jsonc'],
  Stylelint: ['stylelint.config.js', 'stylelint.config.mjs', 'stylelint.config.cjs', '.stylelintrc', '.stylelintrc.json', '.stylelintrc.js', '.stylelintrc.cjs', '.stylelintrc.mjs', '.stylelintrc.yml', '.stylelintrc.yaml'],
  'oxlint JSON': ['.oxlintrc.json'],
}
/** The linters a project already has. Ours sits beside them: it replaces none and edits none. */
export const lintersIn = (exists) => Object.entries(OTHER_LINTERS).flatMap(([name, files]) => files.filter(exists).slice(0, 1).map((file) => ({ name, file })))

/**
 * One state for a project's source rules, from facts read by the caller. `wired` only means a config names
 * the plugin; LINT_OK means oxlint ran and answered. `ran` is null when nothing ran, because running it
 * runs project code. Pure, so each state has a test.
 */
// a file name and oxlint's words come from the project, and an agent reads this: keep them plain and short
const plain = (s) => String(s).replace(/[\p{Cc}\p{Cf}\p{Co}]/gu, ' ').slice(0, 200)

export function lintState({ exists, wiredConfig, otherConfig, theme = { files: [], block: false, aliased: [] }, missing = [], trusted = false, ran = null }) {
  const line = installLine(exists)
  const base = { linters: lintersIn(exists), installLine: line, missing }
  if (wiredConfig) {
    if (missing.length) return { ...base, state: 'LINT_NOT_INSTALLED', config: wiredConfig, says: `${wiredConfig} names design-lint, and ${missing.join(', ')} is not installed, so no source rule runs.`, next: line }
    if (!trusted) return { ...base, state: 'LINT_UNVERIFIED', config: wiredConfig, says: "The config and the packages are there. Nothing ran, because running it runs code from this project.", next: 'design-check.sh --trust, then this check again' }
    if (ran?.error) return { ...base, state: 'LINT_BROKEN', config: wiredConfig, says: 'oxlint could not run, so no source rule ran.', detail: plain(ran.error), next: 'Run `npx --no-install oxlint` to read the cause, and fix it. Until then sb-health uses its built-in rules.' }
    return { ...base, state: 'LINT_OK', config: wiredConfig, says: `oxlint ran and reported ${ran?.findings ?? 0} design findings.`, next: null }
  }
  if (otherConfig) return { ...base, state: 'LINT_CONFLICT', config: otherConfig, says: `${plain(otherConfig)} exists and does not name design-lint. Nothing here rewrites a config you wrote.`, next: 'Add the preset to it by hand: references/adding-a-rule.md shows the shape.' }
  if (!theme.block) return { ...base, state: 'LINT_NO_THEME', says: `No Tailwind v4 @theme block with --color-* tokens in: ${plain(theme.files.join(', ')) || 'no theme source found'}. design-lint cannot load without one.`, next: 'Nothing to install. sb-health keeps its built-in rules, and they work.' }
  if (theme.aliased.length) return { ...base, state: 'LINT_ALIASED_THEME', says: `${plain(theme.aliased.join(', '))} imports CSS through a path alias, and design-lint cannot follow it.`, next: 'A relative @import fixes this. Until then sb-health keeps its built-in rules.' }
  return { ...base, state: 'NO_SOURCE_RULES', says: `Ready to wire: ${plain(theme.files.join(', '))}.`, next: `wire-lint.mjs writes the config, then: ${line}` }
}

export const DESIGN_LINT_INSTALL = 'npm i -D @evilmartians/design-lint oxlint @tailwindcss/node'

/**
 * Is THIS project wired for design-lint? The same question as `wired`, asked of a directory.
 *
 * It lives here because the config-name list belongs with the detector: server.mjs and both
 * installers were about to carry their own copy, and a list kept in three places is the drift this
 * stack keeps catching in its own work.
 */
export function lintWiredAt(root, read) {
  for (const name of OXLINT_CONFIGS) {
    try { if (wired([read(name)])) return true } catch { /* no config */ }
  }
  return false
}

/**
 * oxlint's `--format=json` diagnostics as findings. A rule that is not `design(...)` is skipped, so a
 * project linting other things does not get them filed as design findings.
 */
export function fromOxlint(json) {
  let doc = json
  if (typeof json === 'string') {
    try { doc = JSON.parse(json) } catch { return [] }
  }
  const out = []
  for (const x of doc?.diagnostics ?? []) {
    const code = x.code ?? ''
    const restricted = /no-restricted-imports/.test(code)
    if (!code.startsWith('design(') && !restricted) continue
    const span = x.labels?.[0]?.span ?? {}
    out.push({
      kind: restricted ? 'no-restricted-imports' : code.slice('design('.length).replace(/\)$/, ''),
      severity: x.severity ?? 'error',
      file: x.filename ?? '',
      line: span.line ?? '',
      message: String(x.message ?? '').split(/\s+/).join(' ').trim(),
      fix: 'See the design-lint rule guide',
    })
  }
  return out
}

/**
 * Why oxlint did not run, or null when it did. oxlint writes its JSON report whatever it finds, so no
 * report means it never linted: a config it cannot load (text on stdout), or not installed (npx, on stderr).
 */
export function oxlintFailure(stdout = '', stderr = '', err = null) {
  try { if (Array.isArray(JSON.parse(stdout)?.diagnostics)) return null } catch { /* not a report */ }
  const lines = `${stdout}\n${stderr}`.split('\n').map((l) => l.replace(/^[\s|]*/, '')).filter(Boolean)
  return lines.find((l) => /Error: |npm error|not found/.test(l)) ?? lines[0] ?? err?.message?.split('\n')[0] ?? 'oxlint produced no output'
}

/** The field separator the shell reads. ASCII unit separator, for the reason `toRows` records. */
export const SEP = '\x1f'
/** One row for validate-design-system.sh. A field holds project text (a file name, a CSS value), so a line break or the
 * separator inside it would start a forged row: every control character becomes a space. */
export const row = (fields) => fields.map((v) => String(v ?? '').replace(/[\x00-\x1f\x7f]/g, ' ')).join(SEP)
/**
 * The rows the shell reads, one finding per line, fields separated by \x1f.
 *
 * NOT a tab. Bash counts a tab as IFS whitespace and collapses a run of them, so a finding with no
 * `file` or no `line` — `fromOxlint` writes '' for both when a diagnostic carries no span — shifts
 * every later field left and files the MESSAGE as the file path. Measured through the real loop:
 * `no-raw-color\terror\t\t\tmsg here` reads back as file=[msg here] line=[] message=[]. The
 * contracts reader learned this first (O26); this is the same lesson in the same script.
 */
export function toRows(findings) {
  return findings.map((f) => row([f.kind, f.severity, f.file, f.line, f.message])).join('\n')
}

/**
 * Run oxlint over `paths` and return its design findings. Resolves to [] when oxlint is absent or the
 * project is not wired: a watch that throws would take the dev server down with it.
 */
export async function runOxlint(root, paths, { execFile } = {}) {
  if (!execFile || !paths?.length) return []
  return new Promise((resolve) => {
    // oxlint exits non-zero whenever it reports anything, which is not an error for us
    execFile('npx', ['--no-install', 'oxlint', '--format=json', ...paths], { cwd: root, maxBuffer: 32 * 1024 * 1024 },
      (_err, stdout) => resolve(fromOxlint(stdout || '')))
  })
}

// CLI: `node lint-source.mjs <oxlint.json>` prints the rows validate-design-system.sh reads. The shell
// and the dev server therefore share one mapping rather than keeping a copy each.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop() ?? '')) {
  const file = process.argv[2]
  if (file) {
    const { readFileSync } = await import('node:fs')
    let raw = ''
    try { raw = readFileSync(file, 'utf8') } catch { raw = '' }
    const rows = toRows(fromOxlint(raw))
    if (rows) process.stdout.write(`${rows}\n`)
  }
}
