// sb-tokens CSS reader + writer. Node and browser safe (no imports).
//
// The walker is the same brace-aware block walk as sb-figma css-tokens.mjs, sb-inventory
// token-usage.py and TokensCanvas.tsx, extended with each value's exact offset so the writer can
// splice ONLY the value text: comments, order and formatting stay byte-for-byte.

export const DEFAULT_DARK = ['.dark', '[data-theme=dark]', '[data-mode=dark]', 'prefers-color-scheme: dark']

const norm = (s) => s.replace(/["'\s]/g, '').toLowerCase()

/**
 * How to FORCE a dark selector on, and on which element.
 *
 * `darkMatcher` above only has to recognise a dark block in a stylesheet. Turning dark on to read a
 * value back is harder, because the selector says which element has to carry the class or the
 * attribute: `.dark` matches anything, `html.dark` matches only <html>, `body[data-theme=dark]`
 * only <body>. Toggling a class on the wrong element leaves the rule unmatched, the probe reads
 * LIGHT values, and the panel shows wrong numbers — worse than showing none, which is why this
 * returns the host rather than widening the pattern (O5).
 *
 * → { host: 'root' | 'body' | 'self', cls } or { host, attr: [name, value] }
 * → null when it cannot be forced at all: a media query, or any shape not listed here. The caller
 *   reads light only, and the panel draws no dark chip, which is the honest answer.
 */
export function darkSwitch(selector) {
  const m = String(selector).trim().match(
    /^(html|body|:root|\*)?(?:\.([\w-]+)|\[([\w-]+)(?:\s*=\s*["']?([^"'\]]*)["']?)?\])$/i,
  )
  if (!m) return null
  const [, where, cls, attr, value] = m
  const host = /^(html|:root)$/i.test(where ?? '') ? 'root' : /^body$/i.test(where ?? '') ? 'body' : 'self'
  return cls ? { host, cls } : { host, attr: [attr, value ?? ''] }
}

function darkMatcher(selectors) {
  const keys = selectors.map(norm)
  // a class selector must end there: `.dark` matches `.dark .x`, not `.darker`
  return (text) => {
    const p = norm(text)
    return keys.some((k) => {
      for (let i = p.indexOf(k); i >= 0; i = p.indexOf(k, i + 1)) if (!/[\w-]/.test(p[i + k.length] ?? '')) return true
      return false
    })
  }
}

function themeOf(prelude, isDark) {
  if (/^@media/i.test(prelude)) return isDark(prelude) ? 'dark' : 'light'
  const parts = prelude.replace(/:not\([^)]*\)/gi, '').split(',')
  const dark = parts.filter((p) => isDark(p)).length
  return dark === 0 ? 'light' : dark === parts.length ? 'dark' : 'both'
}

/**
 * Every custom-property declaration in `css`, in source order:
 * { name, value, scope: 'light'|'dark'|'both', selector, line, start, end } where
 * css.slice(start, end) === value (the raw value text, trimmed).
 */
export function declarations(css, darkSelectors = DEFAULT_DARK) {
  return walkDecls(css, darkSelectors, '--[a-zA-Z0-9_-]+')
}

/**
 * Every ORDINARY declaration, the same walk with the same offsets: `color: #1f6feb` in a component's
 * own rule, not `--color-fg`. The panel needs these to point one at a token (`swapToToken`); the
 * token reader above never sees them, so its own regex still matches custom properties only.
 */
export function styleDeclarations(css, darkSelectors = DEFAULT_DARK) {
  // the ordinary-name pattern also matches a custom property, so the name decides, not the regex
  return walkDecls(css, darkSelectors, '[-a-zA-Z][-a-zA-Z0-9]*').filter((d) => !d.name.startsWith('--'))
}

function walkDecls(css, darkSelectors, nameSrc) {
  const isDark = darkMatcher(darkSelectors)
  // blank comments with spaces of the same length, so every offset still points into the original
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '))
  const out = []
  const stack = []
  // built per call: the name pattern is the one thing that differs between the two readers above
  // linear time: a name starts only where no name character comes before it, so a long run of
  // hyphens with no colon is tried once, not from every position; and the value is taken greedy and its trailing
  // space cut in code, so a long space run inside a value is not tried at every length
  const declRe = new RegExp(`(?<![\\w-])(${nameSrc})\\s*:\\s*([^;{}]*)(?:;|$)`, 'dg')
  const take = (chunk, offset) => {
    if (!stack.length) return
    const themes = stack.map((b) => b.theme)
    const scope = themes.includes('dark') ? 'dark' : themes.includes('both') ? 'both' : 'light'
    for (const m of chunk.matchAll(declRe)) {
      const vs = m.indices[2][0], ve = vs + m[2].trimEnd().length
      const start = offset + vs
      const [ds, de] = m.indices[0]
      const [ns, ne] = m.indices[1]
      out.push({
        name: m[1], value: css.slice(start, offset + ve), scope, selector: stack[stack.length - 1].prelude,
        line: text.slice(0, offset + ns).split('\n').length, start, end: offset + ve,
        // `declRe` ends on `;` OR the end of the block, and the `$` branch has already eaten the
        // trailing `\s*` — so without a semicolon the match runs past the value. Stop at the value
        // instead, so declEnd is always just past the declaration's own text.
        declStart: offset + ds, declEnd: css[offset + de - 1] === ';' ? offset + de : offset + ve,
        nameStart: offset + ns, nameEnd: offset + ne,
      })
    }
  }
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch !== '{' && ch !== '}') continue
    const chunk = text.slice(start, i)
    if (ch === '{') {
      const cut = chunk.lastIndexOf(';') + 1 // declarations of the enclosing block before this nested one
      take(chunk.slice(0, cut), start)
      const prelude = chunk.slice(cut).trim().replace(/\s+/g, ' ')
      stack.push({ theme: themeOf(prelude, isDark), prelude })
    } else {
      take(chunk, start)
      stack.pop()
    }
    start = i + 1
  }
  return out
}

/** The declaration that holds `name` for `theme` ('light' | 'dark'), or undefined. A light edit prefers
 *  a light-only block and falls back to a `:root, .dark {}` block that feeds both themes. */
export function findDeclaration(css, name, theme, darkSelectors = DEFAULT_DARK) {
  const all = declarations(css, darkSelectors).filter((d) => d.name === name)
  return all.find((d) => d.scope === theme) ?? all.find((d) => d.scope === 'both')
}

/** Reject values that could break out of the declaration. The panel is the trust boundary. */
export function checkValue(value) {
  if (typeof value !== 'string' || !value.trim()) return 'value is empty'
  if (/[;{}]|\/\*|\*\/|[\r\n]/.test(value)) return 'value may not contain ; { } comments or line breaks'
  return null
}

/**
 * `css` with the value of `name` in `theme` replaced. Throws when the value is unsafe or the
 * declaration does not exist (adding declarations is a later phase). A no-op edit returns `css` unchanged.
 */
export function setValue(css, { name, theme, value }, darkSelectors = DEFAULT_DARK) {
  const bad = checkValue(value)
  if (bad) throw new Error(`${name}: ${bad}`)
  const d = findDeclaration(css, name, theme, darkSelectors)
  if (!d) throw new Error(`${name}: no ${theme} declaration to edit`)
  const v = value.trim()
  return d.value === v ? css : css.slice(0, d.start) + v + css.slice(d.end)
}

const NAME_RE = /^--[a-zA-Z0-9_-]+$/

/** How many leading `-`-separated segments two token names share. `--color-brand-700` and
 *  `--color-brand-600` share 4; `--color-amber-100` shares 3. */
export const kinship = (a, b) => {
  const x = a.split('-')
  const y = b.split('-')
  let n = 0
  while (n < x.length && n < y.length && x[n] === y[n]) n++
  return n
}

/**
 * Where a new declaration goes after the one ending at `declEnd`: the end of that line when nothing
 * but whitespace and comments follows, so a trailing `/* … *\/` keeps documenting the token it was
 * written for; otherwise right after the declaration, because the line holds something else (another
 * declaration, the closing brace).
 */
function lineEndFor(css, declEnd) {
  const nl = css.indexOf('\n', declEnd)
  const eol = nl < 0 ? css.length : nl
  const rest = css.slice(declEnd, eol).replace(/\/\*[\s\S]*?\*\//g, '')
  return /^\s*$/.test(rest) ? eol : declEnd
}

/** The indentation of the line `at` sits on, or '' when something else shares the line. */
function indentAt(css, at) {
  const pre = css.slice(css.lastIndexOf('\n', at) + 1, at)
  return /^\s*$/.test(pre) ? pre : ''
}

/**
 * The declaration a new token should sit after: the nearest sibling by name among the declarations
 * this theme can write, else the last of them. A later declaration wins a tie, so an add lands at the
 * end of its own run (`--color-brand-700` after `--color-brand-600`, not before it).
 */
export function anchorFor(decls, name, theme) {
  let best = null
  let bestK = -1
  for (const d of decls) {
    if (d.scope !== theme && d.scope !== 'both') continue
    const k = kinship(name, d.name)
    if (k >= bestK) { bestK = k; best = d }
  }
  return best
}

/**
 * `css` with `name` declared for `theme`, on its own line after its nearest sibling, at that line's
 * indentation. Throws when the token already exists for this theme (use `setValue`) or the file has no
 * block this theme can write. An `@theme` block declares no dark scope, so a dark add needs another file.
 */
export function addValue(css, { name, theme, value }, darkSelectors = DEFAULT_DARK) {
  if (!NAME_RE.test(name ?? '')) throw new Error(`${name}: not a custom-property name`)
  const bad = checkValue(value)
  if (bad) throw new Error(`${name}: ${bad}`)
  const decls = declarations(css, darkSelectors)
  if (decls.some((d) => d.name === name && (d.scope === theme || d.scope === 'both'))) {
    throw new Error(`${name}: already declared for ${theme}; change it with set`)
  }
  const anchor = anchorFor(decls, name, theme)
  if (!anchor) throw new Error(`${name}: no ${theme} block in this file to add to`)
  // the last declaration of a block may carry no semicolon; the new one needs it to follow
  const semi = css[anchor.declEnd - 1] === ';' ? '' : ';'
  const withSemi = css.slice(0, anchor.declEnd) + semi + css.slice(anchor.declEnd)
  const at = lineEndFor(withSemi, anchor.declEnd + semi.length)
  const line = `\n${indentAt(css, anchor.declStart)}${name}: ${value.trim()};`
  return withSemi.slice(0, at) + line + withSemi.slice(at)
}

/**
 * `css` with the `theme` declaration of `name` deleted. The whole line goes when the declaration is
 * alone on it, so no blank line is left behind. Throws when there is no such declaration.
 *
 * The caller owns the dangerous part: deleting a token that is still used breaks the app without
 * breaking the CSS, and for a Tailwind `@theme` token the call sites never name the property. ADR 0002
 * puts that guard in `apply`, which refuses a remove unless the usage count is zero.
 */
export function removeValue(css, { name, theme }, darkSelectors = DEFAULT_DARK) {
  const d = findDeclaration(css, name, theme, darkSelectors)
  if (!d) throw new Error(`${name}: no ${theme} declaration to remove`)
  const ls = css.lastIndexOf('\n', d.declStart) + 1
  const nl = css.indexOf('\n', d.declEnd)
  const le = nl < 0 ? css.length : nl
  const alone = /^\s*$/.test(css.slice(ls, d.declStart)) && /^\s*$/.test(css.slice(d.declEnd, le))
  return alone ? css.slice(0, ls) + css.slice(le + 1) : css.slice(0, d.declStart) + css.slice(d.declEnd)
}

/**
 * `css` with every declaration of `name` renamed to `to`, in every scope — a token is one name, so a
 * rename that touched one theme would split it. Only the name text moves; values, comments, order and
 * formatting stay byte-for-byte. Throws when `name` is not declared here or `to` already is.
 *
 * This renames the DECLARATION only. Call sites are the caller's problem, and for a Tailwind-derived
 * token they cannot be followed by text at all: the app says `bg-amber-100`, never `--color-amber-100`.
 * `apply` therefore refuses a rename on any token with a derived utility.
 */
export function renameValue(css, { name, to }, darkSelectors = DEFAULT_DARK) {
  if (!NAME_RE.test(to ?? '')) throw new Error(`${to}: not a custom-property name`)
  if (to === name) return css
  const decls = declarations(css, darkSelectors)
  const mine = decls.filter((d) => d.name === name)
  if (!mine.length) throw new Error(`${name}: not declared in this file`)
  if (decls.some((d) => d.name === to)) throw new Error(`${to}: already declared; pick another name`)
  // back to front, so each splice leaves the earlier offsets valid
  let out = css
  for (const d of [...mine].sort((a, b) => b.nameStart - a.nameStart)) {
    out = out.slice(0, d.nameStart) + to + out.slice(d.nameEnd)
  }
  return out
}

const PROP_RE = /^[-a-zA-Z][-a-zA-Z0-9]*$/
const sameSelector = (s) => String(s).replace(/\s+/g, '').toLowerCase()

/**
 * `css` with the `prop` of the rule written as `selector` pointed at `token`: `background: #1f6feb`
 * becomes `background: var(--color-primary)`. Returns { css, from, line }; only the value text moves.
 *
 * This is the one write in this file that is NOT a custom property. A raw paint lives in the
 * component's own stylesheet, and the panel could only ever report it: a pick on such an
 * element listed what paints it and said no field here can change it. This is the one-line rewrite
 * that answers that — the paint joins the ones the panel edits, because the value is a token now.
 *
 * It refuses rather than guesses, and each refusal says what to do instead:
 *  - no rule written that way (the file may NEST it, and the browser reports the resolved selector),
 *  - that rule declares no such property,
 *  - it declares it more than once,
 *  - the value already reads a token,
 *  - the value's parentheses do not balance, which is the one shape the declaration walk cannot see
 *    the end of (`url(data:image/png;base64,…)` ends at the `;` inside it).
 */
export function swapToToken(css, { selector, prop, token }, darkSelectors = DEFAULT_DARK) {
  if (!NAME_RE.test(token ?? '')) throw new Error(`${token}: not a custom-property name`)
  return setDeclaration(css, { selector, prop, value: `var(${token})` }, darkSelectors)
}

/**
 * `css` with the `prop` of the rule written as `selector` set to `value`. Returns { css, from, line };
 * only the value text moves.
 *
 * `swapToToken` is this function with `var(--token)` as the value, and it was this function before
 * the layout band existed. They are one write because they are one edit — find the declaration, or
 * refuse with the reason; replace its value text and nothing else — and the refusals are the part
 * worth sharing. A second copy would have drifted on exactly the cases that took measuring to find:
 * a rule the file NESTS rather than writes, a property declared twice, a value whose parentheses
 * the declaration walk cannot see the end of.
 *
 * It does NOT validate `value` against the property. The two callers do, each against its own
 * table (`swapBlocker`, `checkLayout`), because the question differs: a token has to suit the
 * property's family, a keyword has to be one the panel actually drew.
 */
export function setDeclaration(css, { selector, prop, value }, darkSelectors = DEFAULT_DARK) {
  if (!PROP_RE.test(prop ?? '')) throw new Error(`${prop}: not a property name`)
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${prop}: no value to write`)
  // the value ends up in a declaration, so anything that could end one early or open a new rule is
  // not a value — the callers' tables already refuse this, and a writer that trusts its caller is
  // one caller away from writing whatever arrives on the channel
  if (/[;{}]|\/\*/.test(value)) throw new Error(`${prop}: ${value} is not a single declaration value`)
  const decls = styleDeclarations(css, darkSelectors)
  const hits = decls.filter((d) => sameSelector(d.selector) === sameSelector(selector) && d.name.toLowerCase() === prop.toLowerCase())
  if (!hits.length) {
    throw new Error(decls.some((d) => sameSelector(d.selector) === sameSelector(selector))
      ? `${selector} declares no ${prop} in this file`
      : `this file has no rule written as ${selector} (it may nest it); write ${prop}: ${value} on that declaration by hand`)
  }
  if (hits.length > 1) throw new Error(`${selector} declares ${prop} ${hits.length} times in this file; the panel will not guess which one`)
  const [d] = hits
  if (d.value.includes('var(')) throw new Error(`${selector} already reads ${d.value} for ${prop}`)
  if ((d.value.match(/\(/g) ?? []).length !== (d.value.match(/\)/g) ?? []).length) {
    throw new Error(`${selector} { ${prop}: ${d.value} }: the panel cannot see where this value ends, so it will not rewrite it`)
  }
  return { css: css.slice(0, d.start) + value + css.slice(d.end), from: d.value, line: d.line }
}

/**
 * The selector a CSS Module's file writes, from the one the browser reports: `._tile_1c5ji_1` (Vite) or
 * `.Tile_tile__1c5ji` (Next.js) is `.tile` in the file. A class with no single match stays as it is, so the
 * writer refuses it. `names` maps a built name to its local one, from the bundler itself, so a custom
 * `generateScopedName` is read too when the server has it.
 */
export function moduleSelector(css, file, selector, bundled = null) {
  if (!/\.module\.(css|scss|less)$/.test(file) || typeof selector !== 'string') return selector
  const names = new Set([...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1]))
  return selector.replace(/\.(-?[_a-zA-Z][\w-]*)/g, (whole, built) => {
    if (names.has(built)) return whole
    const told = bundled?.get(built)
    if (told && names.has(told)) return `.${told}`
    const hits = [...names].filter((n) => built.length > n.length && (new RegExp(`^_${n}_[\\w-]{5}_\\d+$`).test(built) || new RegExp(`^[\\w-]+_${n}__[\\w-]{5}$`).test(built)))
    return hits.length === 1 ? `.${hits[0]}` : whole
  })
}

/** `css` with every `var(--name)` reference pointed at `to`. Only the reference text moves. */
export function renameReferences(css, name, to) {
  // escaped, not trusted: `checkOp` validates the name, but it lives in server.mjs and this function is
  // exported. A caller that skips `apply` — a CLI door, a test, an agent entry point — would otherwise
  // build a regex out of whatever it was handed: `--a(b` throws, and a `.` quietly matches other tokens.
  const rx = new RegExp(`var\\(\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g')
  return css.replace(rx, (m) => m.replace(name, to))
}
