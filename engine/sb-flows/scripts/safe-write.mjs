// safe-write.mjs — write a file in a folder the scanned repo controls.
// The repo can commit a symlink at the output name, at a fixed temp name, or as the folder itself. So:
// refuse an output that is a symlink or not a regular file, refuse a folder whose real path leaves `within`,
// write a temp file with a random name and an exclusive create ('wx'), then rename it over the output.
// readSafe is the read side: a link, a FIFO or a device (a link to /dev/zero reads forever) and a file over
// the size cap are not read.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { devNull } from 'node:os'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join, resolve, sep } from 'node:path'

export function writeSafe(path, text, { within } = {}) {
  const dir = dirname(resolve(path))
  if (within) {
    const real = realpathSync(dir), base = realpathSync(within)
    if (real !== base && !real.startsWith(base + sep)) throw new Error(`refused: ${dir} leaves ${within} through a symlink`)
  }
  let st = null
  try { st = lstatSync(path) } catch (e) { if (e.code !== 'ENOENT') throw e }
  if (st && !st.isFile()) throw new Error(`refused: ${path} is a symlink or not a regular file`)
  const tmp = join(dir, `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`)
  try { writeFileSync(tmp, text, { flag: 'wx' }); renameSync(tmp, path) } catch (e) { rmSync(tmp, { force: true }); throw e }
}

/** Is `path`'s real path `base`'s real path or under it? False when either does not exist. */
export function within(path, base) {
  try { const real = realpathSync(path), top = realpathSync(base); return real === top || real.startsWith(top + sep) } catch { return false }
}

/** A regular file's text (not a link), at most `max` bytes, or null. With `inside`, its real path must be under that folder. */
export function readSafe(path, { max = 1_000_000, inside } = {}) {
  try {
    const st = lstatSync(path)
    if (!st.isFile() || st.size > max) return null
    if (inside && !within(path, inside)) return null
    return readFileSync(path, 'utf8')
  } catch { return null }
}

// gitSafe: git on a repo the audit does not trust (file_scope.py git_state does the same).
// No system or global config, no fsmonitor, no hooks, no lazy fetch and no transport, so the repo's own config cannot make
// git run a command (core.sshCommand, remote.*.uploadpack through a partial-clone fetch). An older git ignores
// GIT_NO_LAZY_FETCH, so a partial clone is refused outright.
// GIT_ALLOW_PROTOCOL names no protocol: git applies it before a repo's own protocol.<name>.allow, which would beat the
// -c protocol.allow=never below
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'none' }
const GIT_C = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`, '-c', 'protocol.allow=never']
/** the report folder of a run given as <project>/.ui-audit/<id> or as <id>/report: check and plan take both. */
export const reportOf = (p) => !existsSync(join(p, 'facts')) && existsSync(join(p, 'report', 'facts')) ? join(p, 'report') : p

/** stdout of `git <args>` in `root`, or null when git fails, times out or the repo is a partial clone. */
// timeout: a FIFO at .git/HEAD, config or index blocks git in open(), and this runs in the audit's own process, so it
// stopped the event loop for good. file_scope.py git_state passes timeout=10 too.
export function gitSafe(root, args, { maxBuffer = 1 << 26, timeout = 10_000 } = {}) {
  const run = (a) => spawnSync('git', [...GIT_C, ...a], { cwd: root, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8', maxBuffer, timeout, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] })
  const p = run(['config', '--get', 'extensions.partialclone'])
  if (p.error || p.signal) return null
  if (p.stdout?.trim() || run(['config', '--get-regexp', '^remote\\..*\\.promisor$']).stdout?.trim()) return null
  const r = run(args)
  return r.status === 0 && !r.error ? r.stdout : null
}

/** (O1932, O1940) Whether the text right before a `/` that starts a root pattern (check-run ABSOLUTE, harness PATH) makes
 * that slash part of a relative path: a route part that ends a relative path (`app/(all)/(dashboard)`, `app/[slug]`,
 * `src/{x}`), or an import alias that is a whole token (`"@/home/…"`, `+/…`). A `)` `]` `}` `@` `+` in any other place
 * (`x)/Users/you/…`, `[warn]/home/…`, `user@/Users/you/…`) starts a root, so the path is still caught. Linear: one split. */
export function routePartBefore(before) {
  const token = String(before).slice(-300).split(/[\s"'`<>,=:;]/).pop()
  if (token === '@' || token === '+') return true
  return !token.startsWith('/') && /\/(?:\([^/()]{1,80}\)|\[[^/[\]]{1,80}\]|\{[^/{}]{1,80}\})$/.test(token)
}
