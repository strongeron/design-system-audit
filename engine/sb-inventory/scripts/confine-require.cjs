// confine-require.cjs — a preload (`node --require`) that refuses any module resolved outside the folders in
// SBW_CONFINE (path-delimiter separated). A NAPI-RS package (oxc-parser, which Knip brings) loads its native binding
// with a bare require, and Node looks for it in every parent folder's node_modules, so a package another local user
// planted in /tmp/node_modules would run as the person. Node's own modules always resolve.
'use strict'
const Module = require('node:module')
const { realpathSync } = require('node:fs')
const { delimiter, isAbsolute, sep } = require('node:path')
const real = (p) => { try { return realpathSync(p) } catch { return null } }
const NM = /[\\/]node_modules[\\/]/
const roots = (process.env.SBW_CONFINE || '').split(delimiter).filter(Boolean).map(real).filter(Boolean)
if (roots.length) {
  const resolve = Module._resolveFilename
  Module._resolveFilename = function (request, ...rest) {
    const file = resolve.call(this, request, ...rest)
    if (Module.isBuiltin(file) || !isAbsolute(file)) return file
    const r = real(file) ?? file, inside = roots.some((top) => r === top || r.startsWith(top + sep))
    // a bare name walks the parent folders. A path is the caller's own choice, unless it lands in a node_modules
    // outside the roots: a loader that resolves bare names itself (jiti, enhanced-resolve) hands us that path
    // (security scan of pre-release 21, F3)
    const path = /^(?:\.{0,2}\/|[A-Za-z]:[\\/]|file:)/.test(request)
    // Node returns the link's target, so the request's own text is judged too (a node_modules path that links out)
    if (!inside && (!path || NM.test(request) || NM.test(file) || NM.test(r))) throw new Error(`confine-require: ${request} resolves outside the project (${r})`)
    return file
  }
}
