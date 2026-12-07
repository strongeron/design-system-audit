// confine-import.mjs — `node --import` preload that registers confine-hooks.mjs, the import side of
// confine-require.cjs. module.register is there on every Node the plugin supports (node-floor.mjs).
import * as mod from 'node:module'
if (process.env.SBW_CONFINE) mod.register(new URL('./confine-hooks.mjs', import.meta.url))
