// colour-map.mjs — the suggested colour map of the semantic colour task:
// for each palette class and raw colour, the nearest declared role token by value.
// A suggestion, never a decision: the agent proposes the map and a person approves it (step 2 of the task).
//
// Distance is ΔE OK: the Euclidean distance in OKLab (Björn Ottosson, 2020), on the colour channels only; alpha is
// shown, not measured. sRGB is gamma-decoded with the sRGB curve; oklch() is converted to OKLab directly.
// limit: own parser for hex, rgb(), hsl(), oklch(), oklab() and the named colours; lab(), lch(), hwb(), color(), color-mix()
// read as "not parsed". Upgrade: colorjs.io (the contrast stage pins it for --with-contrast, but
// runs it only through npx, so the base audit has no copy to import).

/** The values-fact kinds of the colours task: hard-coded colours, and palette classes. report-page.mjs (the task) and
 * plan.mjs (its rows) read this one list. */
export const COLOUR_KINDS = ['raw-color', 'no-raw-color', 'no-style-color'], PALETTE_KINDS = ['palette-class', 'no-spectral-color']

/** ΔE OK below this is the same colour to the eye: the row is exact. */
export const EXACT = 0.02
/** ΔE OK at or above this: no declared token is close, so the row needs a new role. It is more than one Tailwind step
 *  (gray-100 → gray-200 is 0.039, red-500 → red-600 0.061, blue-500 → blue-600 0.084). */
export const NO_TOKEN = 0.1

// Tailwind 4's default palette, copied from tailwindcss 4.3.3 theme.css (MIT): oklch L% C H for the steps 50…950.
// limit: a fixed copy; a Tailwind 3 project or a newer palette may differ (the task says so). Upgrade: read the
// installed theme.css at audit time (tailwind_defaults.py already finds it) and write the values into a fact.
const STEPS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950]
const TW4 = {
  red: '97.1 0.013 17.38|93.6 0.032 17.717|88.5 0.062 18.334|80.8 0.114 19.571|70.4 0.191 22.216|63.7 0.237 25.331|57.7 0.245 27.325|50.5 0.213 27.518|44.4 0.177 26.899|39.6 0.141 25.723|25.8 0.092 26.042',
  orange: '98 0.016 73.684|95.4 0.038 75.164|90.1 0.076 70.697|83.7 0.128 66.29|75 0.183 55.934|70.5 0.213 47.604|64.6 0.222 41.116|55.3 0.195 38.402|47 0.157 37.304|40.8 0.123 38.172|26.6 0.079 36.259',
  amber: '98.7 0.022 95.277|96.2 0.059 95.617|92.4 0.12 95.746|87.9 0.169 91.605|82.8 0.189 84.429|76.9 0.188 70.08|66.6 0.179 58.318|55.5 0.163 48.998|47.3 0.137 46.201|41.4 0.112 45.904|27.9 0.077 45.635',
  yellow: '98.7 0.026 102.212|97.3 0.071 103.193|94.5 0.129 101.54|90.5 0.182 98.111|85.2 0.199 91.936|79.5 0.184 86.047|68.1 0.162 75.834|55.4 0.135 66.442|47.6 0.114 61.907|42.1 0.095 57.708|28.6 0.066 53.813',
  lime: '98.6 0.031 120.757|96.7 0.067 122.328|93.8 0.127 124.321|89.7 0.196 126.665|84.1 0.238 128.85|76.8 0.233 130.85|64.8 0.2 131.684|53.2 0.157 131.589|45.3 0.124 130.933|40.5 0.101 131.063|27.4 0.072 132.109',
  green: '98.2 0.018 155.826|96.2 0.044 156.743|92.5 0.084 155.995|87.1 0.15 154.449|79.2 0.209 151.711|72.3 0.219 149.579|62.7 0.194 149.214|52.7 0.154 150.069|44.8 0.119 151.328|39.3 0.095 152.535|26.6 0.065 152.934',
  emerald: '97.9 0.021 166.113|95 0.052 163.051|90.5 0.093 164.15|84.5 0.143 164.978|76.5 0.177 163.223|69.6 0.17 162.48|59.6 0.145 163.225|50.8 0.118 165.612|43.2 0.095 166.913|37.8 0.077 168.94|26.2 0.051 172.552',
  teal: '98.4 0.014 180.72|95.3 0.051 180.801|91 0.096 180.426|85.5 0.138 181.071|77.7 0.152 181.912|70.4 0.14 182.503|60 0.118 184.704|51.1 0.096 186.391|43.7 0.078 188.216|38.6 0.063 188.416|27.7 0.046 192.524',
  cyan: '98.4 0.019 200.873|95.6 0.045 203.388|91.7 0.08 205.041|86.5 0.127 207.078|78.9 0.154 211.53|71.5 0.143 215.221|60.9 0.126 221.723|52 0.105 223.128|45 0.085 224.283|39.8 0.07 227.392|30.2 0.056 229.695',
  sky: '97.7 0.013 236.62|95.1 0.026 236.824|90.1 0.058 230.902|82.8 0.111 230.318|74.6 0.16 232.661|68.5 0.169 237.323|58.8 0.158 241.966|50 0.134 242.749|44.3 0.11 240.79|39.1 0.09 240.876|29.3 0.066 243.157',
  blue: '97 0.014 254.604|93.2 0.032 255.585|88.2 0.059 254.128|80.9 0.105 251.813|70.7 0.165 254.624|62.3 0.214 259.815|54.6 0.245 262.881|48.8 0.243 264.376|42.4 0.199 265.638|37.9 0.146 265.522|28.2 0.091 267.935',
  indigo: '96.2 0.018 272.314|93 0.034 272.788|87 0.065 274.039|78.5 0.115 274.713|67.3 0.182 276.935|58.5 0.233 277.117|51.1 0.262 276.966|45.7 0.24 277.023|39.8 0.195 277.366|35.9 0.144 278.697|25.7 0.09 281.288',
  violet: '96.9 0.016 293.756|94.3 0.029 294.588|89.4 0.057 293.283|81.1 0.111 293.571|70.2 0.183 293.541|60.6 0.25 292.717|54.1 0.281 293.009|49.1 0.27 292.581|43.2 0.232 292.759|38 0.189 293.745|28.3 0.141 291.089',
  purple: '97.7 0.014 308.299|94.6 0.033 307.174|90.2 0.063 306.703|82.7 0.119 306.383|71.4 0.203 305.504|62.7 0.265 303.9|55.8 0.288 302.321|49.6 0.265 301.924|43.8 0.218 303.724|38.1 0.176 304.987|29.1 0.149 302.717',
  fuchsia: '97.7 0.017 320.058|95.2 0.037 318.852|90.3 0.076 319.62|83.3 0.145 321.434|74 0.238 322.16|66.7 0.295 322.15|59.1 0.293 322.896|51.8 0.253 323.949|45.2 0.211 324.591|40.1 0.17 325.612|29.3 0.136 325.661',
  pink: '97.1 0.014 343.198|94.8 0.028 342.258|89.9 0.061 343.231|82.3 0.12 346.018|71.8 0.202 349.761|65.6 0.241 354.308|59.2 0.249 0.584|52.5 0.223 3.958|45.9 0.187 3.815|40.8 0.153 2.432|28.4 0.109 3.907',
  rose: '96.9 0.015 12.422|94.1 0.03 12.58|89.2 0.058 10.001|81 0.117 11.638|71.2 0.194 13.428|64.5 0.246 16.439|58.6 0.253 17.585|51.4 0.222 16.935|45.5 0.188 13.697|41 0.159 10.272|27.1 0.105 12.094',
  slate: '98.4 0.003 247.858|96.8 0.007 247.896|92.9 0.013 255.508|86.9 0.022 252.894|70.4 0.04 256.788|55.4 0.046 257.417|44.6 0.043 257.281|37.2 0.044 257.287|27.9 0.041 260.031|20.8 0.042 265.755|12.9 0.042 264.695',
  gray: '98.5 0.002 247.839|96.7 0.003 264.542|92.8 0.006 264.531|87.2 0.01 258.338|70.7 0.022 261.325|55.1 0.027 264.364|44.6 0.03 256.802|37.3 0.034 259.733|27.8 0.033 256.848|21 0.034 264.665|13 0.028 261.692',
  zinc: '98.5 0 none|96.7 0.001 286.375|92 0.004 286.32|87.1 0.006 286.286|70.5 0.015 286.067|55.2 0.016 285.938|44.2 0.017 285.786|37 0.013 285.805|27.4 0.006 286.033|21 0.006 285.885|14.1 0.005 285.823',
  neutral: '98.5 0 none|97 0 none|92.2 0 none|87 0 none|70.8 0 none|55.6 0 none|43.9 0 none|37.1 0 none|26.9 0 none|20.5 0 none|14.5 0 none',
  stone: '98.5 0.001 106.423|97 0.001 106.424|92.3 0.003 48.717|86.9 0.005 56.366|70.9 0.01 56.259|55.3 0.013 58.071|44.4 0.011 73.639|37.4 0.01 67.558|26.8 0.007 34.298|21.6 0.006 56.043|14.7 0.004 49.25',
  mauve: '98.5 0 none|96 0.003 325.6|92.2 0.005 325.62|86.5 0.012 325.68|71.1 0.019 323.02|54.2 0.034 322.5|43.5 0.029 321.78|36.4 0.029 323.89|26.3 0.024 320.12|21.2 0.019 322.12|14.5 0.008 326',
  olive: '98.8 0.003 106.5|96.6 0.005 106.5|93 0.007 106.5|88 0.011 106.6|73.7 0.021 106.9|58 0.031 107.3|46.6 0.025 107.3|39.4 0.023 107.4|28.6 0.016 107.4|22.8 0.013 107.4|15.3 0.006 107.1',
  mist: '98.7 0.002 197.1|96.3 0.002 197.1|92.5 0.005 214.3|87.2 0.007 219.6|72.3 0.014 214.4|56 0.021 213.5|45 0.017 213.2|37.8 0.015 216|27.5 0.011 216.9|21.8 0.008 223.9|14.8 0.004 228.8',
  taupe: '98.6 0.002 67.8|96 0.002 17.2|92.2 0.005 34.3|86.8 0.007 39.5|71.4 0.014 41.2|54.7 0.021 43.1|43.8 0.017 39.3|36.7 0.016 35.7|26.8 0.011 36.5|21.4 0.009 43.1|14.7 0.004 49.3',
}
const FAMILIES = Object.keys(TW4)

/** The default value of a Tailwind palette key: 'red-500' → 'oklch(63.7% 0.237 25.331)', 'white' → '#fff'; null when unknown. */
export function paletteValue(key) {
  if (key === 'white') return '#fff'
  if (key === 'black') return '#000'
  const m = /^([a-z]+)-(\d+)$/.exec(key ?? '')
  const i = m && TW4[m[1]] ? STEPS.indexOf(+m[2]) : -1
  if (i < 0) return null
  const [l, c, h] = TW4[m[1]].split('|')[i].split(' ')
  return `oklch(${l}% ${c} ${h})`
}
// bg-red-500, hover:text-blue-600/50, border-x-white, !bg-black → the palette key (red-500, white, black)
const CLASS = new RegExp(`^(?:[\\w-]+:)*!?[a-z]+(?:-[a-z]+)*?-((?:${FAMILIES.join('|')})-\\d{2,3}|white|black)(?:/[\\w.%[\\]]+)?!?$`)
/** The palette key of one class, or null. */
export const paletteKey = (cls) => CLASS.exec(String(cls ?? '').trim())?.[1] ?? null
/** A class with the dark: variant in its chain (dark:bg-x, md:dark:hover:text-y). */
export const darkVariant = (cls) => String(cls ?? '').trim().split(':').slice(0, -1).includes('dark')
/** Does the app declare a dark theme? A token record of facts/tokens.json declared in a dark scope (.dark,
 * [data-theme=dark], prefers-color-scheme: dark; export-run dark_value and theme_values, value_dark in older runs). */
export const hasDarkTheme = (records) => (records ?? []).some((r) => r?.dark_value === true || r?.value_dark != null || r?.theme_values?.dark != null)

// ---------- parse to OKLab ----------
const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
/** sRGB channels 0…1 → OKLab [L, a, b]. */
export function srgbToOklab(rgb) {
  const [r, g, b] = rgb.map(lin)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]
}
const hslToRgb = (h, s, l) => { const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l); return [0, 8, 4].map((n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))) }
// a channel: a number, a percentage of `full`, or `none` (0)
const ch = (t, full = 1) => (t === 'none' ? 0 : t.endsWith('%') ? (parseFloat(t) / 100) * full : parseFloat(t))
const hue = (t) => (t === 'none' ? 0 : parseFloat(t) * ({ turn: 360, rad: 180 / Math.PI, grad: 0.9 }[/[a-z]+$/.exec(t)?.[0]] ?? 1))

// (O1928) the CSS named colours (CSS Color 4), so `color: gray` has a value; white and black are read below
const NAMED = new Map('aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 cadetblue 5f9ea0 chartreuse 7fff00 chocolate d2691e coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 darkkhaki bdb76b darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000 darksalmon e9967a darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ghostwhite f8f8ff gold ffd700 goldenrod daa520 gray 808080 green 008000 greenyellow adff2f grey 808080 honeydew f0fff0 hotpink ff69b4 indianred cd5c5c indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 lightsalmon ffa07a lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899 lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 limegreen 32cd32 linen faf0e6 magenta ff00ff maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 mediumpurple 9370db mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc mediumvioletred c71585 midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead navy 000080 oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 orangered ff4500 orchid da70d6 palegoldenrod eee8aa palegreen 98fb98 paleturquoise afeeee palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 peru cd853f pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 rosybrown bc8f8f royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 seashell fff5ee sienna a0522d silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 violet ee82ee wheat f5deb3 whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32'.split(' ').reduce((a, x, i, all) => (i % 2 ? a : [...a, [x, all[i + 1]]]), []))
/** A CSS colour → { lab: [L, a, b], alpha }, or null when this parser does not read it. */
export function parseColour(text) {
  const t0 = String(text ?? '').trim().toLowerCase().replace(/_/g, ' ').replace(/\s*!important$/, ''), t = NAMED.has(t0) ? `#${NAMED.get(t0)}` : t0
  if (t === 'white') return { lab: srgbToOklab([1, 1, 1]), alpha: 1 }
  if (t === 'black') return { lab: [0, 0, 0], alpha: 1 }
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(t)?.[1]
  if (hex) {
    const v = (hex.length <= 4 ? [...hex].map((c) => c + c).join('') : hex).match(/../g).map((x) => parseInt(x, 16) / 255)
    return { lab: srgbToOklab(v.slice(0, 3)), alpha: v[3] ?? 1 }
  }
  // shadcn's older bare channels (`--primary: 222.2 47.4% 11.2%`, read as hsl(var(--primary))) are hsl
  const m = /^(rgba?|hsla?|oklch|oklab)\(\s*([^()]*)\)$/.exec(t) ?? (/^[\d.]+(?:deg)?\s+[\d.]+%\s+[\d.]+%$/.test(t) ? [t, 'hsl', t] : null) ?? computedAlpha(t)
  if (!m) return null
  const [main, slash] = m[2].split('/').map((x) => x.trim())
  const p = main.split(/[\s,]+/).filter(Boolean)
  const c = p.slice(0, 3)
  // (O1907) an alpha the page computes (calc(), var()) is unknown: alpha null, the channels still read
  if (m.alpha === null) { if (c.length !== 3 || p.length !== 3) return null; const lab = labOf(m[1], c); return lab.every(Number.isFinite) ? { lab, alpha: null } : null }
  const alpha = ch(slash ?? p[3] ?? '1')
  if (c.length !== 3 || p.length > 4) return null
  const lab = labOf(m[1], c)
  return lab.every(Number.isFinite) && Number.isFinite(alpha) ? { lab, alpha } : null
}
// three channels of one colour function → OKLab
const labOf = (f, c) => f.startsWith('rgb') ? srgbToOklab(c.map((x) => ch(x, 255) / 255))
  : f.startsWith('hsl') ? srgbToOklab(hslToRgb(hue(c[0]), ch(c[1].endsWith('%') ? c[1] : `${c[1]}%`), ch(c[2].endsWith('%') ? c[2] : `${c[2]}%`)))
    : f === 'oklch' ? ((L, C, H) => [L, C * Math.cos((H * Math.PI) / 180), C * Math.sin((H * Math.PI) / 180)])(ch(c[0]), ch(c[1], 0.4), hue(c[2]))
      : [ch(c[0]), ch(c[1], 0.4), ch(c[2], 0.4)]
// (O1907) `oklch(0 0 0 / calc(0.08 * var(--depth)))`: literal channels, then an alpha the page computes. String steps, no
// regex over the alpha text (it comes from the project). Returns the match shape parseColour reads, with alpha null.
function computedAlpha(t) {
  const f = /^(rgba?|hsla?|oklch|oklab)\(/.exec(t)
  if (!f || !t.endsWith(')')) return null
  const body = t.slice(f[0].length, -1), cut = body.indexOf('/')
  if (cut < 0 || /[()]/.test(body.slice(0, cut))) return null
  const a = body.slice(cut + 1).trim()
  return /^(?:calc|var|min|max|clamp)\(/.test(a) ? Object.assign([t, f[1], body.slice(0, cut)], { alpha: null }) : null
}
/** A colour that may let the page through: alpha under 1, or an alpha the page computes (O1907: a calc() alpha is read as
 * translucent, since code computes an alpha to fade a colour). limit: a calc() that comes to 1 reads as translucent. */
export const seeThrough = (c) => Boolean(c) && (c.alpha == null || c.alpha < 1)
/** ΔE OK between two parsed colours (alpha left out). */
export const deltaE = (x, y) => Math.hypot(x.lab[0] - y.lab[0], x.lab[1] - y.lab[1], x.lab[2] - y.lab[2])

// ---------- declared role tokens, resolved in both themes ----------
const VAR = /^var\(\s*(--[\w-]+)\s*(?:,[^()]*)?\)$/
const WRAP = /^(oklch|hsl)a?\(\s*var\(\s*(--[\w-]+)\s*\)\s*(?:\/\s*([\d.]+%?)\s*)?\)$/i
/**
 * The role tokens of facts/tokens.json (category color, not palette-named) with their value in light and in dark, each
 * var() chain followed (alias_of, or a value that is one var()). themes: the value in each theme the records name
 * (theme_values, as export-run writes it; value_dark in older records); a theme with no declaration takes the light value. A token that its bridge --color-<x> aliases is left out: the alias is the name a
 * Tailwind class reads. A color-mix() of two colours that resolve is mixed (mixOf); a channel list reads as oklch() or
 * hsl() (channelColour). A token whose value still does not parse is left out; with `all` it is kept with lc: null: it is
 * declared, with no swatch, never missing. A plain number (an alpha) is no colour and is left out.
 */
export function roleTokens(records, all = false, keepRead = () => false) {
  const tok = (records ?? []).filter((r) => r?.name && !r.kind)
  const by = new Map(tok.map((r) => [r.name, r]))
  // memoised per name and theme, with a work cap: a token file whose mixes reference one
  // another many times cannot make the resolve exponential
  const memo = new Map()
  let work = 0
  const resolve = (name, theme, seen = new Set()) => {
    const key = `${theme}\u0000${name}`
    if (memo.has(key)) return memo.get(key)
    const r = by.get(name)
    if (!r || seen.has(name) || ++work > 10000) return null
    seen.add(name)
    const out = resolveOne(r, theme, seen)
    memo.set(key, out)
    return out
  }
  const resolveOne = (r, theme, seen) => {
    const v = String((theme !== 'light' && (r.theme_values?.[theme] ?? (theme === 'dark' ? r.value_dark : null))) || r.value || '').trim()
    const ref = VAR.exec(v)?.[1] ?? (!v && r.alias_of ? r.alias_of : null)
    if (ref) return resolve(ref, theme, seen)
    // oklch(var(--x) / a) over a channel list: the function the code wraps it in wins over the list's shape
    const w = WRAP.exec(v), inner = w && /^(?:oklch|hsl)\(([^()/]*)\)$/.exec(resolve(w[2], theme, new Set(seen)) ?? '')?.[1]
    if (inner) return `${w[1]}(${inner.trim()}${w[3] ? ` / ${w[3]}` : ''})`
    // a var() inside a mix resolves in the same theme; a number var() (an alpha, a percentage) too
    return /^color-mix\(/i.test(v) ? mixOf(v, (x) => { const n = VAR.exec(x.trim()); return n ? resolve(n[1], theme, new Set(seen)) ?? /,\s*([^()]*)\)$/.exec(x)?.[1] ?? null : x }) ?? v : channelColour(v) ?? (v || null)
  }
  // (O1941) a value built at run time (`--background: ${s("sidebarHoverBackground")}` in a styled-components template) is
  // set by a component on its element: no role token, and no value to read
  const roles = tok.filter((r) => r.category === 'color' && r.palette_named === false && !String(r.value ?? '').includes('${'))
  // (O1937) a bridge shadows the token it renames (--color-muted: var(--muted)). A token that another one only reads
  // (--heavy-foreground: var(--accent-foreground)) is left out too, unless keepRead says it is a role (plan.mjs: a
  // catalogue role), so a primitive read by its role (--text-color: var(--dark-text-color)) still gives the role's name
  const stem = (n) => String(n).replace(/^--(colou?r-)?/, '').replace(/-colou?r$/, '')
  const bridge = (r) => r.alias_of && r.name !== r.alias_of && stem(r.name) === stem(r.alias_of)
  const shadowed = new Set(roles.filter((r) => r.alias_of && (bridge(r) || !keepRead(r.alias_of))).map((r) => r.alias_of)), names = new Set(roles.map((r) => r.name))
  // every theme the records name: light, then dark and named themes; each token resolves in each
  const themes = ['light', ...new Set(tok.flatMap((r) => [...Object.keys(r.theme_values ?? {}), ...(r.value_dark != null ? ['dark'] : [])]))]
  return roles.filter((r) => !shadowed.has(r.name)).map((r) => {
    const by = Object.fromEntries(themes.map((t) => [t, resolve(r.name, t)])), light = by.light, dark = by.dark ?? light
    return { name: r.name, uses: r.uses ?? 0, files: r.use_files ?? [], declared_in: [...new Set((r.evidence ?? []).map((e) => e?.file).filter(Boolean))], status: r.status ?? null, shadows: shadowed.has(r.alias_of) && names.has(r.alias_of) ? r.alias_of : null, light, dark, themes: by, lc: parseColour(light), dc: parseColour(dark) }
  }).filter((t) => t.lc || (all && !/^-?[\d.]+%?$/.test(t.light ?? ''))) // a number (an alpha) is no colour
}

// a bare channel list that code wraps in a colour function (oklch(var(--x)), hsl(var(--x))), with an optional
// `/ alpha`: L C H with L at most 1 or a percentage is oklch (a design system that stores channels); H S% L% is hsl (shadcn's older themes).
// limit: the tokens fact does not record the wrapping function, so the shape decides; any other list stays as
// declared, with no swatch. Upgrade: record the wrapper in facts/tokens.json and prefer it here.
// (O1938) the hue of an hsl list may carry `deg` (`240deg 5.88% 90%`), and the list may use commas (`240, 5%, 96%`, read as
// hsl(var(--x))). A comma list is read only as H, S%, L%: `255, 128, 0` is an rgb list, and its shape says nothing more.
const LIST = /^([\d.]+(?:deg|%)?)(\s*,\s*|\s+)([\d.]+%?)(?:\s*,\s*|\s+)([\d.]+(?:deg|%)?)(?:\s*\/\s*([\d.]+%?))?$/
export function channelColour(v) {
  const m = LIST.exec(String(v ?? '').trim())
  if (!m) return null
  const [, a, sep, b, c] = m, alpha = m[5] ? ` / ${m[5]}` : '', comma = sep.includes(',')
  if (!comma && !a.endsWith('deg') && !b.endsWith('%') && !c.endsWith('%') && (a.endsWith('%') ? parseFloat(a) <= 100 : parseFloat(a) <= 1)) return `oklch(${a} ${b} ${c}${alpha})`
  if (!a.endsWith('%') && b.endsWith('%') && c.endsWith('%')) return `hsl(${a} ${b} ${c}${alpha})`
  return null
}

// split at the commas outside brackets: "in oklab, var(--a, 1) 60%, b" → ['in oklab', 'var(--a, 1) 60%', 'b']
const args = (s) => { const out = ['']; let d = 0; for (const c of s) { d += c === '(' ? 1 : c === ')' ? -1 : 0; if (c === ',' && !d) out.push(''); else out[out.length - 1] += c } return out.map((x) => x.trim()) }
/**
 * color-mix(in oklab|oklch, A [p%], B [q%]) → 'oklab(L a b / alpha)', or null when a part does not resolve. `get` turns
 * a var() into its value. Premultiplied alpha, as CSS Color 5 mixes; `transparent` is a colour with alpha 0; a
 * percentage may be calc(var(--x) * 100%), the shape shadcn uses to bake an alpha in.
 * limit: oklab and oklch only (no srgb, hsl, lab, lch or hue methods); upgrade: colorjs.io's mix().
 */
export function mixOf(text, get) {
  const m = /^color-mix\(\s*([\s\S]*)\)$/i.exec(String(text).replace(/\s+/g, ' ').trim()), a = m && args(m[1])
  if (!a || a.length !== 3 || !/^in (oklab|oklch)$/i.test(a[0])) return null
  const part = (x) => { const p = /\s+((?:[\d.]+%)|calc\(.*\))$/i.exec(x), body = p ? x.slice(0, p.index).trim() : x
    let pct = null
    if (p) { const calc = /^calc\(\s*(var\([^()]*\)|[\d.]+)\s*\*\s*100%\s*\)$/i.exec(p[1]); pct = calc ? parseFloat(get(calc[1]) ?? calc[1]) * 100 : parseFloat(p[1]) }
    const v = body.toLowerCase() === 'transparent' ? 'rgba(0,0,0,0)' : get(body)
    return { c: v && parseColour(v), pct } }
  const [x, y] = [part(a[1]), part(a[2])]
  if (!x.c || !y.c || x.c.alpha == null || y.c.alpha == null || [x.pct, y.pct].some((p) => p != null && !Number.isFinite(p))) return null
  const px = x.pct ?? (y.pct != null ? 100 - y.pct : 50), py = y.pct ?? 100 - px, sum = px + py
  if (sum <= 0) return null
  const [wx, wy] = [px / sum, py / sum], alpha = (x.c.alpha * wx + y.c.alpha * wy) * Math.min(1, sum / 100)
  const ax = x.c.alpha * wx, ay = y.c.alpha * wy, w = ax + ay || 1
  let lab
  if (/oklch/i.test(a[0])) {
    const lch = (c) => [c.lab[0], Math.hypot(c.lab[1], c.lab[2]), Math.atan2(c.lab[2], c.lab[1])], [l1, c1, h1] = lch(x.c), [l2, c2, h2] = lch(y.c)
    // a grey's or a transparent colour's hue is powerless: the other colour's hue is used
    const g1 = c1 < 1e-4 || !x.c.alpha, g2 = c2 < 1e-4 || !y.c.alpha, d = Math.atan2(Math.sin(h2 - h1), Math.cos(h2 - h1))
    const h = g1 ? h2 : g2 ? h1 : h1 + d * (ay / w), L = (l1 * ax + l2 * ay) / w, C = (c1 * ax + c2 * ay) / w
    lab = [L, C * Math.cos(h), C * Math.sin(h)]
  } else lab = [0, 1, 2].map((i) => (x.c.lab[i] * ax + y.c.lab[i] * ay) / w)
  const f = (n) => +n.toFixed(4)
  return `oklab(${f(lab[0])} ${f(lab[1])} ${f(lab[2])} / ${f(alpha)})`
}

/**
 * The nearest role token to a parsed colour, or null when there is no token: { token, dE, exact, none, light, dark,
 * darkChanges }. exact: ΔE < EXACT; none: ΔE ≥ NO_TOKEN; darkChanges: the token's dark value is another colour, so a
 * class that paints one colour in both themes changes in dark. Ties go to the token with more uses, then by name.
 */
export function nearest(colour, tokens) {
  if (!colour || !tokens?.length) return null
  let best = null
  for (const t of tokens) {
    if (!t.lc) continue // a declared token with no value this parser reads
    const d = deltaE(colour, t.lc)
    if (!best || d < best.d - 1e-9 || (Math.abs(d - best.d) <= 1e-9 && (t.uses > best.t.uses || (t.uses === best.t.uses && t.name < best.t.name)))) best = { t, d }
  }
  if (!best) return null
  const { t, d } = best
  return { token: t.name, dE: d, exact: d < EXACT, none: d >= NO_TOKEN, light: t.light, dark: t.dark, darkChanges: !!t.dc && deltaE(t.lc, t.dc) >= EXACT }
}
