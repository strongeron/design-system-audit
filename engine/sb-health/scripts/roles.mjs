// What a token DOES to the element you picked, read off the CSS properties that use it.
//
// With an element in hand, "is this a colour or a radius" is the wrong question: the useful one is
// which part of the element the token paints or sizes. So each property maps to a ROLE, and a token
// takes the role of the properties that read it.
//
// Measured on the demo before this existed, picking the catalog page's nav:
//
//   --radius-lg      border-radius                     filed under BORDER - a corner reported as a stroke
//   --spacing        padding, margin, gap (5 props)     filed under OTHER
//   --color-white    background-color                   Background, correct
//
// The six old roles were Text / Background / Border / Font / Other / Linked: every colour had a
// place and nothing else did. `border-radius` starts with `border`, so a radius was a border, and
// everything about space and size fell into Other together with transitions.
//
// The second half of this module is about what is NOT here. That same pick reads 18 tokens and the
// panel can show 6, because the table lists only tokens the project's theme source declares - the
// rest come from Tailwind's own default theme and cannot be edited here. A missing Spacing group
// then reads as "this element has no spacing tokens", which is false: its padding, margin and gap
// all come from `--spacing`, declared in a package. `outsideByRole` names those, so an absence
// says why it is absent instead of looking like a clean bill.

/** The groups, in the order a pick draws them. */
export const ROLES = ['Text', 'Background', 'Border', 'Radius', 'Shadow', 'Font', 'Spacing', 'Size', 'Motion', 'Other', 'Linked']

// First match wins, so `border-radius` is tested before the `border` prefix that would swallow it.
const BY_PROP = [
  [/^(?:color|fill|stroke|caret-color|text-decoration-color|-webkit-text-fill-color)$/, 'Text'],
  [/^background/, 'Background'],
  [/^border-(?:(?:top|bottom)-(?:left|right)-|(?:start|end)-(?:start|end)-)?radius$/, 'Radius'],
  [/^(?:border|outline)/, 'Border'],
  [/shadow$/, 'Shadow'],
  [/^(?:font|line-height|letter-spacing|text-transform|text-indent)/, 'Font'],
  [/^(?:padding|margin|gap|row-gap|column-gap|inset|top|right|bottom|left)/, 'Spacing'],
  [/^(?:width|height|min-|max-|flex-basis|block-size|inline-size)/, 'Size'],
  [/^(?:transition|animation)/, 'Motion'],
]

/** The role of one property, or null when no group claims it. `color (hover)` counts as `color`. */
export function roleOfProp(prop) {
  const bare = prop.replace(/ \(.+\)$/, '')
  return BY_PROP.find(([re]) => re.test(bare))?.[1] ?? null
}

/**
 * The role of a token, from every property that reads it.
 *
 * A token read by several properties takes the FIRST role in `ROLES` that any of them claims, so a
 * token used for both `color` and `background-color` stays Text - the behaviour the colour-only
 * version had, kept deliberately. No property in a group at all is `Other`; no properties at all is
 * `Linked`, which is how a raw token reached through a semantic one arrives.
 */
export function roleOf(props) {
  if (!props.length) return 'Linked'
  const found = new Set(props.map(roleOfProp).filter(Boolean))
  return ROLES.find((r) => found.has(r)) ?? 'Other'
}

/**
 * Per role, what the picked element reads there that the theme source does not declare.
 *
 * Split by the role of each PROPERTY, not of the token. One token can do several jobs: measured on
 * the demo's catalog page, `--spacing` drives `padding`, `gap`, `margin-bottom` and `inset` - and
 * also `width` and `height`. Filed under the token's one role it printed "gap, height, padding,
 * width" under Spacing and left Size saying nothing about it, so a group's note named properties
 * that are not that group's. A note answers "what drives this role", so the role of the property
 * is the right unit; the same token may therefore appear under two headings, which is what it does.
 *
 * `--tw-*` is left out: that is Tailwind's own plumbing (`--tw-shadow`, `--tw-leading`), set by the
 * utilities themselves rather than by anyone's theme, and naming it in every group would bury the
 * ones that matter. What is left is a theme token the project COULD declare and does not.
 *
 * @param tokens [{ name, props }] every token the pick reads
 * @param declared a Set of the names the theme source declares
 * @returns Map role -> { names, props }
 */
export function outsideByRole(tokens, declared) {
  const out = new Map()
  for (const t of tokens) {
    if (declared.has(t.name) || t.name.startsWith('--tw-')) continue
    for (const prop of t.props) {
      const bare = prop.replace(/ \(.+\)$/, '')
      const role = roleOfProp(bare) ?? 'Other'
      const at = out.get(role) ?? { names: new Map(), props: new Set() }
      // the resolved value rides along: it is what an Adopt writes into the project's own theme
      at.names.set(t.name, t.value ?? '')
      at.props.add(bare)
      out.set(role, at)
    }
  }
  return new Map([...out].map(([role, at]) => [role, {
    names: [...at.names.keys()].sort(),
    values: Object.fromEntries(at.names),
    props: [...at.props].sort(),
  }]))
}

/**
 * Does a token's NAME fit the property, by family?
 *
 * The raw-paint rewrite matches by VALUE, through the browser: a token whose computed value equals
 * the paint's is a candidate. Value alone is not intent. Measured on the clean harness app, the
 * probe's `padding: 16px` offered `use --space-4` AND `use --text-md`, because `--text-md: 1rem`
 * is also 16px — and `padding: var(--text-md)` is the property→family misuse that this plugin's
 * own health check reports. A panel that offers it is arguing with itself.
 *
 * So both sides are read down to a coarse KIND, and a candidate whose kind CONTRADICTS the
 * property's is dropped. A kind nothing claims is neutral and never drops a candidate: a project
 * is free to name its tokens `--brand-gap-sm`, and a rule that cannot read a name must not
 * pretend it did. Colour is one kind, not four: `--color-*` carries no sub-role in its name, so it
 * fits `color`, `background`, a border colour and a shadow alike.
 */
const KIND_BY_ROLE = { Text: 'color', Background: 'color', Border: 'color', Shadow: 'shadow', Radius: 'radius', Font: 'font', Spacing: 'space', Size: 'space', Motion: 'motion' }
const KIND_BY_NAME = [
  [/^--(?:color|palette)-|-color(?:-|$)/, 'color'],
  [/^--radius/, 'radius'],
  [/^--(?:shadow|elevation)/, 'shadow'],
  [/^--(?:font|text|leading|tracking|line-height|letter-spacing)/, 'font'],
  [/^--(?:spacing|space|gap|inset|size)/, 'space'],
  [/^--(?:duration|ease|transition|animate)/, 'motion'],
]
/** color palette steps and base colors are raw; other colors are semantic; non-colors are scale. */
export function layerOf(name) {
  if (!name.startsWith('--color-')) return 'scale'
  return /-\d+$/.test(name) || name === '--color-white' || name === '--color-black' ? 'raw' : 'semantic'
}

/** The coarse kind of a property, or null when no role claims it. */
export const kindOfProp = (prop) => KIND_BY_ROLE[roleOfProp(prop)] ?? null
/** The coarse kind a token's name declares, or null when the name says nothing. */
export const kindOfName = (name) => KIND_BY_NAME.find(([re]) => re.test(name))?.[1] ?? null
// a `--text-*` value that is a type step: a length, a number, a sum of them, or another type token
const TYPE_STEP = /^(-?[\d.]+[a-z%]*|calc\(|clamp\(|min\(|max\(|var\(--(?:text|font|leading|tracking|size)|balance$|pretty$|wrap$|nowrap$|stable$)/i
const FOUNDATION = { color: 'Colour', space: 'Space', radius: 'Radius', font: 'Type', shadow: 'Shadow', motion: 'Motion' }
/**
 * The foundation layer a token belongs to, or null. `--text-*` is both a Tailwind type step and a
 * common name for a text colour, so its value decides.
 */
export function foundationOf(name, value = '') {
  if (/^--text-/.test(name)) return !String(value).trim() || TYPE_STEP.test(String(value).trim()) ? 'Type' : 'Colour'
  if (/^--(?:bg|fg|border|surface|brand)(?:-|$)/.test(name)) return 'Colour'
  return FOUNDATION[kindOfName(name)] ?? null
}
export const FOUNDATIONS = ['Colour', 'Space', 'Radius', 'Type', 'Shadow', 'Motion']

/**
 * The properties a token can stand in for: the ones a token FAMILY covers.
 *
 * It lived in `page.ts` as the filter for "what counts as a raw paint". It is here because the WRITE
 * needs the same list: `swapRaw` took any property at all, so `cli.mjs swap . src/card.css .card
 * flex-direction --space-2` wrote `flex-direction: var(--space-2)` — a declaration no panel would
 * ever offer and a value the property cannot take. A list the reader and the writer disagree on is
 * two lists.
 */
export const TOKENISABLE = /^(color|background(-color)?|border(-[a-z]+)?-color|border-radius|box-shadow|font-family|font-size|font-weight|line-height|letter-spacing|padding(-[a-z]+)?|margin(-[a-z]+)?|gap|row-gap|column-gap|outline-color|(min-|max-)?(width|height|inline-size|block-size)|flex-basis)$/

/**
 * A length is ONE family, and the size properties are in it.
 *
 * `width` was outside this list, so a pick on a card with `width: 320px` reported nothing to say
 * about it: the page scan reads raw paints through this same regex, so a property outside it is
 * not merely unwritable, it is invisible. The Size role and the `--size-*` name have both been
 * here since the roles were split out — only the property list had not caught up.
 *
 * `--size-*`, `--space-*`, `--spacing` and `--gap-*` stay ONE kind rather than splitting size off
 * from space, because the demo really does drive `width` and `height` from `--spacing`, the same
 * token its padding and gaps read (the `outsideByRole` note above measured it). A kind that
 * refused that would be inventing a rule this project does not follow. The guard that earns its
 * place is the one between families a value cannot cross: `padding: var(--text-md)` is 16px and
 * still wrong, and `fitsProp` still refuses it.
 */

/**
 * The layout properties a pick can set, and the values each one takes.
 *
 * These are the other half of "can I change how this looks from here", and a token cannot answer
 * it: `justify-content: center` is a keyword, not a length, so there is no token family to stand
 * in for it and the swap path has nothing to offer. The panel sets the value itself.
 *
 * The lists are CLOSED on purpose. A layout edit arrives over the addon channel and ends as text
 * written into a project's stylesheet, so the writer takes a value from this table or it takes
 * nothing — `checkLayout` is the only door. `grid-template-columns` has no closed keyword set of
 * its own, so the table names the shape the panel offers instead: a column count, written as
 * `minmax(0, 1fr)` rather than `1fr`, because a bare `1fr` floors at the content's min-width and
 * a long word then pushes the column wider than its share.
 */
export const LAYOUT = {
  'display': ['block', 'flex', 'inline-flex', 'grid', 'inline-grid'],
  'flex-direction': ['row', 'row-reverse', 'column', 'column-reverse'],
  'flex-wrap': ['nowrap', 'wrap', 'wrap-reverse'],
  'justify-content': ['flex-start', 'center', 'flex-end', 'space-between', 'space-around', 'space-evenly'],
  'align-items': ['stretch', 'flex-start', 'center', 'flex-end', 'baseline'],
  'align-content': ['stretch', 'flex-start', 'center', 'flex-end', 'space-between', 'space-around'],
  'justify-items': ['stretch', 'start', 'center', 'end'],
  'grid-template-columns': ['none', ...[1, 2, 3, 4, 5, 6].map((n) => `repeat(${n}, minmax(0, 1fr))`)],
  'grid-auto-flow': ['row', 'column', 'row dense'],
}

/** Every property `LAYOUT` covers, as the page scan's filter. */
export const LAYOUT_PROPS = new RegExp(`^(${Object.keys(LAYOUT).join('|')})$`)

/**
 * Why this property cannot be set to this value, or null when it can.
 *
 * Two refusals again, for the same reason `swapBlocker` has two: a property outside the table is a
 * property the panel never offers, and a value outside its list is a value the panel never drew.
 * Either one reaching the writer means the request did not come from the panel.
 */
export function checkLayout(prop, value) {
  const allowed = LAYOUT[prop]
  if (!allowed) return `${prop} is not a layout property the panel sets`
  if (!allowed.includes(value)) return `${prop} does not take ${value} here (the panel offers ${allowed.join(', ')})`
  return null
}

/**
 * Why this property cannot take this token, or null when it can. Two different refusals, because
 * they are two different mistakes: a property outside the list has no token family at all, and a
 * property inside it can still be handed a token whose family fights it.
 */
export function swapBlocker(prop, name) {
  if (!TOKENISABLE.test(prop)) return `${prop} is not a property a token stands in for`
  if (!fitsProp(prop, name)) return `${name} is a ${kindOfName(name)} token and ${prop} wants ${kindOfProp(prop)}`
  return null
}

/** True unless the two kinds are both known and different. */
export function fitsProp(prop, name) {
  const want = kindOfProp(prop)
  const has = kindOfName(name)
  return !want || !has || want === has
}
