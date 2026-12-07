// render-run.mjs — writes <run folder>/index.html. The page itself is built by report-page.mjs; this module
// keeps the shared pieces it and audit.mjs use: esc(), reason() and the base CSS.
//
//   node render-run.mjs <run folder>     writes <run folder>/index.html
import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderReport, renderTasks, runTasks, runPrs } from './report-page.mjs'
import { writeSafe } from './safe-write.mjs'
export { renderTasks, runTasks, runPrs }

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

/** "unknown_utilities" also matches "unknownUtilities" and "unknown utilities" in a limits line. */
const spellings = (key) => {
  const k = String(key)
  return [k, k.replace(/_(\w)/g, (_, c) => c.toUpperCase()), k.replace(/[_-]/g, ' ')].map((s) => s.toLowerCase())
}
/** The reason a value is not measured: the limits line that names it, else the first "not measured" line, else the first line. */
export function reason(limits, key) {
  const ls = (limits ?? []).filter((l) => typeof l === 'string')
  const nm = ls.filter((l) => /not measured/i.test(l))
  const names = key == null ? [] : spellings(key)
  const hit = (l) => names.some((n) => l.toLowerCase().includes(n))
  return nm.find(hit) ?? nm[0] ?? ls.find(hit) ?? ls[0] ?? null
}


export const CSS = `
:root { color-scheme: light dark; --text: #14171a; --muted: #4a5058; --line: #d5d9de; --soft: #f3f5f7; --bg: #fff; --link: #0a4fa3; --focus: #14171a; --bad: #a3221b; --warn: #8a4b00; --judge: #5b2a86;
  --gA: #17663a; --gAb: #e8f6ee; --gB: #1f5f63; --gBb: #e6f4f5; --gC: #7a5600; --gCb: #fff6dc; --gD: #9a3d00; --gDb: #fff0e4; --gF: #a3221b; --gFb: #fdecea; }
@media (prefers-color-scheme: dark) { :root { --text: #e6e9ec; --muted: #a9b0b8; --line: #3a4048; --soft: #1b1f24; --bg: #121417; --link: #8ab8ff; --focus: #e6e9ec; --bad: #ff8a80; --warn: #ffb870; --judge: #c9a3ef;
  --gA: #7fd8a4; --gAb: #12301f; --gB: #7fd0d6; --gBb: #10302f; --gC: #f0c75e; --gCb: #2f2608; --gD: #ffaa70; --gDb: #33200e; --gF: #ff8a80; --gFb: #3a1614; } }
* { box-sizing: border-box; }
html { font-size: 17px; scroll-padding-top: 12px; -webkit-text-size-adjust: 100%; text-size-adjust: 100%; -webkit-tap-highlight-color: transparent; }
body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; line-height: 1.55; color: var(--text); background: var(--bg); -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; font-synthesis: none; }
h1, h2, h3 { text-wrap: balance; }
::selection { background: color-mix(in srgb, var(--link) 22%, transparent); }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.86em; overflow-wrap: anywhere; }
a { color: var(--link); text-decoration-thickness: from-font; text-underline-offset: 2px; }
a, summary { touch-action: manipulation; }
.lede, p.def, .meta { text-wrap: pretty; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
.skip { position: absolute; left: -999px; top: 0; }
.skip:focus { left: 8px; top: 8px; background: var(--bg); padding: 8px 12px; z-index: 50; }
header.top { background: var(--soft); border-bottom: 2px solid var(--line); }
.bar { padding: 10px max(24px, env(safe-area-inset-right)) 10px max(24px, env(safe-area-inset-left)); border-bottom: 1px solid var(--line); display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; }
.brand { margin: 0; white-space: nowrap; }
nav { min-width: 0; max-width: 100%; }
nav ul { display: flex; flex-wrap: wrap; gap: 4px 6px; list-style: none; margin: 0; padding: 0; }
nav a { display: inline-flex; align-items: center; min-height: 30px; padding: 2px 12px; transition-property: border-color, background-color; transition-duration: 150ms; transition-timing-function: ease-out; border: 1.5px solid var(--line); border-radius: 999px; text-decoration: none; color: var(--text); font-size: 0.86rem; background: var(--bg); user-select: none; -webkit-user-select: none; }
nav a:active { background: var(--soft); }
#summary { padding: 4px max(24px, env(safe-area-inset-right)) 24px max(24px, env(safe-area-inset-left)); max-width: 1400px; border: none; margin: 0; }
#summary:focus { outline: none; }
.lede { font-size: 1.05rem; max-width: 72ch; }
.glance { display: grid; grid-template-columns: minmax(0, 1fr) 19rem; gap: 12px 28px; align-items: start; }
.side h2.small:first-child { margin-top: 8px; }
h2.small { font-size: 1rem; margin: 18px 0 4px; }
table.data.sum { background: var(--bg); }
table.data.sum tbody th { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--line); vertical-align: top; white-space: nowrap; }
ul.nums { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 0 14px; }
ul.nums li { white-space: nowrap; color: var(--muted); }
ul.nums b { color: var(--text); font-variant-numeric: tabular-nums; }
main { padding: 8px max(24px, env(safe-area-inset-right)) 40px max(24px, env(safe-area-inset-left)); max-width: 1400px; }
main:focus { outline: none; }
section { border-top: 2px solid var(--line); margin-top: 36px; }
#design-system .ds-row { display: flex; flex-wrap: wrap; gap: 4px 48px; }
#design-system .ds-row h3 { margin-bottom: 4px; }
#design-system .nums a { color: inherit; }
ul.swatches { list-style: none; padding: 0; margin: 8px 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr)); gap: 8px; }
ul.swatches li { display: flex; gap: 10px; align-items: center; border: 1.5px solid var(--line); border-radius: 10px; padding: 8px; background: var(--bg); min-width: 0; }
ul.swatches li.orphan { border-style: dashed; }
.sw { flex: none; width: 40px; height: 40px; border-radius: 8px; overflow: hidden; box-shadow: inset 0 0 0 1px var(--line);
  background: conic-gradient(var(--soft) 25%, var(--bg) 0 50%, var(--soft) 0 75%, var(--bg) 0) 0 0 / 12px 12px; }
.sw > span { display: block; width: 100%; height: 100%; box-shadow: inset 0 0 0 1px rgb(0 0 0 / 0.08); }
.sw.none { background: repeating-linear-gradient(135deg, var(--soft) 0 6px, var(--bg) 6px 12px); }
.tn { display: flex; flex-direction: column; min-width: 0; line-height: 1.3; }
.tn code { overflow-wrap: anywhere; }
.tv, .tu { font-size: 0.82rem; color: var(--muted); overflow-wrap: anywhere; }
.tu { font-variant-numeric: tabular-nums; }
#audit-coverage { border: 2px solid var(--line); border-radius: 12px; background: var(--soft); padding: 2px 20px 16px; margin-top: 24px; }
dl.facts { display: flex; flex-wrap: wrap; gap: 8px 28px; margin: 8px 0 4px; }
dl.facts dt { color: var(--muted); font-size: 0.86rem; }
dl.facts dd { margin: 0; font-weight: 600; }
#audit-coverage ul.stages { list-style: none; padding: 0; margin: 4px 0 10px; display: flex; flex-wrap: wrap; gap: 6px; }
#audit-coverage ul.stages li { display: inline-flex; align-items: center; gap: 6px; border: 1.5px solid var(--line); border-radius: 999px; padding: 1px 4px 1px 12px; font-size: 0.86rem; background: var(--bg); }
#audit-coverage ul.stages .muted { font-variant-numeric: tabular-nums; padding-right: 6px; }
ul.lines { list-style: none; margin: 0; padding: 0; }
ul.lines li + li { margin-top: 6px; padding-top: 6px; border-top: 1px dashed var(--line); }
.st { display: inline-block; justify-self: start; font-size: 0.8rem; font-weight: 600; padding: 0 8px; border-radius: 999px; white-space: nowrap; color: var(--muted); background: var(--soft); border: 1px solid var(--line); }
.st-measured, .st-completed { color: var(--gA); background: var(--gAb); border-color: transparent; }
.st-partial { color: var(--gC); background: var(--gCb); border-color: transparent; }
.st-failed { color: var(--gF); background: var(--gFb); border-color: transparent; }
#audit-coverage table.data { background: var(--bg); margin-top: 6px; border: 1.5px solid var(--line); border-radius: 10px; border-collapse: separate; border-spacing: 0; overflow: hidden; }
#audit-coverage table.data caption { position: static; width: auto; height: auto; overflow: visible; clip-path: none; white-space: normal; }
#audit-coverage tbody th { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--line); vertical-align: top; white-space: nowrap; }
#audit-coverage td[data-label="Rule counts"] { color: var(--muted); font-size: 0.86rem; }
h1 { font-size: 1.9rem; margin: 18px 0 4px; line-height: 1.2; overflow-wrap: anywhere; }
h2 { font-size: 1.35rem; margin: 22px 0 8px; line-height: 1.3; overflow-wrap: anywhere; }
h2 code.file { font-size: 0.62em; font-weight: 400; color: var(--muted); margin-left: 6px; }
h3 { font-size: 1.05rem; margin: 18px 0 6px; line-height: 1.3; }
p, ul.plain li { max-width: 75ch; overflow-wrap: anywhere; }
p.def { font-size: 1.02rem; margin-bottom: 2px; }
.meta { color: var(--muted); font-size: 0.9rem; margin-top: 2px; }
ul.plain { padding-left: 1.2em; }
.muted, .why { color: var(--muted); }
.nm { color: var(--bad); }
.warn { color: var(--warn); }
.tag { display: inline-block; font-size: 0.72rem; font-weight: 600; padding: 1px 8px; border-radius: 999px; border: 1.5px solid currentColor; color: var(--judge); vertical-align: 3px; white-space: nowrap; }
table { border-collapse: collapse; }
caption { text-align: left; font-weight: 600; padding: 4px 0; caption-side: top; }
.vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.counts { display: grid; grid-template-columns: repeat(auto-fill, minmax(9em, 1fr)); gap: 8px; margin: 12px 0 6px; }
.count { border: 1.5px solid var(--line); border-radius: 10px; padding: 6px 12px; min-width: 0; background: var(--soft); }
.count.wide { grid-column: 1 / -1; }
.count dt { color: var(--muted); font-size: 0.86rem; overflow-wrap: anywhere; }
.count dd { margin: 0; overflow-wrap: break-word; }
.count .big { font-size: 1.35rem; font-weight: 700; font-variant-numeric: tabular-nums; }
ul.chips { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px; }
ul.chips li { white-space: nowrap; border: 1.5px solid var(--line); border-radius: 6px; padding: 0 6px; }
table.kv { margin: 8px 0 14px; max-width: 100%; }
table.kv th { text-align: left; font-weight: 600; padding: 6px 16px 6px 0; vertical-align: top; white-space: nowrap; }
table.kv td { padding: 6px 0; vertical-align: top; overflow-wrap: anywhere; }
table.kv tr + tr > * { border-top: 1px solid var(--line); }
.table-wrap { overflow-x: auto; margin: 8px 0 10px; border: 1.5px solid var(--line); border-radius: 10px; background: var(--bg); }
table.data { width: 100%; font-size: 0.92rem; line-height: 1.45; }
table.data caption { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
table.data thead th { text-align: left; background: var(--soft); padding: 8px 12px; border-bottom: 1.5px solid var(--line); white-space: nowrap; font-size: 0.8rem; font-weight: 600; color: var(--muted); letter-spacing: 0.01em; }
table.data td { padding: 9px 12px; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: break-word; }
table.data tbody tr:last-child > * { border-bottom: none; }
table.data .n { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
ul.paths { list-style: none; margin: 0; padding: 0; font-size: 0.88em; color: var(--muted); }
ul.paths li { overflow-wrap: anywhere; }
ul.paths li + li { margin-top: 2px; }
code.tok { white-space: nowrap; }
table.data td:is([data-label="evidence"], [data-label="value"]) { min-width: 13em; }
dl.in dd { font-variant-numeric: tabular-nums; }
table.data td:is([data-label="status"], [data-label="category"], [data-label="kind"], [data-label="tag"], [data-label="router"]) { white-space: nowrap; }
table.data td:is([data-label="value"], [data-label="path"]) > div { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.86em; }
table.data td code { overflow-wrap: break-word; }
dl.in { margin: 0; }
dl.in > div { display: flex; flex-wrap: wrap; gap: 0 6px; }
dl.in dt { color: var(--muted); overflow-wrap: anywhere; min-width: 0; }
dl.in dt::after { content: ":"; }
dl.in dd { margin: 0; overflow-wrap: break-word; min-width: 0; }
ul.in, ul.ev { margin: 0; padding-left: 1.1em; }
ul.ev { list-style: none; padding: 0; }
ul.ev code { background: var(--soft); border-radius: 4px; padding: 0 4px; }
details > summary { cursor: pointer; color: var(--link); padding: 2px 0; user-select: none; -webkit-user-select: none; }
details > summary:active { opacity: 0.7; }
details.more > summary { font-size: 0.86em; }
details.page { margin: 6px 0; }
details.page > summary, details.fold > summary { display: inline-block; padding: 3px 12px; border: 1.5px solid var(--line); border-radius: 8px; font-size: 0.92rem; }
details.page[open] > summary, details.fold[open] > summary { margin-bottom: 4px; }
details.fold { margin: 12px 0 4px; }
details.more { margin-top: 2px; }
.cards { display: flex; flex-wrap: wrap; gap: 8px; list-style: none; padding: 0; margin: 10px 0; }
.card { border: 1.5px solid var(--line); border-radius: 10px; padding: 6px 12px; display: flex; align-items: center; gap: 8px; background: var(--bg); }
.card .big { font-size: 1.3rem; font-weight: 700; font-variant-numeric: tabular-nums; }
.grade { display: inline-flex; align-items: center; justify-content: center; min-width: 1.9em; height: 1.9em; border-radius: 7px; font-weight: 800; border: 2px solid currentColor; }
.g-A { color: var(--gA); background: var(--gAb); } .g-B { color: var(--gB); background: var(--gBb); } .g-C { color: var(--gC); background: var(--gCb); }
.g-D { color: var(--gD); background: var(--gDb); } .g-F { color: var(--gF); background: var(--gFb); }
footer { padding: 16px max(24px, env(safe-area-inset-right)) max(32px, env(safe-area-inset-bottom)) max(24px, env(safe-area-inset-left)); color: var(--muted); border-top: 2px solid var(--line); }
@media (hover: hover) and (pointer: fine) { nav a:hover { border-color: var(--link); } table.data tbody tr:hover > * { background: var(--soft); } }
@media (max-width: 900px) { .glance { grid-template-columns: minmax(0, 1fr); } .side { order: -1; } }
@media (max-width: 700px) {
  html { font-size: 16px; }
  .bar, #summary, main, footer { padding-left: max(16px, env(safe-area-inset-left)); padding-right: max(16px, env(safe-area-inset-right)); }
  .bar { display: block; }
  .brand { margin-bottom: 6px; }
  nav ul { flex-wrap: nowrap; overflow-x: auto; overscroll-behavior-x: contain; padding-bottom: 4px; }
  nav li { flex: none; }
  nav a { min-height: 44px; padding: 4px 14px; }
  details.page > summary, details.fold > summary { min-height: 44px; display: inline-flex; align-items: center; }
  .table-wrap { border: none; border-radius: 0; background: none; overflow: visible; }
  table.data .n { text-align: left; }
  table.data td:is([data-label]) { white-space: normal; min-width: 0; }
  code.tok { white-space: normal; overflow-wrap: anywhere; }
  h1 { font-size: 1.6rem; }
  #audit-coverage { padding: 2px 14px 12px; }
  #audit-coverage table.data { border: none; background: none; overflow: visible; }
  #audit-coverage table.data caption { display: block; }
  #audit-coverage table.data td { grid-template-columns: 7rem minmax(0, 1fr); }
  table.kv, table.kv tbody, table.kv tr, table.kv th, table.kv td { display: block; }
  table.kv th { padding-bottom: 0; white-space: normal; }
  table.kv tr + tr > td { border-top: none; }
  table.data, table.data tbody, table.data tr, table.data td, table.data tbody th { display: block; width: 100%; }
  table.data { border: none; background: none; }
  table.data thead { display: none; } /* each cell carries its column name in data-label */
  table.data tr { border: 1.5px solid var(--line); border-radius: 8px; margin: 0 0 10px; padding: 4px 0; background: var(--bg); }
  table.data tbody th { border: none; background: none; padding: 6px 10px 2px; white-space: normal; }
  table.data td { border: none; padding: 4px 10px; display: grid; grid-template-columns: 6.5em minmax(0, 1fr); gap: 8px; min-width: 0; }
  table.data.sum td { grid-template-columns: 5em minmax(0, 1fr); padding-top: 2px; padding-bottom: 2px; }
  table.data td::before { content: attr(data-label); color: var(--muted); font-weight: 600; overflow-wrap: anywhere; }
}
`

/** The page for a run folder, as a string. Pure, so check-run can compare it with index.html. */
export function renderHtml(dir) {
  return renderReport(dir)
}

export function renderRun(dir) {
  const out = join(resolve(dir), 'index.html')
  writeSafe(out, renderHtml(resolve(dir)))
  writeSafe(join(resolve(dir), 'tasks.md'), renderTasks(resolve(dir))) // the same tasks for an agent, without the page
  return out
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2]
  if (!dir || !existsSync(join(dir, 'summary.json'))) { console.log('usage: node render-run.mjs <run folder>   (a folder with summary.json)'); process.exit(2) }
  console.log(`wrote ${renderRun(dir)}`)
}
