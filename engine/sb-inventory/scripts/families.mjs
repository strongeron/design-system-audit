// families.mjs — component families: two or more app components that play one role, such as three buttons.
//
// Stated rules, no model and no download. A component joins a family by the LAST word of its name (PrimaryButton,
// Btn → button; ButtonGroup → group, so not a button) or by the native tag its JSX returns (<button>, <a>, …).
// One member is canonical: the part in a ui/ folder whose name is the family word alone (Card, Button, Dialog; not
// PaginationLink), else, with no ui/ part, the one with the most call sites; a tie is no canonical member.
// Each other member is: kit (another part in a ui/ folder: a library part, never a copy), a copy (it returns the same
// native tag as the canonical member, and that tag is the family's own (<button>, <a>, …) or the two share props), same-root
// (the same tag, such as a <div>, and no shared prop: a name suffix and a <div> are no evidence of one part), a wrapper
// (it returns another member), other-root (it returns a different tag or component), or not-judged (the scan could not
// read its root). A copy carries guard_pattern: the shortest `**/` import pattern for its file that never matches the
// canonical file (`**/verdict/card`, not `**/card` next to ui/card).
//
// limit: the root is read by a regex over the component's own file, from its declaring line on; a component that
// returns a variable, a fragment or a conditional is not judged. The checker AST is the upgrade path.

// stem → family. `icon` is left out on purpose: icons are distinct glyphs, counted by the icons fact, not copies.
export const STEMS = {
  button: 'button', btn: 'button', link: 'link', input: 'input', select: 'select', checkbox: 'checkbox',
  modal: 'modal', dialog: 'modal', card: 'card', badge: 'badge', tag: 'badge', chip: 'badge', avatar: 'avatar',
  tooltip: 'tooltip', tabs: 'tabs', tab: 'tabs',
}
// native root tag → family
const ORDER = ['canonical', 'copy', 'tied', 'wrapper', 'library', 'same-root', 'other-root', 'not-judged']
export const TAGS = { button: 'button', a: 'link', input: 'input', select: 'select', dialog: 'modal' }

/** The last word of a component name, lower case: PrimaryButton → button, IconButton → button, Btn → btn. */
export const lastWord = (name) => (String(name).match(/[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+/g) ?? [String(name)]).at(-1).toLowerCase()

/**
 * The root element a component returns: { tag, native } or null. Reads from the declaring line, the first JSX
 * after a `return` or an arrow, at most 60 lines on.
 */
/**
 * The JSX of the component's OWN return: a `return` at the top level of its body, not one in a helper or a callback
 * inside it (umami RealtimePaths: an inner render function returns <a>, the component returns a table).
 */
function ownReturn(body) {
  const open = /\)\s*(?::[^{=;]*?)?\s*(?:=>\s*)?\{/.exec(body)
  if (!open) return null
  let depth = 1
  for (let i = open.index + open[0].length; i < body.length && depth > 0; i++) {
    const ch = body[i]
    if (ch === '{') depth++
    else if (ch === '}') depth--
    else if (depth === 1 && ch === 'r' && /^return\b/.test(body.slice(i, i + 7)) && !/[\w$.]/.test(body[i - 1] ?? '')) {
      return /^return\s*\(?\s*<([A-Za-z][\w.]*)/.exec(body.slice(i)) ?? null
    }
  }
  return null
}
const TOP = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|const|let|var|class)\b/
export function rootOf(text, line) {
  if (typeof text !== 'string') return null
  const all = text.split('\n'), start = Math.max(0, (line ?? 1) - 1)
  // the body ends at the next top-level declaration (another component's `return` is not this one's root)
  let end = Math.min(all.length, start + 60)
  for (let i = start + 1; i < end; i++) if (TOP.test(all[i])) { end = i; break }
  const body = all.slice(start, end).join('\n')
  // an arrow component returns its JSX right after its own `=>`; any other component through `return`. A `=>` inside the
  // body (`items.map((i) => <span/>)`) is not the root.
  const decl = all[start] ?? ''
  // an arrow component (also inside forwardRef or memo, whose arrow can sit a few lines below the declaring line)
  // returns its JSX right after its own first `=>`, or from a block body; a function component through its own return
  let arrow = null
  if (!/\bfunction\b/.test(decl)) {
    const head = all.slice(start, Math.min(end, start + 8)).join('\n'), at = head.indexOf('=>')
    if (at >= 0) {
      const after = head.slice(at + 2)
      arrow = /^\s*\(?\s*<([A-Za-z][\w.]*)/.exec(after) ?? (/^\s*\{/.test(after) ? ownReturn(`) ${after}`) : null)
      if (!arrow) return null
    }
  }
  const m = arrow ?? ownReturn(body)
  if (!m) return null
  // shadcn's `const Comp = asChild ? Slot : "button"`: the native tag the local name stands for
  const local = /^[A-Z]/.test(m[1]) && new RegExp(`\\bconst\\s+${m[1]}\\s*=[^;\\n]*?["'\`]([a-z][a-z0-9]*)["'\`]`).exec(body)
  if (local) return { tag: local[1], native: true, via: m[1] }
  return { tag: m[1], native: /^[a-z]/.test(m[1]) }
}

/**
 * The families fact. `components`: components.json records; `values`, `unused`, `props`: those facts' records;
 * `readSource(file)`: the file's text or null (a file outside the project is never read).
 */
// props that every element takes: sharing them is no evidence of one part
const GENERIC_PROPS = new Set(['className', 'children', 'style', 'ref', 'id', 'asChild'])
/** Two members share props: at least half of the smaller own-prop list (props.json records) is in both. */
function shareProps(a, b) {
  const own = (p) => new Set((p?.props ?? []).map((x) => x.name).filter((n) => !GENERIC_PROPS.has(n)))
  const x = own(a), y = own(b), both = [...x].filter((n) => y.has(n)).length
  return Math.min(x.size, y.size) > 0 && both * 2 >= Math.min(x.size, y.size)
}
// The shortest `**/dir/name` import pattern for `file` that does not match `keep` (both without the extension).
export function guardPattern(file, keep) {
  const stem = (f) => String(f).replace(/\.[cm]?[jt]sx?$|\.astro$/, '').split('/'), parts = stem(file), other = stem(keep ?? '').join('/')
  for (let n = 1; n <= parts.length; n++) {
    const tail = parts.slice(-n).join('/')
    if (other !== tail && !other.endsWith(`/${tail}`)) return `**/${tail}`
  }
  return null
}

export function families({ components = [], values = [], unused = [], props = [], readSource = () => null }) {
  const valuesIn = (file) => values.filter((v) => v.file === file).length
  const dead = new Set(unused.filter((u) => u.kind === 'component').map((u) => `${u.file}#${u.name}`))
  const propsOf = (c) => props.find((p) => p.file === c.file && p.name === c.name)
  const by = new Map()
  let notJudged = 0
  for (const c of components) {
    const root = rootOf(readSource(c.file), c.line)
    const byName = STEMS[lastWord(c.name)] ?? null, byTag = root?.native ? TAGS[root.tag] ?? null : null
    const fam = byName ?? byTag
    if (!fam) continue
    if (!by.has(fam)) by.set(fam, [])
    by.get(fam).push({ c, root, rule: byName && byTag ? 'name and tag' : byName ? 'name' : 'tag' })
  }
  const records = []
  for (const [family, list] of [...by].sort(([a], [b]) => a.localeCompare(b))) {
    if (list.length < 2) continue
    const ui = list.filter((m) => m.c.in_ui_dir)
    // the library's base part has the family word alone as its name (Card; Dialog for modal): PaginationLink is a part of Pagination
    const base = ui.filter((m) => m.c.name.toLowerCase() === lastWord(m.c.name))
    const pool = ui.length ? base : list
    const top = Math.max(0, ...pool.map((m) => m.c.call_sites ?? 0))
    const best = pool.filter((m) => (m.c.call_sites ?? 0) === top)
    const canon = best.length === 1 ? best[0] : null
    const why = canon ? (ui.length ? 'the member in a ui/ folder named by the family word' + (base.length > 1 ? ' with the most call sites' : '') : 'the member with the most call sites')
      : ui.length && !base.length ? `no canonical member: no part in a ui/ folder is named by the family word alone (${ui.map((m) => m.c.name).slice(0, 5).join(', ')})`
      : `no canonical member: ${best.length} members tie${ui.length ? ' in ui/ folders' : ''} at ${top} call sites`
    const names = new Set(list.map((m) => m.c.name))
    // a copy returns the same native tag as the canonical member
    // only when the canonical member itself returns a native tag: a canonical that wraps a library part (umami DialogButton
    // returns <DialogTrigger>) gives no tag to copy, so no member is its copy
    const copyTag = canon?.root?.native ? canon.root.tag : null
    // the same tag is evidence of a copy only when the tag is the family's own (<button> for button) or the props agree
    const isCopy = (m) => m.root.tag === copyTag && (TAGS[copyTag] === family || shareProps(propsOf(m.c), propsOf(canon.c)))
    const members = list.map((m) => {
      // with no canonical member there is nothing to be a copy of: a member that returns the tag is `tied`, not counted
      const role = m === canon ? 'canonical' : m.c.in_ui_dir ? 'library' : !m.root ? 'not-judged'
        : m.root.native ? (!canon ? 'tied' : isCopy(m) ? 'copy' : m.root.tag === copyTag ? 'same-root' : 'other-root') : names.has(m.root.tag) ? 'wrapper' : 'other-root'
      if (role === 'not-judged') notJudged++
      const p = propsOf(m.c)
      return {
        name: m.c.name, file: m.c.file, line: m.c.line ?? null, role, joined_by: m.rule, root: m.root?.tag ?? null,
        call_sites: m.c.call_sites ?? 0, dead: dead.has(`${m.c.file}#${m.c.name}`), hard_coded_values_in_file: valuesIn(m.c.file),
        props_never_passed: p?.declared_but_unused ?? [],
        ...(role === 'copy' ? { guard_pattern: guardPattern(m.c.file, canon.c.file) } : {}),
      }
    }).sort((a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role) || a.file.localeCompare(b.file))
    const copies = members.filter((m) => m.role === 'copy').length
    records.push({
      id: family, family, canonical: canon?.c.name ?? null, canonical_file: canon?.c.file ?? null, canonical_why: why,
      members, copies, level: 'pattern', evidence: members.map((m) => Number.isInteger(m.line) ? { file: m.file, line: m.line } : { file: m.file, text: `${m.name}: the whole file is the component` }), // an .astro component has no declaration line
    })
  }
  return {
    // a family is a name or role match, so every record is level pattern (export-run.mjs levels)
    counts: { families: records.length, copies: records.reduce((a, r) => a + r.copies, 0), level_proved: 0, level_pattern: records.length },
    count_rules: { families: 'len records', copies: 'sum records copies', level_proved: 'count records where level=proved', level_pattern: 'count records where level=pattern' },
    records,
    limits: [
      'scope: a family is found by the last word of a name or by the native root tag; the rendered look is not compared, so two components with unrelated names and different root tags are not grouped.',
      'scope: the root tag is read by a regex from the declaring line on; a component that returns a variable, a fragment or a conditional is not judged.',
      ...(notJudged ? [`${notJudged} family members are not-judged: their root element could not be read, or is a component outside the family.`] : []),
    ],
  }
}
