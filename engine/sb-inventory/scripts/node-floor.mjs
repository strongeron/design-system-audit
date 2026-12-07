// node-floor.mjs — the oldest Node.js the plugin runs on. Import it first in an entry point, so an older Node stops
// with a clear message before any other module runs.
// 22 is the oldest LTS line still maintained. The import confinement needs module.register (20.6+), and the report
// uses Map.groupBy (21+).
export const NODE_FLOOR = 22

const major = Number(process.versions.node.split('.')[0])
if (major < NODE_FLOOR) {
  process.stderr.write(`ds-audit needs Node.js ${NODE_FLOOR} or newer, and this is Node.js ${process.versions.node}. Update Node.js, then run it again.\n`)
  process.exit(2)
}
