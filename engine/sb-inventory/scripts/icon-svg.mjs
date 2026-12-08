// icon-svg.mjs — the drawing of one icon in use, for the report's icon grid (owner, 2026-11-29: "ideally we need all
// type of supported icons show in report"). It reads the icon's source text from the project (a package file in
// node_modules, or the local component's file) and keeps only shape elements and drawing attributes. No project code
// runs. An icon this cannot read gets null, and the report shows its name as before.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readSafe } from './safe-write.mjs'

const SHAPES = new Set(['path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon', 'g'])
const ATTRS = new Set(['d', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height', 'points',
  'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'fill-rule', 'clip-rule', 'opacity', 'transform'])
// a value is path data, a number list, a keyword or currentColor: nothing that can open a tag, a URL or a script
const SAFE = /^[\w\s.,#%()-]{1,8000}$/
const kebab = (k) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
const okValue = (k, v) => SAFE.test(v) && !/url\s*\(|javascript|expression/i.test(v) && (k === 'transform' || !/[()]/.test(v))

// `{ d: "M3 10", "stroke-width": "2" }` or JSX `d="M3 10" strokeWidth="2"` → safe attribute pairs
function attrs(text) {
  const out = []
  for (const m of text.matchAll(/["']?([A-Za-z][\w-]*)["']?\s*[:=]\s*(?:"([^"]*)"|'([^']*)'|\{?\s*([\d.]+)\s*\}?)/g)) {
    const k = kebab(m[1]), v = m[2] ?? m[3] ?? m[4]
    if (ATTRS.has(k) && v != null && okValue(k, v)) out.push(`${k}="${v}"`)
  }
  return out
}
// every shape element in a source text: [tag, {..}] arrays, createElement("tag", {..}) calls, or JSX <tag .../>
function shapes(text) {
  const els = []
  const re = /\[\s*["'](\w+)["']\s*,\s*\{([^}]*)\}|createElement\(\s*["'](\w+)["']\s*,\s*\{([^}]*)\}|<(\w+)\b([^>]*?)\/?>/g
  for (const m of text.matchAll(re)) {
    const tag = m[1] ?? m[3] ?? m[5], body = m[2] ?? m[4] ?? m[6] ?? ''
    if (!SHAPES.has(tag) || tag === 'g') continue
    const a = attrs(body)
    if (a.length) els.push(`<${tag} ${a.join(' ')}/>`)
  }
  return els
}
const svg = (view, wrap, els) => (els.length ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${view}" ${wrap}>${els.join('')}</svg>` : null)
const STROKE = 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'
const read = (root, rel) => { const f = join(root, 'node_modules', rel); return existsSync(f) ? readSafe(f, { max: 4 << 20 }) : null }
const firstOf = (root, rels) => { for (const r of rels) { const t = read(root, r); if (t) return t } return null }
const OK_NAME = /^[A-Za-z_$][\w$]*$/, OK_GLYPH = /^[a-z0-9-]+$/
const pascalToKebab = (n) => n.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z])([A-Z][a-z])/g, '$1-$2').toLowerCase()

// one reader per supported icon package: the file that holds one icon, its viewBox and its default paint
const PACKAGES = {
  'lucide-react': (root, r) => {
    const g = r.glyph ?? pascalToKebab(r.name.replace(/Icon$/, ''))
    const t = firstOf(root, [`lucide-react/dist/esm/icons/${g}.mjs`, `lucide-react/dist/esm/icons/${g}.js`])
    return t && svg('0 0 24 24', STROKE, shapes(t.slice(t.indexOf('__iconNode'))))
  },
  '@tabler/icons-react': (root, r) => {
    const n = r.name.startsWith('Icon') ? r.name : `Icon${r.name}`
    const t = firstOf(root, [`@tabler/icons-react/dist/esm/icons/${n}.mjs`, `@tabler/icons-react/dist/esm/icons/${n}.js`])
    if (!t) return null
    return /createReactComponent\(\s*["']filled["']/.test(t) ? svg('0 0 24 24', 'fill="currentColor"', shapes(t)) : svg('0 0 24 24', STROKE, shapes(t))
  },
  '@hugeicons/core-free-icons': (root, r) => {
    const file = (n) => firstOf(root, [`@hugeicons/core-free-icons/dist/esm/${n}.js`, `@hugeicons/core-free-icons/dist/esm/${n}.mjs`])
    // (O2047) an alias (`Drag01Icon as DragIcon` in the package index) has no file of its own: draw the icon it names
    // the index is one file of every export (6.3 MB in 1.x), so it gets a larger cap than one icon's file
    const idx = join(root, 'node_modules/@hugeicons/core-free-icons/dist/esm/index.js')
    const alias = file(r.name) || !existsSync(idx) ? null : readSafe(idx, { max: 16 << 20 })?.match(new RegExp(`\\b([A-Za-z_$][\\w$]*) as ${r.name}\\b`))?.[1]
    const t = file(r.name) ?? (alias && OK_NAME.test(alias) ? file(alias) : null)
    return t && svg('0 0 24 24', 'fill="none"', shapes(t))
  },
  '@phosphor-icons/react': (root, r) => {
    const n = r.name.replace(/Icon$/, '')
    const t = firstOf(root, [`@phosphor-icons/react/dist/defs/${n}.es.js`, `@phosphor-icons/react/dist/defs/${n}.mjs`])
    if (!t) return null
    const i = t.indexOf('"regular"'), part = i < 0 ? t : t.slice(i, t.indexOf('"thin"', i) > 0 ? t.indexOf('"thin"', i) : undefined)
    return svg('0 0 256 256', 'fill="currentColor"', shapes(part))
  },
  '@radix-ui/react-icons': (root, r) => {
    const t = read(root, '@radix-ui/react-icons/dist/react-icons.esm.js')
    const at = t?.indexOf(`var ${r.name} = `) ?? -1
    if (at < 0) return null
    const end = t.indexOf('forwardRef(', at + r.name.length + 30)
    return svg('0 0 15 15', 'fill="currentColor"', shapes(t.slice(at, end < 0 ? undefined : end)))
  },
}

/** The svg text of one icons-fact record, or null. root is the project root. */
export function iconSvg(root, r) {
  try {
    // (F19) the name is the specifier text of the repo's import: a name that is no identifier (`../../x`) would leave
    // node_modules, so the readers build a path only from an identifier and a kebab glyph
    if (r?.source === 'package') return OK_NAME.test(r.name) && (r.glyph == null || OK_GLYPH.test(r.glyph)) ? PACKAGES[r.package]?.(root, r) ?? null : null
    if (r?.source === 'local') {
      const def = (r.evidence ?? []).find((e) => e.text === 'definition') ?? (r.evidence ?? [])[0]
      if (!def?.file || def.file.includes('..')) return null
      const t = readSafe(join(root, def.file), { max: 2 << 20, inside: root })
      if (!t) return null
      if (def.file.endsWith('.svg')) {
        const view = t.match(/viewBox=["']([\d.\s-]+)["']/)?.[1] ?? '0 0 24 24'
        return svg(view, 'fill="currentColor"', shapes(t))
      }
      const s = t.indexOf('<svg', Math.max(0, t.split('\n').slice(0, Math.max(0, (def.line ?? 1) - 1)).join('\n').length))
      if (s < 0) return null
      const body = t.slice(s, t.indexOf('</svg>', s) + 6)
      const head = body.slice(0, body.indexOf('>') + 1)
      const view = head.match(/viewBox=["']([\d.\s-]+)["']/)?.[1] ?? '0 0 24 24'
      const paint = /fill=["']none["']|fill="none"/.test(head) ? STROKE : 'fill="currentColor"'
      return svg(view, paint, shapes(body.slice(head.length)))
    }
  } catch { /* unreadable: the report shows the name */ }
  return null
}
