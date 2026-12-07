// states.mjs — visual states read from code. Measured from code; not rendered.
//
// Two kinds of finding, each with file:line evidence; both are pattern level (a text match, never a rendered look):
//   focus-removed   a class that removes the focus ring (outline-none, ring-0, also behind a variant such as
//                   focus-visible:ring-0) or a CSS `outline: none|0`, with no focus-visible style near it. A bare
//                   ring-0 counts only in a file that can hold focus (FOCUSABLE). A use that
//                   has a replacement stays as a record with replaced: true, so each use is listed with its answer.
//   no-hover, no-focus-style, no-disabled-style
//                   a component file that renders a native interactive element (<button>, <input>, <select>,
//                   <textarea>, <a onClick>, role="button") and styles it, while neither the file nor a stylesheet it
//                   imports has a hover, focus or disabled style. no-disabled-style only where the file names disabled.
// The files read are the app files the other facts name (components, pages, graph), plus the local stylesheets they
// import, so check judges again from the same list.
import { dirname, join, normalize } from 'node:path'
import { inside } from './client-lint.mjs'
import { readSafe } from './safe-write.mjs'

const MAX = 1_000_000, MAX_RECORDS = 1000, WINDOW = 3
const CODE = /\.(?:[cm]?[jt]sx|astro|vue|svelte|html)$/
const STYLE_IMPORT = /^\s*import\s+(?:[\w*{}\s,]+\s+from\s+)?['"](\.{1,2}\/[^'"]+\.(?:css|scss|sass|less))['"]/gm
// a class token that removes the focus ring; `focus:ring-0` too (a variant prefix is kept in the token)
const REMOVE = /(?<![\w-])((?:[\w-]+:)*(?:outline-none|ring-0))(?![\w-])/g
const CSS_REMOVE = /\boutline\s*:\s*(?:none|0)\b/
// a focus style that draws something: a focus-visible: or focus: class that is not itself a removal
// also a parent's style for a focused child (has-[[data-slot=control]:focus-visible]:ring-3) and focus-within:
const REPLACE = new RegExp(String.raw`(?:(?<![\w-])(?:[\w-]+:)*focus(?:-visible|-within)?:|:focus(?:-visible|-within)?\]:)(?!(?:[\w-]+:)*(?:outline-none|ring-0)(?![\w-]))[\w[\]()#%./-]+`)
// a file that can hold focus: a native control, a tabindex or contenteditable, or a component whose name says it is
// one. A bare ring-0 in no such file resets a card's ring, not a focus ring (eval O1894)
const FOCUSABLE = /<(?:button|select|textarea|input|a)\b|tab[iI]ndex|contenteditable|contentEditable|<[A-Z][\w.]*(?:Button|Input|Trigger|Link|Select|Textarea|Checkbox|Switch|Radio|Item|Tab|Field)\b/
const INTERACTIVE = /<(button|select|textarea)\b|<input\b(?![^>]*type=["']hidden["'])|<a\b[^>]*\bonClick=|role=["']button["']/
// hover is a state people expect on a thing they press, not on a text field
const PRESSABLE = /^(?:<button|<a|role=)/
// an element no one sees or reaches: a visually hidden field, a hidden input, one out of the tab order
const HIDDEN = /(?<![\w-])sr-only(?![\w-])|type=["']hidden["']|tabindex=["'{]?-1|aria-hidden=["'{]?true/
const CLASS_ATTR = /\bclass(?:Name)?=(?:["']([^"']*)["']|\{([^}]*)\})/g
const STYLED = /\bclass(?:Name)?=|\bstyle=|\bstyles?[.[]|\bcss=|\bsx=/
const HOVER = /(?<![\w-])(?:[\w-]+:)*hover:|:hover\b|onMouseEnter|_hover\b/
// a focus class that is itself a removal (focus:ring-0) is no focus style
const FOCUS = new RegExp(`${REPLACE.source}|:focus(?:-visible|-within)?\\b|onFocus\\b|_focus(?:Visible)?\\b`)
const DISABLED_USE = /\bdisabled\b/
const DISABLED = /(?<![\w-])(?:[\w-]+:)*(?:disabled|aria-disabled|data-\[disabled\]|data-disabled):|:disabled\b|\[disabled\]|\[aria-disabled|_disabled\b/

/** The app files the facts name, sorted: components, pages and graph records whose file is code. */
export const stateFiles = (facts) => [...new Set(['components', 'pages', 'graph'].flatMap((f) => (facts[f]?.records ?? []).map((r) => r?.file)).filter((f) => typeof f === 'string' && CODE.test(f) && !f.startsWith('node_modules/')))].sort()

/** The fact, from file names and a reader (null for a file that is not there). */
/** The static class names on an opening tag: class="…", className="…", and the quoted strings in className={…}. */
const classesOf = (tag) => [...tag.matchAll(CLASS_ATTR)].flatMap((m) => m[1] != null ? [m[1]] : [...m[2].matchAll(/["'`]([^"'`]*)["'`]/g)].map((q) => q[1])).flatMap((t) => t.split(/\s+/)).filter((c) => /^[\w-]+$/.test(c))
const escape = (c) => c.replace(/[-]/g, '\\-')

/** The item of sorted `xs` nearest to `i` (the lower one on a tie), or undefined when `xs` is empty. */
const nearest = (xs, i) => {
  let lo = 0, hi = xs.length
  while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[mid] < i) lo = mid + 1; else hi = mid }
  const below = xs[lo - 1], above = xs[lo]
  if (below == null) return above
  if (above == null) return below
  return i - below <= above - i ? below : above
}

export function states({ files, read: readRaw, tailwind = false }) {
  const cache = new Map(), read = (f) => { if (!cache.has(f)) cache.set(f, readRaw(f)); return cache.get(f) }
  const records = [], seen = new Set()
  let read_n = 0, sheets_n = 0
  const not_judged = []
  let dropped = 0
  // past MAX_RECORDS a record is only counted, so a file with many matches builds no more objects
  const add = (r) => records.length >= MAX_RECORDS ? dropped++ : records.push({ ...r, id: `${r.file}:${r.line}:${r.kind}${r.text ? `:${r.text}` : ''}`, evidence: [{ file: r.file, line: r.line }], level: 'pattern' })
  for (const file of files) {
    const text = read(file)
    if (text == null) continue
    read_n++
    const lines = text.split('\n')
    // the local stylesheets this file imports: their states count for it, and their outline removals are findings
    const sheets = [...text.matchAll(STYLE_IMPORT)].map((m) => normalize(join(dirname(file), m[1]))).filter((s) => !s.startsWith('..'))
    const css = sheets.map((s) => [s, read(s)]).filter(([, t]) => t != null)
    const all = [text, ...css.map(([, t]) => t)].join('\n')
    for (const [s, t] of css) {
      if (seen.has(s)) continue
      seen.add(s); sheets_n++
      t.split('\n').forEach((l, i) => { if (CSS_REMOVE.test(l)) add({ kind: 'focus-removed', file: s, line: i + 1, text: l.match(CSS_REMOVE)[0], ...(/:focus-visible\b/.test(t) ? { replaced: true } : {}) }) })
    }
    // the lines with a focus style that draws something, found once per file (ascending)
    const reps = lines.flatMap((l, k) => REPLACE.test(l) ? [k] : [])
    // a file with a focus style that draws something holds focus too (a thumb inside a focusable root)
    const canFocus = reps.length > 0 || FOCUSABLE.test(text)
    lines.forEach((l, i) => {
      for (const m of l.matchAll(REMOVE)) {
        if (m[1] === 'ring-0' && !canFocus) continue
        // the replacement: the nearest focus style that draws something, within WINDOW lines, else anywhere in the
        // file (a part that removes the ring on its input and draws it on its group); its line is kept so a person can check
        const j = nearest(reps, i)
        add({ kind: 'focus-removed', file, line: i + 1, text: m[1], ...(j != null ? { replaced: true, replaced_at: j + 1, replaced_near: Math.abs(j - i) <= WINDOW } : {}) })
      }
    })
    if (!STYLED.test(text)) continue
    // the first interactive element someone sees: its opening tag up to `>` (at most 15 lines)
    let at = -1, open = ''
    for (let i = 0; i < lines.length && at < 0; i++) {
      if (!INTERACTIVE.test(lines[i])) continue
      const t = lines.slice(i, i + 15).join('\n').slice(lines[i].search(INTERACTIVE)).split(/(?<!=)>/)[0]
      if (!HIDDEN.test(t)) { at = i; open = t }
    }
    if (at < 0) continue
    // an element with no class or style of its own is styled by a parent selector or the browser: not judged
    if (!/\bclass(?:Name)?=|\bstyle=|\bsx=|\bcss=/.test(open)) { not_judged.push(`${file}:${at + 1}`); continue }
    // without Tailwind, a class the run cannot find as `.name` in the file or its imported stylesheets is styled
    // by a global or library stylesheet (Bootstrap's form-control, an app-wide .button): its states are not judged
    const unseen = tailwind ? [] : classesOf(open).filter((c) => !new RegExp(`\\.${escape(c)}(?![\\w-])`).test(all))
    if (unseen.length) { not_judged.push(`${file}:${at + 1}`); continue }
    const tag = lines[at].match(INTERACTIVE)[0].replace(/\s.*$/, '')
    if (PRESSABLE.test(tag) && !HOVER.test(all)) add({ kind: 'no-hover', file, line: at + 1, text: tag })
    if (!FOCUS.test(all)) add({ kind: 'no-focus-style', file, line: at + 1, text: tag })
    if (DISABLED_USE.test(text) && !DISABLED.test(all)) add({ kind: 'no-disabled-style', file, line: at + 1, text: tag })
  }
  const cut = dropped
  const kept = records
  const n = (k, rep) => kept.filter((r) => r.kind === k && Boolean(r.replaced) === rep).length
  return {
    counts: { files_read: read_n, stylesheets_read: sheets_n, findings: kept.filter((r) => !r.replaced).length, focus_removed: n('focus-removed', false), focus_replaced: n('focus-removed', true), no_hover: n('no-hover', false), no_focus_style: n('no-focus-style', false), no_disabled_style: n('no-disabled-style', false), level_pattern: kept.length, not_judged: not_judged.length },
    count_rules: { files_read: 'len fact files_read_list', stylesheets_read: 'len fact stylesheets', findings: 'count records where !replaced +left_out', focus_removed: 'count records where kind=focus-removed where !replaced', focus_replaced: 'count records where replaced', no_hover: 'count records where kind=no-hover', no_focus_style: 'count records where kind=no-focus-style', no_disabled_style: 'count records where kind=no-disabled-style', level_pattern: 'count records where level=pattern', not_judged: 'len fact not_judged_list' },
    files_read_list: files.filter((f) => read(f) != null),
    stylesheets: [...seen].sort(),
    not_judged_list: not_judged,
    records: kept,
    limits: [
      'Measured from code; not rendered: a state that a kit component, a global stylesheet or a parent class gives is not seen, so a finding is a place to look, not a proof that the state is missing on screen.',
      `focus-removed: a ring-0 or outline-none class counts as replaced when its file has a focus:, focus-visible:, focus-within: or has-[…:focus-visible]: style that draws something; replaced_at is the line of the nearest one and replaced_near says whether it is within ${WINDOW} lines (else it may style another element of the file: check it); a CSS outline: none counts as replaced when its stylesheet has a :focus-visible rule.`,
      'no-hover, no-focus-style, no-disabled-style: one record per component file that renders a native <button>, <input>, <select>, <textarea>, <a onClick> or role="button" and styles it, from the file and the local stylesheets it imports; a part that renders a library button is not judged.',
      'scope: the code files named by the components, pages and graph facts, and the local stylesheets they import.',
      `not judged: ${not_judged.length} files whose element has a class the run cannot find in the file or its imported stylesheets (a project without Tailwind: the class comes from a global or library stylesheet, such as Bootstrap); an element with no class or style of its own is not judged either (a parent selector or the browser styles it); a hidden element (sr-only, type=hidden, tabindex=-1, aria-hidden) is skipped; a class the file restyles but a CSS framework also styles (Bootstrap's form-control) is judged from the file only, so its framework states are not seen; no-hover is judged only on a button, an <a onClick> or role="button".`,
      ...(cut ? [`${cut} records left out: the fact keeps at most ${MAX_RECORDS} records.`] : []),
    ],
  }
}

/** For export-run and check: the fact from the project root and this run's other facts. */
export function statesOf(root, facts) {
  // a regular file only (no FIFO, device or link), at most MAX bytes, inside the project
  const read = (f) => inside(root, f) ? readSafe(join(root, f), { max: MAX, inside: root }) : null
  const lib = facts.detection?.records?.[0]?.libraries ?? {}
  return states({ files: stateFiles(facts), read, tailwind: Boolean(lib.tailwindV3 || lib.tailwindV4) })
}
