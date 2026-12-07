// confine-hooks.mjs — the ES-module side of confine-require.cjs (a resolve hook, registered by confine-import.mjs):
// a bare-name `import` that resolves outside the folders in SBW_CONFINE is refused (the security review
// of 7f748a97 noted that Knip is ESM, so a require hook alone leaves `import` open).
import { realpathSync } from 'node:fs'
import { delimiter, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
const real = (p) => { try { return realpathSync(p) } catch { return null } }
const roots = (process.env.SBW_CONFINE || '').split(delimiter).filter(Boolean).map(real).filter(Boolean)
export async function resolve(specifier, context, next) {
  const r = await next(specifier, context)
  if (!roots.length || !r.url.startsWith('file:')) return r
  // fail closed, as confine-require.cjs does: a path realpath cannot read is judged as it was resolved
  const f = fileURLToPath(r.url), p = real(f) ?? f
  if (roots.some((t) => p === t || p.startsWith(t + sep))) return r
  // a bare name walks the parent folders. A relative, absolute or file: URL is the caller's own choice, unless it
  // lands in a node_modules outside the roots: a loader that resolves bare names itself (jiti, Tailwind's @plugin)
  // imports that file: URL (security scan of pre-release 21, F4)
  if (/^(?:\.{0,2}\/|file:|[A-Za-z]:[\\/])/.test(specifier) && ![specifier, f].some((x) => /[\\/]node_modules[\\/]/.test(x)) && !/[\\/]node_modules[\\/]/.test(p)) return r
  throw new Error(`confine: ${specifier} resolves outside the project (${p})`)
}
