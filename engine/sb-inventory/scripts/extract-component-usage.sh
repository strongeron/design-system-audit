#!/usr/bin/env bash
# extract-component-usage.sh — REAL prop-value usage at JSX (and .astro template) call sites.
#
# Component-level real-vs-slop (inventory) and type-shape usage (prop-shapes) don't answer
# "which props/variants does the app ACTUALLY use." A shadcn Button may declare 6 variants but
# prod only renders 2. This scans every `<Component …>` call site across src/ and tallies, per
# component, which props are passed with which literal values, how often, and which DECLARED
# props/union-values are never used (prop-level slop). Also a per-page rollup.
#
# Output: .storybook/component-usage.json (atomic). Pairs with the UsageProfile MDX docs.
#
# Usage:
#   extract-component-usage.sh                      # scan the profile's scanRoots (file_scope.py)
#   extract-component-usage.sh app components lib   # one or more roots; every one is scanned
#   extract-component-usage.sh --out file --allow-empty
#
# Limits (note in output.meta): with the project's `typescript` (or its TS 6 API package, or oxc-parser: parse.mjs
# loaders) the .tsx/.jsx sites come from a syntax tree and a value is known, pattern or unknown; with the project's
# @astrojs/compiler the .astro templates do too (meta.astroCompiler). With none, grep/regex runs and meta.parser
# is null. {...spread} and dynamic prop values are counted, not resolved; value-level "unused" needs a declared string-union (inline or a
# `type X = '…'|'…'` alias in src) — props typed by imported enums aren't value-resolved.

set -uo pipefail
# SBW_REPORTS: the folder for the stage reports (default .storybook). The audit points it at its run folder, so it writes
# nothing into the client's .storybook/.
OUT_PATH="${SBW_REPORTS:-.storybook}/component-usage.json"
ALLOW_EMPTY=0
SCAN_PATHS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT_PATH="$2"; shift 2 ;;
    --allow-empty) ALLOW_EMPTY=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) SCAN_PATHS+=("$1"); shift ;;
  esac
done
# Several roots, not one. This read `SRC="$1"` and OVERWROTE it per argument, so a caller passing
# `app components lib store workers mcp` scanned `mcp` alone and wrote 0 components and 0 pages over
# a ledger holding 116 and 8 — exit 0, nothing said, and every Docs page's Usage section reads that
# file. Same SCAN_PATHS shape as inventory-project.sh and validate-design-system.sh, so the three
# generators in this bundle take their roots the same way.
# What a file is (app, mounted, story, test…) and the default roots come from the one rule every layer reads.
FILE_SCOPE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/file_scope.py"
[[ -f "$FILE_SCOPE" ]] || { echo "ERROR: file_scope.py is missing beside this script, so no file can be scoped." >&2; exit 2; }
# (O1981) a scan root from the profile is the scanned repo's data: keep it only when it is a folder inside the project that
# cannot read as a flag (no leading -, no .. segment, no whitespace or control character). Roots arrive NUL-separated.
_root_ok() {
  local r="$1" real top
  [[ -n "$r" && "$r" != -* && "$r" != /* && "/$r/" != */../* && "$r" != *[[:space:][:cntrl:]]* && -d "$r" ]] || { echo "WARN: scan root ignored (not a folder inside the project): $(printf %q "$r")" >&2; return 1; }
  real="$(cd -- "$r" && pwd -P)" && top="$(pwd -P)" && [[ "$real" == "$top" || "$real" == "$top"/* ]] || { echo "WARN: scan root ignored (outside the project): $(printf %q "$r")" >&2; return 1; }
}
if [[ ${#SCAN_PATHS[@]} -eq 0 ]]; then
  # the profile's scanRoots: the inventory's when it wrote one, else detected the same way
  while IFS= read -r -d '' _r; do _root_ok "$_r" && SCAN_PATHS+=("$_r"); done < <(python3 -I -c \
    'import sys; sys.path.insert(0, sys.argv[1]); import file_scope; sys.stdout.write("".join(r + "\0" for r in file_scope.stored_profile(".")[0]["scanRoots"]))' \
    "$(dirname "$FILE_SCOPE")")
fi
if [[ ${#SCAN_PATHS[@]} -eq 0 ]]; then
  echo "ERROR: no scan path found (profile.scanRoots is empty). Run from the project root, or name the roots." >&2
  exit 2
fi
for _p in "${SCAN_PATHS[@]}"; do
  [[ -d "$_p" ]] || { echo "ERROR: scan path not found: $_p" >&2; exit 2; }
done

DIM=$'\033[2m'; RESET=$'\033[0m'; [[ -t 1 ]] || { DIM=""; RESET=""; }
echo "${DIM}Scanning ${SCAN_PATHS[*]} for component call-site usage…${RESET}"

SB_FILE_SCOPE="$FILE_SCOPE" SB_PARSE_MJS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/parse.mjs" SB_ALLOW_EMPTY="$ALLOW_EMPTY" python3 -I - "$OUT_PATH" "${SCAN_PATHS[@]}" <<'PYEOF'
import os, re, sys, json, datetime, subprocess
out_path, roots = sys.argv[1], sys.argv[2:]
sys.path.insert(0, os.path.dirname(os.environ["SB_FILE_SCOPE"]))
import file_scope
# Call sites count in app and mounted files only: a story, a
# test, a factory, the init scaffold or a .storybook/ file is a catalog, not the app. One rule, in file_scope.py.
PROFILE, PROFILE_LIMITS = file_scope.stored_profile(".")
def judged(p):
    return file_scope.scope_of(os.path.relpath(p), PROFILE) in ("app", "mounted")

# Directories that are never app source. `/node_modules/` was the ONLY thing filtered here, which is
# why the bundle-wide `grep -rLn node_modules` check passes over this script while a `.` scan still
# counts a vendored upstream snapshot as app code — measured on oklch-color-lab: 41 paths out of
# data/blocks-snapshot/ and 27 of 49 "pages". Same list as inventory-project.sh and
# validate-design-system.sh, whose reasoning this reuses.
EXCLUDE_DIRS = ("node_modules", "dist", "build", "storybook-static", ".next", ".git", ".turbo")
# `coverage/` is a test report only at the top: astro6 src/pages/admin/coverage/index.astro is a page, and leaving it
# out lost its 6 <Provenance> renders
EXCLUDE_RE = re.compile(r"(^|/)(" + "|".join(re.escape(d) for d in EXCLUDE_DIRS) + r")/|^(\./)?coverage/")

# a .svelte or .vue file is one part, named by its file, as an .astro file is; its template is read as text
SFC = (".svelte", ".vue")
def sfc_name(f):
    """The part a .svelte or .vue file is: its file name in PascalCase (sign-in-form.svelte is SignInForm), the name an
    import gives it by convention; None for a route file (+page.svelte) or a name that starts with no letter."""
    stem = os.path.splitext(os.path.basename(f))[0]
    if not stem[:1].isalpha(): return None
    return "".join(w[:1].upper() + w[1:] for w in re.split(r"[-_.]+", stem) if w)

def source_files():
    """Every .tsx/.jsx/.astro/.svelte/.vue under any scan root, excluded directories pruned, each path once."""
    found = set()
    # os.walk follows no folder link and a linked file is skipped: glob's ** followed both out of the project
    for root in roots:
        for d, _dirs, names in os.walk(root):
            _dirs[:] = [x for x in _dirs if not x.startswith('.')]  # as glob's ** did
            for n in names:
                f = os.path.join(d, n)
                if n.endswith((".tsx", ".jsx", ".astro") + SFC) and not EXCLUDE_RE.search(f) and not os.path.islink(f):
                    found.add(f)
    return sorted(found)

def walk_texts(exts, keep=lambda f: True):
    """{path: text} for each file under the scan roots with one of exts, as glob's ** listed them (no dot names), but
    with no folder link followed and no linked file, device or file outside the project read."""
    out = {}
    for root in roots:
        for d, _dirs, names in os.walk(root):
            _dirs[:] = [x for x in _dirs if not x.startswith('.')]
            for n in names:
                f = os.path.join(d, n)
                if n.endswith(exts) and not n.startswith('.') and not EXCLUDE_RE.search(f) and keep(f) and file_scope.readable(f, "."):
                    out[os.path.normpath(f)] = file_scope.read_safe(f, ".")
    return out

def is_part_name(n): return bool(re.fullmatch(r"[A-Z][A-Za-z0-9]*", n)) and not re.fullmatch(r"[A-Z][A-Z0-9]+", n)
# ── 1. component list ──
# Union inventory real[] with PascalCase component files. The inventory list is capped, so usage
# coverage needs the filesystem scan too.
names = {}  # Name -> declaring file
from_base = set()  # names taken from a file name, not from a declaration
inv = os.path.join(os.path.dirname(out_path), "project-inventory.json")
if os.path.isfile(inv):
    try:
        d = json.load(open(inv))
        for c in d.get("components", {}).get("real", []):
            f = c.get("file", "")
            if f.endswith((".tsx", ".jsx", ".astro")):
                # Same isupper() test the filesystem loop below applies, and for the same reason.
                # Without it a lowercase file registered its BASENAME as a component name — and
                # shadcn/ui files are lowercase, so `button.tsx` registered `button` and every raw
                # `<button>` in app code was tallied as that component's usage. Measured on
                # oklch-color-lab: button 13, table 5, label 4, select 2, input 1, textarea 1 — 26
                # call sites of raw markup reported as healthy adoption of the component that should
                # have replaced it. The real names come from the export scan below.
                base = os.path.splitext(os.path.basename(f))[0]
                # the inventory is a file the repo can commit: a path that is absolute, leaves the project or is a link
                # is no declaring file
                if base[:1].isupper() and not os.path.isabs(f) and file_scope.readable(f, "."):
                    names.setdefault(base, f); from_base.add(base)
    except Exception:
        pass
for f in source_files():
    if not judged(f):
        continue
    # Astro: an .astro file outside pages/ is a component named by its file. Its template uses the
    # same `<Name prop="x" prop={expr}>` call syntax as JSX.
    if f.endswith(".astro") and "/pages/" in f and not re.search(r"/pages/(?:[^/]+/)*_", f):   # a part in pages/**/_components/ is a part
        continue
    if f.endswith(SFC):
        # a SvelteKit route or a Nuxt page is mounted by the framework: a page, not a part
        if file_scope.scope_of(os.path.relpath(f), PROFILE) == "mounted": continue
        n = sfc_name(f)
        if n and is_part_name(n): names.setdefault(n, f); from_base.add(n)
        continue
    base = os.path.splitext(os.path.basename(f))[0]
    if base[:1].isupper():
        names.setdefault(base, f); from_base.add(base)

# ── all source text (path -> text) ──
# App and mounted files here too, not just in registration: a story or a test is a CATALOG call site, not
# real app usage. Counting a <Btn tone="danger"/> rendered only in Btn.stories.tsx (or Btn.story.tsx) would
# mark `danger` as shipped. Story and test call sites are read apart (STORY below): such a prop is declaredStoryOnly,
# neither shipped nor unused.
files = {}
for f in source_files():
    if not judged(f):
        continue
    try: files[f] = open(f, encoding="utf-8", errors="ignore").read()
    except Exception: pass

# ── register components by their PascalCase EXPORT name, not just a PascalCase filename ──
# shadcn/ui primitives live in lowercase files (button.tsx → `export function Button`). Keying only on
# filename case skips them — yet Button/Badge/Input are exactly where "which variants do we actually
# ship" matters most. Scan exports so those primitives get usage counts too.
# `(?![\w$])`: the whole name, so `export const ANATOMY_PRESET_OPTIONS` is not a part named ANATOMY (I54)
# `export default async function DashboardLayout` (a Next server component, taxonomy) is a part too
EXPORT_RE = re.compile(r"export\s+(?:default\s+)?(?:async\s+)?(?:function|const|class)\s+([A-Z][A-Za-z0-9]*)(?![\w$])")
# A name in capitals only (ARENA, FALLBACK, REGEX) is a constant, not a part (is_part_name, above). limit: a part named
# in capitals is missed.
# Both export forms, because a whole design system can live in the one this used to miss. shadcn/ui
# declares `function Button(…)` and exports it at the tail as `export { Button, buttonVariants }`,
# which the inline pattern above cannot match: measured across oklch-color-lab's `components/ui`,
# 64 of 67 modules use the trailing form ONLY, so Button, Card, Badge, Dialog and Table were absent
# from the ledger and every Docs Usage section for a primitive rendered empty.
# `export type { … }` is skipped whole, and a `type X` entry inside a value export is skipped too —
# a type name is not a component, and `<ButtonProps` renders nowhere.
# `(?!\s*from)`: a barrel's `export { ModalBody } from "./ModalBody"` re-exports, it declares nothing (I40)
EXPORT_BRACE_RE = re.compile(r"^export\s*\{([^}]*)\}(?!\s*from)", re.M)
local_of = {}  # exported name -> its local name, for `export { Base as Button }`
# `const X: React.FC = () => …` with `export default X;` at the tail (mastodon modal_cancel.tsx): the default export of a
# name the file declares is a part too; a generic arrow (`const StatsDragInput = <T extends P>({ … }) =>`, excalidraw) too
EXPORT_DEFAULT_NAME_RE = re.compile(r"^export\s+default\s+([A-Z][A-Za-z0-9]*)\s*;?\s*$", re.M)
# A const set to an object, array, string or number literal is data, not a part: mastodon utils/react_router.tsx
# `export const WithRouterPropTypes = { match: PropTypes.object… }`. limit: only a literal right after `=`; a const set
# to a call that returns data (`= makeTheme()`) is still read as a part. The tree's `jsx` test is the upgrade.
DATA_CONST_RE = re.compile(r"\s*(?::[^=]*)?=\s*[{\[\"'`\d]")
for f, txt in files.items():
    if f.endswith(SFC): continue   # a .svelte or .vue file is one part: an `export const` in its <script> is no part
    for m in EXPORT_RE.finditer(txt):
        if re.search(r"\bconst\s", m.group(0)) and DATA_CONST_RE.match(txt, m.end()): continue
        if is_part_name(m.group(1)): names.setdefault(m.group(1), f)
    for m in EXPORT_DEFAULT_NAME_RE.finditer(txt):
        n = m.group(1)
        # a function or an arrow, or a class that extends a React component; `class Options extends Record(…)` is none
        if is_part_name(n) and re.search(r"^(?:(?:const|let|var)\s+" + n + r"\b\s*(?::[^=]*)?=\s*(?:(?:React\.)?(?:memo|forwardRef)\s*\(\s*)?(?:async\s+)?(?:<[^;{}()]*?>\s*)?(?:\(|function\b|[\w$]+\s*=>)|function\s+" + n + r"\b|class\s+" + n + r"\s+extends\s+(?:React\.)?(?:Pure)?Component\b)", txt, re.M): names.setdefault(n, f)
    for m in EXPORT_BRACE_RE.finditer(txt):
        for entry in m.group(1).split(","):
            entry = entry.strip()
            if not entry or entry.startswith("type "):
                continue
            name = entry.split(" as ")[-1].strip()      # the EXPORTED name, not the local one
            if is_part_name(name) and name not in names:
                names[name] = f
                local_of[name] = entry.split(" as ")[0].strip()   # where its definition is found

# ── declared string-union values for a component's props (inline union or `type X=` alias) ──
# a `types.ts` at the top of any scan root, read once: a link, a device or a file outside the project is not
ROOT_TYPES = "".join("\n" + file_scope.read_safe(os.path.join(r, "types.ts"), ".") for r in roots)
def declared_unions(decl_file, extra=()):
    """Return {propName: set(values)} for props typed by an inline string union or a resolvable alias. `extra`: more
    props type bodies to read (a .svelte or .vue part's inline `defineProps<{…}>()` or `$props()` type)."""
    if not decl_file or not file_scope.readable(decl_file, "."): return {}
    txt = file_scope.read_safe(decl_file, ".")
    # Either quote, and a union written one member per line (`variant?:\n  | "brand"\n  | "ghost"`).
    # A Rails + Inertia app's Button is both, and the old single-quote, one-line reading found no union at all, so
    # `declaredButUnused` stayed [] while variant=brand-outline and rounded=xl are never passed.
    LIT = r"(?:\"[^\"\n]*\"|'[^'\n]*')"
    UNION = r"\|?\s*" + LIT + r"(?:\s*\|\s*" + LIT + r")*"
    def lits_of(t):
        return {a or b for a, b in re.findall(r"\"([^\"\n]*)\"|'([^'\n]*)'", t)}
    def one_line(t):
        return re.sub(r"\n\s*\|", " |", t)
    # resolve `type Alias = 'a' | 'b'` (this file + types.ts)
    aliases = {}
    alias_src = txt + ROOT_TYPES
    for m in re.finditer(r"type\s+(\w+)\s*=\s*(" + UNION + r")\s*(?:;|\n|$)", one_line(alias_src)):
        aliases[m.group(1)] = lits_of(m.group(2))
    out = {}
    # Scope to the *Props interface/type body ONLY (else we match `const styles: Record<…> = { primary:… }`
    # object keys as if they were props). Grab the brace block after `interface XProps` / `type XProps =`.
    blocks = []
    # `interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {` too: an extends clause or
    # generics sit between the name and the brace, and that app's Button is written that way
    for bm in re.finditer(r"(?:interface\s+\w*Props\b[^{;]*|type\s+\w*Props\s*=[^{;]*?)\{", txt):
        i = txt.find("{", bm.start()); depth = 0
        for j in range(i, len(txt)):
            if txt[j] == "{": depth += 1
            elif txt[j] == "}":
                depth -= 1
                if depth == 0: blocks.append(txt[i+1:j]); break
    body = one_line("\n".join(blocks + list(extra)))
    # props inside the Props body: `name?: 'a'|'b'` OR `name?: Alias`
    for pm in re.finditer(r"(\w+)\s*\??\s*:\s*([^;,\n}]+)", body):
        prop, typ = pm.group(1), pm.group(2).strip()
        # a handler's parameter is no value of the prop: `onSort: (field: SortField) => void` passes no member
        if "=>" in typ: continue
        # a type made only of string literals is a union of values; `string | "auto"` is free text
        # union across Props blocks: a discriminated union (`selection: "multiple"` in one, `"single"` in
        # the other) is both values, not the last one read
        if re.fullmatch(UNION, typ): out[prop] = out.get(prop, set()) | lits_of(typ)
        else:
            for a, vals in aliases.items():
                if re.search(rf"\b{re.escape(a)}\b", typ): out[prop] = out.get(prop, set()) | set(vals)
    return out

# ── 2. scan call sites per component ──
# Parse the OPENING TAG only, string/brace-aware. The previous regex matched any `\w+` and stopped at the
# first `>` — so `onClick={() => x}` truncated the tag (the `>` in `=>`) AND expression interiors like
# `cn("h-7", x && "bg-brand-700")` or `style={{ width: 700 }}` leaked their inner tokens (`700`, `x`,
# `cn`, identifiers) in as fake props. A real prop name is a JSX identifier; values are quoted literals or
# a balanced `{…}` expression. Walking the tag with quote+brace tracking parses exactly the attribute list
# and nothing inside it — no numeric/identifier noise, no early truncation.
# a Vue attribute may start with `:` (bound), `@` (an event) or `#` (a slot); no JSX or Astro name does
NAME_RE = re.compile(r"[:@#]?[A-Za-z_][A-Za-z0-9_:.\-]*")

def parse_open_tag(s):
    """s = text right after `<Name`. Parse attributes until the depth-0 tag close (`>`/`/>`).
       Returns ([(name, literal_value_or_None, is_expr)], the index of the close, the {...spread} count);
       expression interiors are skipped, not scanned."""
    i, n = 0, len(s)
    out = []; spreads = 0
    while i < n:
        c = s[i]
        if c == ">" or (c == "/" and i + 1 < n and s[i + 1] == ">"):
            break
        if c.isspace():
            i += 1; continue
        # a comment inside the tag is not an attribute (I43): `// An empty URL only means remove…`
        # gave Button the props An, empty, URL, only, means, remove on that app
        if s.startswith("//", i):
            j = s.find("\n", i); i = n if j < 0 else j + 1; continue
        if s.startswith("/*", i):
            j = s.find("*/", i + 2); i = n if j < 0 else j + 2; continue
        m = NAME_RE.match(s, i)
        if not m:                      # stray char (e.g. `{...spread}`) — skip its braces if any
            if c == "{":
                j = _skip_braces(s, i)
                # `{title}` is the shorthand of title={title} in Svelte and Astro (JSX has no such attribute)
                short = re.fullmatch(r"\s*([A-Za-z_$][\w$]*)\s*", s[i + 1:j - 1])
                if short: out.append((short.group(1), None, short.group(1)))
                else: spreads += 1
                i = j
            else:
                i += 1
            continue
        name = m.group(0); i = m.end()
        while i < n and s[i].isspace(): i += 1
        if i < n and s[i] == "=":
            i += 1
            while i < n and s[i].isspace(): i += 1
            if i < n and s[i] in ("\"", "'"):
                q = s[i]; i += 1; start = i
                while i < n and s[i] != q: i += 1
                out.append((name, s[start:i], False)); i += 1
            elif i < n and s[i] == "{":
                j = _skip_braces(s, i); out.append((name, None, s[i + 1:j - 1].strip() or True)); i = j
            else:
                out.append((name, None, False))   # `=` then something odd
        else:
            out.append((name, None, False))       # bare boolean prop
    return out, i, spreads

# A commented-out render is no use: `<!-- <PricingSection client:load /> -->` in an .astro template, `{/* <X /> */}` in
# JSX. The regex path blanks them, keeping the newlines so a line stays a line.
_COMMENT_RES = (re.compile(r"\{/\*.*?\*/\}", re.S), re.compile(r"<!--.*?-->", re.S))
# In a .tsx/.jsx, a comment that opens a line is no render either: mastodon ui/index.jsx `// Dummy import, to make
# sure that <Status /> ends up in the application bundle.` limit: only a comment at a line's start, since a `/*` in a
# string (`accept="image/*"`) cannot be told apart without a tokenizer.
_LINE_COMMENT_RE = re.compile(r"^[ \t]*/\*.*?\*/|^[ \t]*//[^\n]*", re.S | re.M)
# An .astro frontmatter is TypeScript: `/** Embeds <RigCardWidget locale="de" /> */` and a `// <X />` line are comments.
# limit: a `//` after code on the same line is kept, since `"https://…"` cannot be told apart without a tokenizer.
_FRONT_RE = re.compile(r"\A---\n.*?\n---", re.S)
_TS_COMMENT_RE = re.compile(r"/\*.*?\*/|^[ \t]*//[^\n]*", re.S | re.M)
def uncommented(path, txt):
    blank = lambda m: re.sub(r"[^\n]", " ", m.group(0))
    for rx in _COMMENT_RES[: 2 if path.endswith((".astro",) + SFC) else 1]:
        txt = rx.sub(blank, txt)
    if path.endswith(".astro"):
        txt = _FRONT_RE.sub(lambda m: _TS_COMMENT_RE.sub(blank, m.group(0)), txt, count=1)
    else:
        txt = _LINE_COMMENT_RE.sub(blank, txt)
    return txt

def _skip_braces(s, i):
    """i points at `{`. Return index just past the matching `}`, respecting strings/templates inside."""
    n = len(s); depth = 0
    while i < n:
        ch = s[i]
        if ch in ("\"", "'", "`"):
            q = ch; i += 1
            while i < n and s[i] != q:
                if s[i] == "\\": i += 1
                i += 1
            i += 1; continue
        if ch == "{": depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0: return i + 1
        i += 1
    return n

# A syntax tree for .tsx/.jsx when the project has `typescript` (parse.mjs): a commented tag is no call site,
# an external `<Button>` is not ours, `Button as B` is Button. An `.astro` file the project's Astro compiler read gives
# the same sites (parse.mjs astroFile); an `.astro` with no compiler and a file that does not parse stay on the regex
# path below. `parser` in the output says which ran, so "not judged" stays visible.
ast = {"parser": None, "files": {}}
try:
    run = subprocess.run(["node", os.environ["SB_PARSE_MJS"], "usage", os.getcwd()],
                         input=json.dumps([f for f in files if not f.endswith(SFC)]), capture_output=True, text=True, timeout=300)
    if run.returncode == 0:
        ast = json.loads(run.stdout)
except Exception:
    pass
ast_sites = {}  # Name -> [(path, site)]
# A part the file declares and does not export is a component too, when its body writes JSX (parse.mjs `jsx`): a
# file-local `function OutputSection()` rendered in its own file. A name another file already declares keeps that
# file, and the local one is counted in limits: names are global here.
# A second file that declares the same name keeps its own part: a tag in that file with no import is that file's part
# (adonis ReadToolView.tsx's own CopyButton, react-vite members-table-skeleton-base.tsx's own NameCell). Such a part is
# written under `localParts`, keyed `file#Name`, so `components` stays keyed by name for every reader.
local_parts = set(); local_clash = 0
SHADOW = set()   # (file, name)
for _f, _parts in sorted((ast.get("parts") or {}).items()):
    for _name, _p in _parts.items():
        if not _p.get("jsx") or not is_part_name(_name): continue
        if _name not in names: names[_name] = _f; local_parts.add(_name)
        elif os.path.normpath(names[_name]) != os.path.normpath(_f) and _name not in local_of: local_clash += 1; SHADOW.add((os.path.relpath(_f), _name))
def _named(path, spec, name):
    """The second file of `name` that the import `spec` in `path` names: `./FilterList` in TableRT/FilterPopup.tsx is
    TableRT/FilterList.tsx, not TableNG's first FilterList. A relative specifier resolves on disk, an @/ ~/ #/ alias by its
    tail; None when it names no second file of that name."""
    if not spec: return None
    strip = lambda p: re.sub(r"(/index)?\.(tsx|jsx|ts|js)$", "", p)
    for f, n in SHADOW:
        if n != name: continue
        if spec.startswith("."): hit = strip(os.path.normpath(os.path.join(os.path.dirname(os.path.relpath(path)), spec))) == strip(f)
        else: hit = bool(re.match(r"[@~#]/", spec)) and strip(f).endswith("/" + strip(spec[2:].rstrip("/")))
        if hit: return f
    return None
def _key(path, name, imported, spec=None):
    """The usage key of a use: `file#Name` for a part this file declares again and does not import, or for the second
    file of that name that its import names; else the name."""
    if not imported:
        if (os.path.relpath(path), name) in SHADOW: return "%s#%s" % (os.path.relpath(path), name)
        # a lazy binding names its file: `const Preview = dynamic(() => import("./Preview")…)` is
        # the Preview of that file, not the first file that declares the name
        lazy = re.search(r"\b(?:const|let|var)\s+" + re.escape(name) + r"\b[^;]{0,200}?\bimport\(\s*['\"]([^'\"]+)['\"]", files.get(path, ""))
        f = _named(path, lazy.group(1), name) if lazy else None
        return "%s#%s" % (f, name) if f else name
    f = _named(path, spec, name)
    return "%s#%s" % (f, name) if f else name
# A name taken from a file name is a guess the tree can check: BorderRadius.tsx that declares only
# BorderRadiusContainer has no part BorderRadius. With no default export (an anonymous default takes the file's
# name) and no `as BorderRadius` export, the guess is dropped.
_parts_n = {os.path.normpath(f): p for f, p in (ast.get("parts") or {}).items()}
for _name in sorted(from_base):
    _f = names.get(_name); _k = os.path.normpath(_f or "")
    if _k in _parts_n and _name not in _parts_n[_k] and _f in files and not re.search(r"^export\s+default\b|\bas\s+" + re.escape(_name) + r"\b", files[_f], re.M):
        del names[_name]
# A file named for no part it declares, whose default export is another part, names that part: umami svg/Magnet.tsx
# `const SvgMagnet = …; export default SvgMagnet`, excalidraw DropdownMenuGroup.tsx `export default MenuGroup`. Importers name it
# by the file (`import DropdownMenuGroup from "./DropdownMenuGroup"`, a barrel's `export { default as Magnet } from './Magnet'`),
# so the file's name is an alias of that part, not a part of its own: its uses went to a name with no declaring line.
STEM_ALIAS = {}   # file name -> the part the file default-exports, when no other file declares that name
FILE_ALIAS = {}   # the same, with the names another file declares: a tag alias only, which the import's origin settles
def _declares(txt, n):
    return re.search(r"^[ \t]*(?:export[ \t]+)?(?:default[ \t]+)?(?:declare[ \t]+)?(?:async[ \t]+)?(?:function\*?|const|let|var|class)[ \t]+" + re.escape(n) + r"\b", txt, re.M)
_files_n = {os.path.normpath(f): t for f, t in files.items()}
for _name in sorted(from_base):
    _f = names.get(_name); _t = _files_n.get(os.path.normpath(_f or ""), "")
    _m = EXPORT_DEFAULT_NAME_RE.search(_t)
    if _m and _m.group(1) != _name and os.path.normpath(names.get(_m.group(1), "")) == os.path.normpath(_f) \
            and not re.search(r"\b(?:function|const|let|var|class)\s+" + re.escape(_name) + r"\b", _t):
        FILE_ALIAS[_name] = _m.group(1); del names[_name]
        # the name may be another file's part, lost to this file's guess: excalidraw excalidraw-app/App.tsx (ExcalidrawApp)
        # took `App` from packages/excalidraw/components/App.tsx (`class App extends React.Component`, `export default App`)
        for _g, _gt in sorted(files.items()):
            if os.path.normpath(_g) != os.path.normpath(_f) and re.search(r"^export\s+default\s+" + re.escape(_name) + r"\s*;?\s*$", _gt, re.M) and _declares(_gt, _name):
                names[_name] = _g; break
        else:
            STEM_ALIAS[_name] = _m.group(1)
# UI-kit bypass: a native tag written outside the UI kit, when a kit part
# returns that tag as its root. The kit is profile.kit (file_scope.py): a folder's parts are the components its
# files declare. A kit package (@chakra-ui/react) ships no source here, so which tag its parts draw is unknown: a
# package-only kit leaves rawTags not measured. With profile.kit not measured, a kit part is a component in a file
# under a ui/ folder. div and span say nothing about a role, so a kit part with that root makes no rule.
# None means the regex path ran: not measured.
GENERIC_TAGS = {"div", "span"}
KIT = PROFILE.get("kit") or []
if isinstance(KIT, str): KIT = [KIT]   # workbench.json may name one folder as a string
KIT_DIRS = [os.path.normpath(k) for k in KIT if isinstance(k, str) and os.path.isdir(k)]
KIT_PKGS = [k for k in KIT if isinstance(k, str) and not os.path.isdir(k)]
# A kit package that ships only dist/ still says which tag a part draws in its type declarations:
# `interface ButtonProps extends HTMLChakraProps<"button">` is Button → button (@chakra-ui/react). limit: that one
# shape (`…HTML…Props<"tag">` or `ComponentProps…<"tag">`); a package that declares its parts any other way gives no
# part and stays not measured.
PKG_PROPS_RE = re.compile(r"interface\s+([A-Z]\w*?)Props\s+extends\s+[\w.]*(?:HTML\w*Props|ComponentProps\w*)<\s*[\"'](\w+)[\"']")
PKG_ROOTS = {}   # package -> {part: {tag}}
# profile.kit comes from the repo's own config: only an npm package name whose folder stays in the project is walked, with
# no folder link followed and no link, device or oversized file read
NPM_NAME = re.compile(r"(?:@[a-z0-9][\w.-]*/)?[a-z0-9][\w.-]*", re.I)
for _pkg in KIT_PKGS:
    _top = os.path.join("node_modules", _pkg)
    if not NPM_NAME.fullmatch(_pkg) or not os.path.isdir(_top) or not file_scope.inside(_top, "."): continue
    for _dd, _subs, _fs in os.walk(_top):
        _subs[:] = sorted(x for x in _subs if x != "node_modules")   # a dependency of the kit is not the kit
        for _f in sorted(_fs):
            _d = os.path.join(_dd, _f)
            if not re.search(r"\.d\.\w*ts$", _f) or not file_scope.readable(_d, "."): continue
            for _m in PKG_PROPS_RE.finditer(file_scope.read_safe(_d, ".")): PKG_ROOTS.setdefault(_pkg, {}).setdefault(_m.group(1), set()).add(_m.group(2))
KIT_PKGS_UNREAD = [k for k in KIT_PKGS if k not in PKG_ROOTS]
def _in_kit(p):
    if not KIT: return "/ui/" in "/" + p.replace(os.sep, "/")
    p = os.path.normpath(p)
    return any(p == d or p.startswith(d + os.sep) for d in KIT_DIRS)
_one = len(KIT_PKGS_UNREAD) == 1
KIT_LIMITS = (["rawTags: profile.kit is not measured, so a library part is a component in a file under a ui/ folder, and its tag is the root element its own file returns; a root that is another component is not followed."] if not KIT else []) + \
    (["rawTags: a library part is a component in a file under profile.kit (%s), and its tag is the root element its own file returns (or a Base UI useRender defaultTagName); a root that is another component is not followed." % ", ".join(KIT_DIRS)] if KIT_DIRS else []) + \
    (["rawTags: a part of the kit package %s is a `<Name>Props extends …HTML…Props<\"tag\">` declaration in its .d.ts files (%d parts), and its tag is that tag; a part declared any other way is not seen." % (k, len(PKG_ROOTS[k])) for k in PKG_ROOTS]) + \
    (["rawTags: the kit package%s %s ship%s no source in this project and no `<Name>Props extends …HTML…Props<\"tag\">` type declaration, so which native tag a part draws is unknown; raw tags are not measured against %s." % ("" if _one else "s", ", ".join(KIT_PKGS_UNREAD), "s" if _one else "", "it" if _one else "them")] if KIT_PKGS_UNREAD else [])
raw_tags = None; helpers = []
# A Storybook helper is no app code, so a tag in it is no raw tag: a file that only .mdx docs import (grafana
# src/utils/storybook/ExampleFrame.tsx, imported by Button.mdx and other docs), or one in a storybook/ folder that only
# stories, tests and docs import. A component that only its own story imports is a dead part, not a helper (rails
# alert-error.tsx), and a file nothing imports stays app code (a page, an entry). limit: a specifier matches by its resolved relative path or its alias tail, with no
# tsconfig read; the .mdx rule lives here because file_scope.py reads an .mdx file as app.
SPEC_RE = re.compile(r"\b(?:from|import)\s*['\"]([^'\"]+)['\"]")
_all_text = None
def all_text():
    """Every source file under the scan roots (.ts and .mdx too), normpath -> text."""
    global _all_text
    if _all_text is None:
        # .svelte and .vue too: a lazy `import("./pages/Settings.vue")` resolves to its file (O1891)
        _all_text = walk_texts((".tsx", ".ts", ".jsx", ".js", ".mdx", ".astro") + SFC)
    return _all_text
def story_helper(f):
    all_text()
    stem = re.sub(r"(/index)?\.[jt]sx?$", "", os.path.normpath(f))
    def hits(p, spec):
        if spec.startswith("."): t = os.path.normpath(os.path.join(os.path.dirname(p), spec))
        elif re.match(r"[@~#]/", spec): return stem.endswith("/" + re.sub(r"(/index)?\.[jt]sx?$", "", spec[2:]))
        else: return False
        return re.sub(r"(/index)?\.[jt]sx?$", "", t) == stem
    users = [p for p, t in _all_text.items() if p != os.path.normpath(f) and any(hits(p, sp) for sp in SPEC_RE.findall(t))]
    if not users or any(judged(p) and not p.endswith(".mdx") for p in users): return False
    return all(p.endswith(".mdx") for p in users) or "storybook" in os.path.normpath(f).split(os.sep)[:-1]
# A syntax-tree fact needs a parsed file: a .tsx/.jsx, or an .astro the project's Astro compiler read. An Astro project
# can have the parser and no such file: then states, classes and rawTags are not measured (null), never a measured
# zero.
parsed = bool(ast["parser"]) and bool(ast["files"])
unparsed = sum(1 for f in files if f not in ast["files"])
if parsed and (KIT_DIRS or PKG_ROOTS or not KIT):
    _kit = {}
    for _parts in PKG_ROOTS.values():
        for _name, _tags in _parts.items():
            for _t in _tags:
                if _t not in GENERIC_TAGS: _kit.setdefault(_t, set()).add(_name)
    for _f, _roots in (ast.get("roots") or {}).items():
        if _in_kit(_f):
            for _name, _tags in _roots.items():
                if _name in local_parts: continue   # a helper the kit does not export is no part an app can use
                for _t in _tags:
                    if _t not in GENERIC_TAGS: _kit.setdefault(_t, set()).add(_name)
    raw_tags = {}; helpers = []
    for _f, _tags in sorted((ast.get("raw") or {}).items()):
        if _in_kit(_f): continue
        if any(_t["tag"] in _kit for _t in _tags) and story_helper(_f): helpers.append(os.path.relpath(_f)); continue
        for _t in _tags:
            if _t["tag"] in _kit:
                _e = raw_tags.setdefault(_t["tag"], {"parts": sorted(_kit[_t["tag"]]), "uses": 0, "files": {}})
                _e["uses"] += 1
                _e["files"][os.path.relpath(_f)] = _e["files"].get(os.path.relpath(_f), 0) + 1
                _e.setdefault("lines", {}).setdefault(os.path.relpath(_f), []).append(_t["line"])
    raw_tags = dict(sorted(raw_tags.items()))
    # profile.kit not measured and no ui/ folder holds a part with a root: there is no kit to bypass that this scan
    # knows of, so the fact is not measured, never a measured zero (adonis: its agent-prism folder is a domain folder)
    if not KIT and not _kit: raw_tags = None
# Compound members (I40). `export const Modal = Object.assign(ModalBase, { Body: ModalBody })` and
# `Sidebar.Desktop = Desktop` make `<Modal.Body>` a use of ModalBody; with no such assignment a member counts
# for its root (`<TeacherMetricsSidebar.Desktop>` is a use of TeacherMetricsSidebar).
def _close(s, i):
    """s[i] opens ( { or [: the index past its match; strings are skipped."""
    depth, n = 0, len(s)
    while i < n:
        ch = s[i]
        if ch in "\"'`":
            i += 1
            while i < n and s[i] != ch: i += 2 if s[i] == "\\" else 1
        elif ch in "({[": depth += 1
        elif ch in ")}]":
            depth -= 1
            if depth == 0: return i + 1
        i += 1
    return n
MEMBERS = {}
# Read with comments blanked: excalidraw Sidebar.tsx's `Object.assign(forwardRef(…), { Tab: SidebarTab })` has a
# `// … it's …` comment in the first argument, whose quote made _close run past the object, so no member was read.
for _txt in (uncommented(_p, _t) for _p, _t in files.items()):
    # The members are the last argument's `{…}`, whatever the first is: excalidraw `const MainMenu =
    # Object.assign(withInternalFallback("MainMenu", …), { ItemLink: DropdownMenu.ItemLink, … })`. A member may name
    # another member (`DropdownMenu.ItemLink`), resolved below.
    for m in re.finditer(r"(?:export\s+)?const\s+([A-Z]\w*)\s*=\s*Object\.assign\(", _txt):
        i, end, obj = m.end(), _close(_txt, m.end() - 1) - 1, None
        while i < end:
            if _txt[i] == "{": obj = i
            if _txt[i] in "\"'`":
                q, i = _txt[i], i + 1
                while i < end and _txt[i] != q: i += 2 if _txt[i] == "\\" else 1
            i = _close(_txt, i) if _txt[i] in "({[" else i + 1
        for kv in (_txt[obj + 1:_close(_txt, obj) - 1].split(",") if obj is not None else []):
            k, _, v = (x.strip() for x in kv.partition(":"))
            v = v or k
            if re.fullmatch(r"[A-Za-z_]\w*", k) and re.fullmatch(r"[A-Z]\w*(?:\.[A-Za-z_]\w*)?", v):
                MEMBERS[f"{m.group(1)}.{k}"] = v
    for m in re.finditer(r"^\s*([A-Z]\w*)\.([A-Za-z_]\w*)\s*=\s*([A-Z]\w*)\s*;?\s*$", _txt, re.M):
        MEMBERS[f"{m.group(1)}.{m.group(2)}"] = m.group(3)
for _k in MEMBERS:   # `MainMenu.ItemLink` → `DropdownMenu.ItemLink` → DropdownMenuItemLink; a file name → its part
    _v = MEMBERS[_k]
    for _ in range(5):
        _v = STEM_ALIAS.get(_v, _v)
        if _v not in MEMBERS or MEMBERS[_v] == _v: break
        _v = MEMBERS[_v]
    MEMBERS[_k] = _v
def _owner(n):
    # a member set to a file-local part (`Sidebar.Desktop = Desktop`) is a site of its root, as on the regex path, where a
    # file-local part is no name. limit: the member's props count for the root too; a site per member part is
    # the upgrade.
    if n in MEMBERS and MEMBERS[n] in names and MEMBERS[n] not in local_parts:
        return MEMBERS[n]
    return n if n in names or "." not in n else n.split(".")[0]
for path, found in ast["files"].items():
    for site in found:
        if not site["external"] and not site.get("bound"):   # a local binding (`icon: Icon`) is no use of a part
            _k = _key(path, site["name"], site["importLine"], site.get("importFrom")) if "." not in site["name"] else _owner(site["name"])
            ast_sites.setdefault(STEM_ALIAS.get(_k, _k), []).append((path, site))
value_sites = {}  # Name -> [(path, use)]: the part handed on as a value (parse.mjs valueUsesIn)
for path, found in (ast.get("values") or {}).items():
    for use in found:
        if not use["external"] and (use["name"] in names or use["name"] in STEM_ALIAS):
            _k = _key(path, use["name"], use["importLine"], use.get("importFrom"))
            value_sites.setdefault(STEM_ALIAS.get(_k, _k), []).append((path, use))
# Lines for the run folder. The tree gives a part's definition line and its
# props' lines; with no tree a definition line comes only from a regex that matched the declaring statement.
PARTS = {os.path.normpath(f): p for f, p in (ast.get("parts") or {}).items()}
FILES_N = {os.path.normpath(f): t for f, t in files.items()}
_import_res = {}
def import_re(local):
    if local not in _import_res:
        _import_res[local] = re.compile(r"^import[ \t]+(?!type\b)[^;'\"]*?\b" + re.escape(local) + r"\b[^;'\"]*?\bfrom\s*['\"]", re.M)
    return _import_res[local]
def def_line(name, f):
    local, key = local_of.get(name, name), os.path.normpath(f)
    if key in PARTS:
        return (PARTS[key].get(local) or {}).get("line")
    if f.endswith((".astro",) + SFC) or key not in FILES_N:
        return None   # an .astro, .svelte or .vue part is its whole file: no statement declares it
    m = re.search(r"^[ \t]*(?:export[ \t]+)?(?:default[ \t]+)?(?:async[ \t]+)?(?:function\*?|const|let|var|class)[ \t]+(" + re.escape(local) + r")\b", FILES_N[key], re.M)
    return FILES_N[key].count("\n", 0, m.start(1)) + 1 if m else None
def declared_props(name, f):
    if f.endswith(SFC): return sfc_props(f)["props"]
    if os.path.normpath(f) not in PARTS:
        return regex_props(local_of.get(name, name), FILES_N.get(os.path.normpath(f)))
    part = PARTS.get(os.path.normpath(f), {}).get(local_of.get(name, name))
    return part["props"] if part else None
# The props type on the regex path (no tree), read as componentsIn reads it: the part's first parameter type,
# when this file writes it: an inline `{…}`, a local interface or type alias, through `&`, `|`, a local `extends`,
# Omit/Pick and a generic around a local name. A type from another file is left out; no type read is None (not measured).
# Before this the regex path had no declared props, so a prop typed `boolean` or by an imported type was never unused
# (umami WebsiteSelect isCollapsed, Chart updateMode). As on the tree, `const X: FC<P> = (props) =>` gives None: a
# preset part typed `FC<Partial<BadgeProps>>` (mastodon GroupBadge) would call every BadgeProps prop unused.
# limit: a regex walk, not a parser: `forwardRef<El, P>` and a class part give None. The tree (design-check.sh --trust)
# is the upgrade.
IDENT_RE = re.compile(r"[A-Za-z_$][\w$]*")
# a quoted name may hold a `-`: linkwarden CenteredForm `"data-testid"?: string` was no declared prop
MEMBER_RE = re.compile(r"\s*(?:readonly\s+)?(?:\"([^\"\n]+)\"|'([^'\n]+)'|([A-Za-z_$][\w$]*))\s*\??\s*[:(<]")
LOCAL_TYPE_RE = re.compile(r"^[ \t]*(?:export\s+)?(?:declare\s+)?(interface|type)\s+([A-Za-z_$][\w$]*)\s*(?:<[^=>{]*>)?\s*(extends\s+[^{]*)?(=|\{)", re.M)
def _literal(s, i, out):
    """The members of the `{…}` literal at s[i], each with its line; the index past it."""
    j = _close(s, i); k = i + 1
    while k < j - 1:
        m = MEMBER_RE.match(s, k)
        if m and m.group(m.lastindex) not in out: out[m.group(m.lastindex)] = s.count("\n", 0, m.start(m.lastindex)) + 1
        while k < j - 1 and s[k] not in ";,\n":
            k = _close(s, k) if s[k] in "({[" else _angle(s, k, j - 1) if s[k] == "<" else k + 1
        k += 1
    return j
def _angle(s, k, end):
    """s[k] is `<`: the index past its `>`. A type argument on the next line (excalidraw `onContextMenu: Exclude<\\n
    DOMAttributes<…>["onContextMenu"], …>`) is no member: DOMAttributes was read as a prop."""
    depth = 0
    while k < end:
        if s.startswith("=>", k): k += 2; continue
        if s[k] in "({[": k = _close(s, k); continue
        depth += {"<": 1, ">": -1}.get(s[k], 0); k += 1
        if depth == 0: return k
    return end
def _members(s, i, out, local, seen, stop):
    """Read the type expression at s[i] up to a depth-0 char of `stop`; True when a written type was read."""
    found, n = False, len(s)
    while i < n:
        ch = s[i]
        if ch in stop and not s.startswith("=>", i) and (ch != "\n" or re.match(r"\n[^\s|&]", s[i:i + 2])): break
        if ch == "{": i = _literal(s, i, out); found = True; continue
        if ch in "([": i = _close(s, i); continue
        m = IDENT_RE.match(s, i)
        if not m: i += 1; continue
        t = m.group(0); i = m.end()
        g = re.compile(r"\s*<").match(s, i)
        if t in ("Omit", "Pick") and g:
            # `Omit<BadgeProps, 'label' | 'icon'>` (mastodon PresetBadgeProps): the first argument less (or only) the keys
            # the second names. limit: a generic inside the first argument (`Omit<A<B, C>, 'x'>`) ends it at its comma.
            depth, j = 0, g.end() - 1
            while j < n:
                if s.startswith("=>", j): j += 2; continue
                depth += {"<": 1, ">": -1}.get(s[j], 0)
                if depth == 0: break
                j = _close(s, j) if s[j] in "({[" else j + 1
            inner = {}
            if _members(s, g.end(), inner, local, set(seen), ","):
                keys = {a or b for a, b in re.findall(r"\"([^\"]*)\"|'([^']*)'", s[s.find(",", g.end(), j) + 1 if s.find(",", g.end(), j) > 0 else j:j])}
                for k, ln in inner.items():
                    if (k in keys) == (t == "Pick") and k not in out: out[k] = ln
                found = True
            i = j + 1; continue
        if t in local and t not in seen:
            seen.add(t); kind, at, ext = local[t]
            if kind == "type": _members(s, at, out, local, seen, ";\n")
            else:
                _literal(s, at, out)
                if ext is not None: _members(s, ext + len("extends"), out, local, seen, "{")
            found = True
    return found
def regex_props(name, txt):
    if not txt: return None
    local = {m.group(2): (m.group(1), m.end() - 1 if m.group(4) == "{" else m.end(), m.start(3) if m.group(3) else None) for m in LOCAL_TYPE_RE.finditer(txt)}
    out = {}
    m = re.search(r"(?:\bfunction\s+" + re.escape(name) + r"|\b(?:const|let|var)\s+" + re.escape(name) + r"\s*(?::[^=]*)?=\s*(?:async\s+)?(?:function\s*[\w$]*)?)\s*(?:<[^>(]*>)?\s*\(", txt)
    if m:
        i = m.end()
        while i < len(txt) and txt[i].isspace(): i += 1
        if txt[i:i + 1] == "{": i = _close(txt, i)
        else:
            w = IDENT_RE.match(txt, i); i = w.end() if w else i
        t = re.compile(r"\s*\??\s*:").match(txt, i)
        if t and _members(txt, t.end(), out, local, set(), ",)="): return out
    return None
def destructured_defaults(name, txt):
    """{prop: literal} for `{ type = 'actions', … }` in the part's first parameter. limit: string literals
    only, read by the same declaration regex as regex_props; a default set in the body is not seen."""
    if not txt: return {}
    m = re.search(r"(?:\bfunction\s+" + re.escape(name) + r"|\b(?:const|let|var)\s+" + re.escape(name) + r"\s*(?::[^=]*)?=\s*(?:async\s+)?(?:function\s*[\w$]*)?)\s*(?:<[^>(]*>)?\s*\(\s*\{", txt)
    if not m: return {}
    body = txt[m.end() - 1:_close(txt, m.end() - 1)]
    return {a: b or c for a, b, c in re.findall(r"(?:^|[{,\s])([A-Za-z_$][\w$]*)\s*=\s*(?:\"([^\"\n]*)\"|'([^'\n]*)')", body)}
# The declared props of a .svelte or .vue part (O1893), read as text from its <script> blocks, the regex_props way:
# Svelte 5 `let { a, b = 'x', c: local, ...rest }: P = $props()`, Svelte 4 `export let a`; Vue `defineProps<{…}>()` or
# `defineProps<P>()` with P written in the file, `defineProps({…})`, `defineProps([…])`, `withDefaults(…, {…})`, and the
# `props:` option (object or array). A form not read (`let props = $props()`, `defineProps(imported)`, a props type from
# another file) is None: not measured for that part. limit: a prop that a mixin or an `extends` declares is not read.
_SFC_PROPS = {}
def _script_only(txt):
    """txt with every character outside its <script> blocks blanked, newlines kept: offsets and lines stay the file's."""
    out, last = [], 0
    for m in re.finditer(r"<script\b[^>]*>([\s\S]*?)</script>", txt):
        out.append(re.sub(r"[^\n]", " ", txt[last:m.start(1)])); out.append(m.group(1)); last = m.end(1)
    out.append(re.sub(r"[^\n]", " ", txt[last:]))
    return "".join(out)
_LIT_ONLY = re.compile(r"\s*(?:\"([^\"\n]*)\"|'([^'\n]*)'|`([^`$\n]*)`)\s*")
def _lit(v):
    """The string a value text is, when it is one quoted literal; else None."""
    m = _LIT_ONLY.fullmatch(v) if isinstance(v, str) else None
    return None if not m else next(g for g in m.groups() if g is not None)
_camel = lambda n: re.sub(r"-([a-z0-9])", lambda m: m.group(1).upper(), n)
def _skip_to_comma(s, k, end):
    while k < end and s[k] != ",":
        k = _skip_str(s, k) if s[k] in "\"'`" else _close(s, k) if s[k] in "({[" else k + 1
    return k
def sfc_props(f):
    """{"props": {prop: line} or None (not read), "defaults": {prop: literal}, "types": [inline props type bodies]}."""
    if f in _SFC_PROPS: return _SFC_PROPS[f]
    raw = file_scope.read_safe(f, ".") if file_scope.readable(f, ".") else ""
    blank = lambda m: re.sub(r"[^\n]", " ", m.group(0))
    s = re.sub(r"/\*[\s\S]*?\*/|^[ \t]*//[^\n]*", blank, _script_only(raw), flags=re.M)
    line = lambda i: s.count("\n", 0, i) + 1
    props, defaults, types, unread = {}, {}, [], False
    def take(name, at):   # Vue matches `my-prop` to myProp; a Svelte prop keeps its name
        if name and f.endswith(".vue"): name = _camel(name)
        if name and name not in props: props[name] = line(at)
    def keys_of(at, vals=False):
        """the top-level keys of the `{…}` or the strings of the `[…]` at s[at]"""
        end = _close(s, at)
        if s[at] == "[":
            for x in re.finditer(r"\"([^\"\n]+)\"|'([^'\n]+)'", s[at:end]): take(x.group(1) or x.group(2), at + x.start())
            return
        for k, v in _object_members(s, at):
            km = re.compile(r"[\"']?" + re.escape(k) + r"[\"']?\s*[:,(}\n]").search(s, at, end)
            take(k, km.start() if km else at)
            if vals and _lit(v) is not None: defaults[_camel(k)] = _lit(v)
    if f.endswith(".svelte"):
        for m in re.finditer(r"\$props\s*(?:<[^>]*>)?\s*\(", s):
            lets = [b for b in re.finditer(r"\blet\s*(\{)", s[:m.start()])]
            i = lets[-1].start(1) if lets else None
            j = _close(s, i) if i is not None else None
            rest = s[j:m.start()] if j is not None and j <= m.start() else None
            t = re.match(r"\s*:\s*\{", rest or "")
            tail = rest[_close(rest, t.end() - 1):] if t else rest
            if tail is None or not re.fullmatch(r"\s*(?::[^=]*)?=\s*", tail):
                unread = True; continue   # `let props = $props()`: any name may be read
            if t: types.append(rest[t.end():_close(rest, t.end() - 1) - 1])
            k = i + 1
            while k < j - 1:   # a member: `a`, `b = 'x'`, `c: local = 1`, `'aria-label': label`, `...rest`
                e = _skip_to_comma(s, k, j - 1)
                mm = re.fullmatch(r"\s*(?:\"([^\"]+)\"|'([^']+)'|([A-Za-z_$][\w$]*))\s*(?::\s*[A-Za-z_$][\w$]*\s*)?(?:=\s*([\s\S]*?))?\s*", s[k:e])
                if mm:
                    g = next(x for x in (1, 2, 3) if mm.group(x))
                    take(mm.group(g), k + mm.start(g))
                    if _lit(mm.group(4)) is not None: defaults[mm.group(g)] = _lit(mm.group(4))
                k = e + 1
        for m in re.finditer(r"\bexport\s+let\s+([A-Za-z_$][\w$]*)(?:\s*:[^=;\n]*)?(?:\s*=\s*([^;\n]*))?", s):
            take(m.group(1), m.start(1))
            if _lit(m.group(2)) is not None: defaults[m.group(1)] = _lit(m.group(2))
    else:
        local = {m.group(2): (m.group(1), m.end() - 1 if m.group(4) == "{" else m.end(), m.start(3) if m.group(3) else None) for m in LOCAL_TYPE_RE.finditer(s)}
        for m in re.finditer(r"\bdefineProps\s*(<)?", s):
            if m.group(1):   # the type form: a literal, or a type this file writes
                out = {}
                if not _members(s, m.end(), out, local, set(), ">"): unread = True; continue
                for n, ln in out.items(): props.setdefault(_camel(n), ln)
                t = re.match(r"\s*\{", s[m.end():])
                if t: types.append(s[m.end() + t.end():_close(s, m.end() + t.end() - 1) - 1])
            else:
                a = re.match(r"\s*\(\s*([\[{)])", s[m.end():])
                if not a: unread = True; continue   # `defineProps(propsDef)`: not read
                if a.group(1) != ")": keys_of(m.end() + a.start(1))
            w = re.search(r"\bwithDefaults\s*\(\s*$", s[:m.start()])
            if w:   # withDefaults(defineProps<…>(), { size: 'md' })
                end = _close(s, s.rindex("(", 0, m.start()))
                k = _skip_to_comma(s, m.start(), end - 1)
                d = re.match(r",\s*\{", s[k:end])
                if d:
                    for dk, dv in _object_members(s, k + d.end() - 1):
                        if _lit(dv) is not None: defaults[_camel(dk)] = _lit(dv)
        o = re.search(r"\b(?:export\s+default|defineComponent\s*\()\s*\{", s)
        for k, v in (_object_members(s, o.end() - 1) if o else []):
            if k == "props" and v[:1] in "[{":
                keys_of(s.index(v, o.end()))
                break
    _SFC_PROPS[f] = {"props": None if unread else props, "defaults": defaults, "types": types}
    return _SFC_PROPS[f]
def sfc_attr(path, name, val, expr):
    """A Vue or Svelte attribute at a call site as (prop, literal or None, expression or False); "spread" for a Vue
    `v-bind="obj"`; None for no prop (an event, a directive, key, ref or slot). A bound value that is one quoted literal
    (`:size="'lg'"`, `size={'lg'}`) is that literal."""
    if path.endswith(".vue"):
        if name == "v-bind": return "spread"
        if name.startswith(("@", "#", "v-on:", "v-slot")) or name in ("key", "ref", "slot", "is"): return None
        if name == "v-model" or name.startswith("v-model:"):
            return (_camel(name[8:].split(".")[0]) if ":" in name else "modelValue"), None, val or True
        if name.startswith("v-"): return None
        b = re.match(r"(?:v-bind)?:([\w-]+)", name)
        if b: return (_camel(b.group(1)), _lit(val), False) if _lit(val) is not None else (_camel(b.group(1)), None, val or True)
        return _camel(name), val, expr
    if re.match(r"(?:on|class|use|transition|in|out|animate|let|style):", name) or name == "slot": return None
    if name.startswith("bind:"): name, val, expr = name[5:], None, expr or True
    if _lit(expr) is not None: return name, _lit(expr), False
    if val is not None and "{" in val: return name, None, val
    return name, val, expr
def snippets(path, txt, at, tag):
    """Svelte 5: a `{#snippet name()}` written right inside `<Tag>…</Tag>` (not inside another snippet) passes the prop
    `name`, as attributes; txt[at] closes the open tag. limit: the first `</Tag>` ends the children, and a snippet inside
    a nested part's children counts for the outer part too."""
    if not path.endswith(".svelte") or not txt.startswith(">", at): return []
    end = txt.find("</" + tag, at)
    out, depth = [], 0
    for m in re.finditer(r"\{#snippet\s+([A-Za-z_$][\w$]*)|\{/snippet\}", txt[at:end if end >= 0 else len(txt)]):
        if m.group(1):
            if depth == 0: out.append((m.group(1), None, "snippet"))
            depth += 1
        else: depth = max(0, depth - 1)
    return out
_words = None
def named_elsewhere(word, decl):
    """True when an app or mounted source file other than the part's own writes `word` (any .js/.ts/.jsx/.tsx/.astro)."""
    global _words
    if _words is None:
        _words = {}
        for f, t in walk_texts((".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".astro"), judged).items():
            for w in set(IDENT_RE.findall(t)): _words.setdefault(w, set()).add(f)
    return bool(_words.get(word, set()) - {os.path.normpath(decl)})
states = {"known": 0, "pattern": 0, "unknown": 0}
usage = {}; local_usage = {}
REGEX_TXT = {p: uncommented(p, t) for p, t in files.items() if p not in ast["files"]}
# a .svelte or .vue <script> indents its imports: the import rules read a line that starts with `import`, so the indent
# goes (the line stays the same line)
for _p in [p for p in REGEX_TXT if p.endswith(SFC)]:
    REGEX_TXT[_p] = re.sub(r"^[ \t]+(?=import\b)", "", REGEX_TXT[_p], flags=re.M)
# a default import under another name (`import CustomHead from "@/components/Head.astro"`, astro-paper Layout.astro):
# its tags are the part's. Matched by the imported file's base name; a local name that is itself a part is left out.
_stem = lambda x: os.path.splitext(os.path.basename(x))[0]
# A file named otherwise that default-exports the part counts too, when the import's specifier names that file:
# `import AuthLayoutTemplate from '@/layouts/auth/auth-simple-layout'` is AuthSimpleLayout (react-starter-kit).
DEFAULT_ALIASES = {}
for _p, _t in REGEX_TXT.items():
    for _m in re.finditer(r"""^import[ \t]+([A-Z][\w$]*)[ \t]+from[ \t]*['"]([^'"]+)['"]""", _t, re.M):
        DEFAULT_ALIASES.setdefault(_stem(_m.group(2)), set()).add((_m.group(1), _p, _m.group(2)))
def _spec_is(path, spec, f):
    """The import specifier `spec` in `path` names file f: a relative path on disk, an @/ ~/ #/ alias by its tail."""
    strip = lambda x: re.sub(r"(/index)?\.(tsx|jsx|ts|js|astro|svelte|vue)$", "", os.path.normpath(x))
    if spec.startswith("."): return strip(os.path.join(os.path.dirname(path), spec)) == strip(f)
    return bool(re.match(r"[@~#]/", spec)) and strip(f).endswith("/" + strip(spec[2:]))
# Where an imported name is defined, on the regex path. A tag counted for every file that imports its name:
# umami `import { Calendar } from '@/components/icons'` (icons.ts is `export * from 'lucide-react'`) counted for
# svg/Calendar.tsx, and excalidraw radix `<Popover.Root>` for the local Popover. A barrel's `export * from` hid uses the other
# way (mastodon account_edit/modals/index.ts). A dependency named in a package.json is "pkg"; a workspace package and a file
# not found are None (not known: counted, as before). limit: no tsconfig paths read; an alias resolves by its tail.
DEPS, WORKSPACE = set(), {}   # WORKSPACE: a workspace package's name -> its folder
for _d, _subs, _fs in os.walk("."):
    _subs[:] = [s for s in _subs if s not in EXCLUDE_DIRS]
    if "package.json" in _fs:
        _pj = file_scope._json(os.path.join(_d, "package.json"), ".")   # a link to /dev/zero is not read
        if not isinstance(_pj, dict): continue
        if isinstance(_pj.get("name"), str): WORKSPACE.setdefault(_pj["name"], os.path.normpath(_d))
        for _sec in ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies"):
            if isinstance(_pj.get(_sec), dict): DEPS.update(_pj[_sec])
_strip_ext = lambda p: re.sub(r"(/index)?\.(tsx|jsx|ts|js|mjs|astro|svelte|vue)$", "", os.path.normpath(p))
_STEMS, _RESOLVED, _ORIGIN = None, {}, {}
def resolve(path, spec):
    """The one source file an import specifier in `path` names, "pkg" for a dependency, else None."""
    global _STEMS
    if _STEMS is None:
        _STEMS = {}
        for p in all_text(): _STEMS.setdefault(_strip_ext(p), []).append(p)
    k = (os.path.dirname(os.path.normpath(path)), spec)
    if k not in _RESOLVED:
        pkg = "/".join(spec.split("/")[:2 if spec.startswith("@") else 1])
        if spec.startswith("."): hit = _STEMS.get(_strip_ext(os.path.join(k[0], spec)), [])
        # a workspace package's subpath is a file in its folder: excalidraw-app AppFooter.tsx `import { Footer } from
        # "@excalidraw/excalidraw/index"` is packages/excalidraw/index.tsx, whose Footer is FooterCenter, not footer/Footer.tsx.
        # limit: the bare package name (its package.json main or exports) is not resolved: not known, as before.
        elif pkg in WORKSPACE: hit = _STEMS.get(re.sub(r"/index$", "", _strip_ext(os.path.join(WORKSPACE[pkg], spec[len(pkg) + 1:]))), []) if spec != pkg else []
        elif pkg in DEPS: hit = ["pkg"]
        else:   # an @/ ~/ #/ alias, or a bare path from a base folder (mastodon `mastodon/components/button`)
            tail = _strip_ext(spec[2:] if re.match(r"[@~#]/", spec) else spec)
            hit = [p for s, ps in _STEMS.items() if s == tail or s.endswith("/" + tail) for p in ps]
        _RESOLVED[k] = hit[0] if len(hit) == 1 else None
    return _RESOLVED[k]
def origin(path, spec, imported, depth=0):
    """The file that defines `imported` of the import `spec` in `path`, through a barrel's `export { A as B } from` and
    `export * from`; "pkg" when it comes from a dependency; None when not known."""
    k = (os.path.dirname(os.path.normpath(path)), spec, imported)
    if k in _ORIGIN: return _ORIGIN[k]
    _ORIGIN[k] = None   # a cycle is not known
    f, got = resolve(path, spec), None
    if f == "pkg": got = "pkg"
    elif f and depth < 8:
        txt = all_text().get(f, "")
        for m in re.finditer(r"""export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]""", txt):
            for e in m.group(1).split(","):
                a, _, b = (x.strip() for x in re.sub(r"^\s*type\s+", "", e).partition(" as "))
                if (b or a) == imported and a: _ORIGIN[k] = origin(f, m.group(2), a, depth + 1); return _ORIGIN[k]
        # `import Footer from "./components/footer/FooterCenter"; export { Footer };` re-exports an import
        for m in re.finditer(r"^export\s*\{([^}]*)\}(?!\s*from)", txt, re.M):
            for e in m.group(1).split(","):
                a, _, b = (x.strip() for x in re.sub(r"^\s*type\s+", "", e).partition(" as "))
                imp = (b or a) == imported and a and not _declares(txt, a) and import_of(txt, a)
                if imp: _ORIGIN[k] = origin(f, imp[0], imp[1], depth + 1); return _ORIGIN[k]
        dm = re.search(r"^export\s+default\s+(?:async\s+)?(?:(?:function|class)\b|([A-Za-z_$][\w$]*)\s*;?\s*$)", txt, re.M)
        if imported == "default":
            got = f if dm and (not dm.group(1) or _declares(txt, dm.group(1))) else None
        elif imported != "*" and (re.search(r"^export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class)\s+" + re.escape(imported) + r"\b", txt, re.M)
                                  or (re.search(r"^export\s*\{[^}]*\b" + re.escape(imported) + r"\b[^}]*\}(?!\s*from)", txt, re.M) and _declares(txt, imported))):
            got = f
        elif imported != "*":
            stars = [origin(f, s, imported, depth + 1) for s in re.findall(r"""^export\s*\*\s*from\s*['"]([^'"]+)['"]""", txt, re.M)]
            got = next((o for o in stars if o not in (None, "pkg")), None if None in stars or not stars else "pkg")
    _ORIGIN[k] = got
    return got
def import_of(txt, local):
    """(specifier, imported name, line, (start, end) of the statement) of the import that binds `local` in txt; "default"
    or "*" for those forms. Every import naming the word is read: mastodon status/link.tsx imports `Card as MediaCard` from
    one file before `Card` from '../card'."""
    for m in import_re(local).finditer(txt):
        head, line, end = m.group(0), txt.count("\n", 0, m.start()) + 1, txt.find(m.group(0)[-1], m.end())
        spec, span = txt[m.end():end], (m.start(), end + 1)
        if re.search(r"\*\s*as\s+" + re.escape(local) + r"\b", head): return spec, "*", line, span
        if re.match(r"import\s+" + re.escape(local) + r"\s*(?:,|from\b)", head): return spec, "default", line, span
        braces = re.search(r"\{([^}]*)\}", head)
        for e in (braces.group(1).split(",") if braces else []):
            a, _, b = (x.strip() for x in re.sub(r"^\s*type\s+", "", e).partition(" as "))
            if (b or a) == local: return spec, a, line, span
    return None
_LAZY_RE = r"[^;]{0,200}\b(?:import|lazy|dynamic|loadable|require)\("
def lazy_bound(txt, t):
    """`const T = lazy(() => import(…))`, `const { default: T } = await import(…)` (mastodon entrypoints/admin.tsx), or
    `.then(({ default: T }) =>` (mastodon entrypoints/public.tsx MediaContainer)."""
    return bool(re.search(r"\{\s*default\s*:\s*" + re.escape(t) + r"\s*[,}]", txt)) or any(re.match(_LAZY_RE, txt[b.end():]) for b in re.finditer(r"\b(?:const|let|var)\s+(?:" + re.escape(t) + r"\b|\{(?:[^}]*[:\s,])?\s*" + re.escape(t) + r"\s*[,}])", txt))
# A .ts or .js module is read for value uses only, never for tags: mastodon boost_button_utils.ts imports
# StatusQuoteIcon and writes `iconComponent: StatusQuoteIcon`, and no .ts file was read, so it was missing from files.
VALUE_TXT = {p: uncommented(p, t) for p, t in all_text().items() if re.search(r"(?<!\.d)\.[cm]?[jt]s$", p) and judged(p)}
# A .ts or .js module's default import under another name is the part too (O1891): uptime-kuma router.js
# `import DockerHosts from "./components/settings/Docker.vue"`, notifications/index.js `import AliyunSMS from "./AliyunSms.vue"`.
for _p, _t in VALUE_TXT.items():
    for _m in re.finditer(r"""^import[ \t]+([A-Z][\w$]*)[ \t]+from[ \t]*['"]([^'"]+)['"]""", _t, re.M):
        DEFAULT_ALIASES.setdefault(_stem(_m.group(2)), set()).add((_m.group(1), _p, _m.group(2)))
# A module some file loads with import() and that re-exports the part: actual responsive/narrow.ts
# `export { MobileScheduleEditPage as ScheduleEdit } from …`, which index.tsx import()s and LoadComponent reads by name.
# limit: the module counts as a user whether or not the loader ever picks that name; following the name string
# (`<NarrowAlternate name="ScheduleEdit" />`) to the module's entry is the upgrade.
_DYN = None
def dyn_loaded():
    global _DYN
    if _DYN is None:
        _DYN = {resolve(p, sp) for p, t in {**files, **VALUE_TXT}.items()
                for sp in re.findall(r"""\bimport\(\s*(?:/\*(?:[^*]|\*(?!/))*\*/\s*)?['"]([^'"]+)['"]\s*\)""", t)} - {None, "pkg"}
    return _DYN
# Story and test call sites. A prop that only a story or a test passes is used, but not by the app: it is
# listed apart (declaredStoryOnly), never as unused and never as an app call site. Read: a `<Part …>` tag in a story or
# test file, and a story's `args` and `argTypes` keys (an argType's `options` as values) for the meta's
# `component: Part`. A tag or a meta part counts only when the file imports it from the part's own file (origin()).
# The walk is the whole project, .storybook/ included, since stories often live outside the scan roots.
# limit: a member tag (`<Modal.Body>`), args spread by a `render` into another part, and args set in a decorator are
# not read; a missed one leaves the prop unused, as before.
KEY_OF = {(os.path.normpath(f), n): n for n, f in names.items()}
KEY_OF.update({(os.path.normpath(f), n): "%s#%s" % (f, n) for f, n in SHADOW})
def _part_key(path, txt, local):
    """The usage key of the part that `local` names in a story or test file, through its import; None when not known."""
    imp = import_of(txt, local)
    if not imp or imp[1] == "*": return None
    f = origin(path, imp[0], imp[1])
    if not f and imp[1] == "default":   # a .svelte or .vue file's default export is its part
        f = resolve(path, imp[0]); f = f if f and f.endswith(SFC) else None
    if not f or f == "pkg": return None
    if imp[1] != "default": return KEY_OF.get((os.path.normpath(f), imp[1]))
    keys = [k for (g, _), k in KEY_OF.items() if g == os.path.normpath(f)]
    return keys[0] if len(keys) == 1 else None
def _skip_str(s, i):
    q, i = s[i], i + 1
    while i < len(s) and s[i] != q: i += 2 if s[i] == "\\" else 1
    return i + 1
_MEMBER_KEY_RE = re.compile(r"\s*(?:\"([^\"\n]+)\"|'([^'\n]+)'|([A-Za-z_$][\w$]*))\s*(:)?")
def _object_members(s, i):
    """The top-level members of the object literal at s[i] (a `{`), as (key, value text); a shorthand has value ""."""
    j, k, out = _close(s, i), i + 1, []
    while k < j - 1:
        m = _MEMBER_KEY_RE.match(s, k)
        e = m.end() if m else k
        while e < j - 1 and s[e] != ",":
            e = _skip_str(s, e) if s[e] in "\"'`" else _close(s, e) if s[e] in "({[" else e + 1
        if m: out.append((m.group(1) or m.group(2) or m.group(3), s[m.end():e].strip() if m.group(4) else ""))
        k = e + 1
    return out
_LIT_RE = re.compile(r"\"([^\"\n]*)\"|'([^'\n]*)'")
STORY = {}   # key -> {"props": {prop: {value: n}}, "files": set()}
def _story_use(key, path, prop, values=()):
    e = STORY.setdefault(key, {"props": {}, "files": set()})
    e["files"].add(os.path.relpath(path))
    rec = e["props"].setdefault(prop, {})
    for v in values: rec[v] = rec.get(v, 0) + 1
_catalog = {}
for _d, _subs, _fs in os.walk("."):
    _subs[:] = [x for x in _subs if x not in EXCLUDE_DIRS and (not x.startswith(".") or x == ".storybook")]
    for _n in _fs:
        _p = os.path.normpath(os.path.join(_d, _n))
        # a .stories.svelte (Svelte CSF) or a .vue story too: its <script> imports are indented (O1893)
        if re.search(r"\.[jt]sx?$", _n) or _n.endswith(SFC):
            if file_scope.scope_of(_p, PROFILE) in ("story", "test") and file_scope.readable(_p, "."):
                _catalog[_p] = re.sub(r"^[ \t]+(?=import\b)", "", uncommented(_p, file_scope.read_safe(_p, ".")), flags=re.M)
for _p, _t in sorted(_catalog.items()):
    for _m in re.finditer(r"<([A-Z][\w$]*)(?=[\s/>])", _t):
        _k = _part_key(_p, _t, _m.group(1))
        if _k:
            _attrs, _at, _ = parse_open_tag(_t[_m.end():])
            for _pn, _v, _x in _attrs + snippets(_p, _t, _m.end() + _at, _m.group(1)):
                if _p.endswith(SFC):
                    _a = sfc_attr(_p, _pn, _v, _x)
                    if not isinstance(_a, tuple): continue
                    _pn, _v, _x = _a
                _story_use(_k, _p, _pn, [_v] if _v is not None else [])
    _meta = re.search(r"\bcomponent\s*:\s*([A-Z][\w$]*)\b", _t)
    _k = _part_key(_p, _t, _meta.group(1)) if _meta else None
    for _m in (re.finditer(r"\b(args|argTypes)\s*:\s*\{", _t) if _k else ()):
        for _pn, _val in _object_members(_t, _m.end() - 1):
            if _m.group(1) == "args":
                _lit = _LIT_RE.fullmatch(_val)
                _story_use(_k, _p, _pn, [_lit.group(1) if _lit.group(1) is not None else _lit.group(2)] if _lit else [])
            else:
                _opt = re.search(r"\boptions\s*:\s*\[", _val)
                _story_use(_k, _p, _pn, [a or b for a, b in _LIT_RE.findall(_val[_opt.end():_close(_val, _opt.end() - 1)])] if _opt else [])
REEXPORT_RE = re.compile(r"""^export\s*(?:\{([^}]*)\}|\*)\s*from\s*['"]([^'"]+)['"]""", re.M)
ALL_TXT = {**REGEX_TXT, **VALUE_TXT}
DYN_PATH = {p: os.path.normpath(p) in dyn_loaded() for p in REGEX_TXT if p not in VALUE_TXT}
for key, decl, name in [(n, f, n) for n, f in names.items()] + [("%s#%s" % (f, n), f, n) for f, n in sorted(SHADOW)]:
    shadow = key != name
    _aliases = [k for k, v in MEMBERS.items() if v == name]          # `<Modal.Body` is ModalBody (I40)
    if _stem(decl) == name:
        _aliases += sorted({a for a, _, _ in DEFAULT_ALIASES.get(name, ()) if a != name and a not in names})
    elif decl.endswith(SFC):   # `import Btn from './button.svelte'`: its default import, by any name
        _aliases += sorted({a for a, p, sp in DEFAULT_ALIASES.get(_stem(decl), ()) if a != name and a not in names and _spec_is(p, sp, decl)})
    if decl.endswith(".vue"):   # a Vue template may write MyCard as <my-card>
        _aliases += sorted({re.sub(r"(?<!^)([A-Z])", r"-\1", a).lower() for a in [name, *_aliases] if re.fullmatch(r"[A-Z]\w*[a-z0-9][A-Z]\w*", a)})
    elif decl in files and re.search(r"^export\s+default\s+(?:async\s+)?(?:function\s+|class\s+)?" + re.escape(name) + r"\b", files[decl], re.M):
        _aliases += sorted({a for a, p, sp in DEFAULT_ALIASES.get(_stem(decl), ()) if a != name and a not in names and _spec_is(p, sp, decl)})
    _aliases += sorted(b for b, x in FILE_ALIAS.items() if x == name and b not in _aliases)
    # `<SelectedItemsButton<'delete'>` (actual ManageRules.tsx): a type argument follows the name
    tag_re = re.compile(r"<(?:" + "|".join(re.escape(x) for x in [name, *_aliases]) + r")(?=[\s/>.<])")
    props = {}     # prop -> {"count":n, "values":{v:n}, "exprCount":n, "patterns":{p:n}, "unknownCount":n}
    sites = 0; site_files = set(); rx_vfiles = set()
    spreads = 0
    imports = {}   # file -> the line of the import that brings the part in (graph evidence)
    for path, site in ast_sites.get(key, []):
        sites += 1; site_files.add(path); spreads += site["spreads"]
        if site.get("importLine"):
            imports.setdefault(os.path.relpath(path), site["importLine"])
        for a in site["attrs"]:
            if a.get("nested"):   # nested children: passed, with no value to read
                props.setdefault("children", {"count": 0, "values": {}, "exprCount": 0, "patterns": {}, "unknownCount": 0})["count"] += 1
                continue
            rec = props.setdefault(a["name"], {"count": 0, "values": {}, "exprCount": 0, "patterns": {}, "unknownCount": 0})
            rec["count"] += 1
            for v in a["values"]:
                rec["values"][v] = rec["values"].get(v, 0) + 1
            for v in a["patterns"]:
                rec["patterns"][v] = rec["patterns"].get(v, 0) + 1
            rec["unknownCount"] += a["unknown"]
            if a["patterns"] or a["unknown"]:
                rec["exprCount"] += 1
            if a.get("bare") or re.match(r"on[A-Z]", a["name"]):   # a handler is not a design value
                continue
            states["known"] += len(a["values"]); states["pattern"] += len(a["patterns"]); states["unknown"] += a["unknown"]
    vuses = value_sites.get(key, [])
    for path, use in vuses:
        site_files.add(path)
        if use.get("importLine"):
            imports.setdefault(os.path.relpath(path), use["importLine"])
    _part_words = [name, *_aliases]
    for path, txt in ({} if shadow else ALL_TXT).items():   # a shadow part is read from the tree only
        # a cheap skip: most files name no part. With no word of the part, no import() and (for a file read for tags) no
        # import() loading it, no branch below can match (O1971: this loop read each file ~3 times per part).
        if "import(" not in txt and not any(a in txt for a in _part_words) and (path in VALUE_TXT or not DYN_PATH[path]): continue
        # a file that binds the name itself and does not import it renders its own binding: linkwarden
        # ViewDropdown.tsx `const Icon = …` then `<Icon />` is no use of components/Icon.tsx. A lazy import is the part.
        other = os.path.normpath(path) != os.path.normpath(decl)
        if other and not import_re(name).search(txt) and any(
                not re.match(_LAZY_RE, txt[b.end():]) for b in re.finditer(r"\b(?:const|let|var|function|class)\s+" + re.escape(name) + r"\b", txt)):
            continue
        # A use as a value in another file, which the regex path did not see: mastodon modal_root.jsx imports
        # ActionsModal and writes `{ default: ActionsModal }`; excalidraw actionProperties.tsx `icon: FillHachureIcon`; an
        # `import('…/account_edit/modals')` whose barrel `export *` leads to the part, in a file that names it
        # (`module[type]` with 'ImageUploadModal'), or an import() of the part's own file when it is the default export.
        # limit: the file only, not a count (valueUses stays not measured); a same-file value use is not seen.
        if other:
            for L in [name, *(a for a in _aliases if "." not in a)]:
                imp = import_of(txt, L)
                if not imp or origin(path, imp[0], imp[1]) not in (None, os.path.normpath(decl)): continue
                # a re-export (`export { InteractiveCanvas, StaticCanvas }`, excalidraw canvases/index.tsx) is a barrel, no use
                rest = re.sub(r"\bexport\s*\{[^}]*\}", "", txt[:imp[3][0]] + txt[imp[3][1]:])
                # a Vue `components: { ActionInput }` registers the part for the template: no use as a value, whose
                # props would then be unknown (O1893)
                if path.endswith(".vue"): rest = re.sub(r"\bcomponents\s*:\s*\{[^{}]*\}", "", rest)
                if re.search(r"(?<![\w$.<])(?<!</)" + re.escape(L) + r"(?![\w$])", rest):
                    rx_vfiles.add(path); imports.setdefault(os.path.relpath(path), imp[2]); break
            else:
                # `import(/* webpackChunkName: 'reports' */ './ReportRouter')`: a comment may come before the path
                for dm in re.finditer(r"""\bimport\(\s*(?:/\*(?:[^*]|\*(?!/))*\*/\s*)*['"]([^'"]+)['"]\s*\)""", txt):
                    # either test alone: mastodon modal_root.jsx `import('…/modals/modal_switch')` loads a file whose
                    # `export default ComposerModalSwitch` names a const, so origin() of the name is not known
                    if (origin(path, dm.group(1), name) == os.path.normpath(decl) and
                            re.search(r"(?<![\w$])" + re.escape(name) + r"(?![\w$])", txt[:dm.start()] + txt[dm.end():])) \
                            or (resolve(path, dm.group(1)) == os.path.normpath(decl) and (decl.endswith(SFC) or re.search(r"^export\s+default\s+(?:(?:async\s+)?function\s+|class\s+)?" + re.escape(name) + r"\b", files.get(decl, ""), re.M))):
                        rx_vfiles.add(path); imports.setdefault(os.path.relpath(path), txt.count("\n", 0, dm.start()) + 1); break
                else:
                    if os.path.normpath(path) in dyn_loaded():
                        for rm in REEXPORT_RE.finditer(txt):
                            ents = [x.strip().split(" as ")[0].strip() for x in rm.group(1).split(",")] if rm.group(1) is not None else [name]
                            # an origin not known counts when the entry names the part, as a tag does: actual `#components/…`
                            # is a package.json imports alias, which resolve() does not read. An `export *` must resolve.
                            named = rm.group(1) is not None and name in ents
                            if any(e and origin(path, rm.group(2), e) == os.path.normpath(decl) for e in ents) or \
                                    (named and origin(path, rm.group(2), name) is None):
                                rx_vfiles.add(path); imports.setdefault(os.path.relpath(path), txt.count("\n", 0, rm.start()) + 1); break
        if path in VALUE_TXT: continue
        for m in tag_re.finditer(txt):
            # In another file a plain tag is the part only when the file imports that name from it, or a barrel that leads
            # to it, or binds it lazily: react-starter-kit `icon: Icon` then `<Icon>` imports nothing, umami
            # `<Calendar>` imports lucide's through icons.ts. A member tag (`<Modal.Body`) is left as it was.
            t, end = m.group(0)[1:], m.end()
            # `<Sidebar.Tab` is SidebarTab when Sidebar assigns that member: no site of Sidebar, whose props got
            # Tab, TabTrigger and Header. `<DropdownMenu.Item.Badge` is DropdownMenuItem.Badge for the alias. A member no
            # assignment names stays its root's, read past the member name.
            mem = re.match(r"(\.[A-Za-z_]\w*)+", txt[end:end + 120])
            if mem:
                k = name + re.match(r"\.\w+", mem.group(0)).group(0)
                tgt = MEMBERS.get(k, k if k in names else name)   # `WelcomeScreen.Hints` is a part of its own
                if tgt in names and tgt != name: continue
                end += mem.end()
            if txt.startswith("<", end):   # a type argument
                end = _angle(txt, end, len(txt))
            # a Vue kebab-case tag (<my-card>) is the import of MyCard
            if "-" in t and decl.endswith(".vue"): t = sfc_name(t)
            if other and "." not in t:
                imp = import_of(txt, t)
                if imp is None and not lazy_bound(txt, t):
                    continue
                if imp and origin(path, imp[0], imp[1]) not in (None, os.path.normpath(decl)):
                    continue
                # a .svelte or .vue part is its file: the default import must name that file (two files may share a stem)
                if decl.endswith(SFC) and imp and not (imp[1] == "default" and _spec_is(path, imp[0], decl)):
                    continue
            sites += 1; site_files.add(path)
            # regex path: a line only where an import of the tag's first name really matched
            if os.path.relpath(path) not in imports:
                im = import_of(txt, t.split(".")[0])   # the import that binds the name, not the first that names the word
                if im:
                    imports[os.path.relpath(path)] = im[2]
            attrs, close, spread = parse_open_tag(txt[end:])
            spreads += spread
            # `<Card …>x</Card>`: nested children pass `children`; `<Card …></Card>` and `<Card />` do not
            at = end + close
            if txt.startswith(">", at) and not re.match(r"\s*</", txt[at + 1:]) and not any(a[0] == "children" for a in attrs):
                attrs.append(("children", None, False))
            attrs += snippets(path, txt, at, m.group(0)[1:])
            for pname, val, is_expr in attrs:
                if path.endswith(SFC):   # `:size="'lg'"`, `v-model`, `bind:value`, `on:click` (O1893)
                    a = sfc_attr(path, pname, val, is_expr)
                    if a is None: continue
                    if a == "spread": spreads += 1; continue
                    pname, val, is_expr = a
                # an Astro directive (`client:load`, `transition:name`, `set:html`) tells Astro how to render; it is not a prop
                if path.endswith(".astro") and re.match(r"(client|server|transition|set|is|define):", pname):
                    continue
                rec = props.setdefault(pname, {"count": 0, "values": {}, "exprCount": 0, "patterns": {}, "unknownCount": 0})
                rec["count"] += 1
                if val is not None:
                    rec["values"][val] = rec["values"].get(val, 0) + 1
                elif is_expr:
                    # `variant={isFollowing ? "secondary" : "brand-outline"}`: both branches are literals, so
                    # both values are known, not unknown (I44). Anything else stays unknown.
                    tern = re.fullmatch(r"[^?]+\?\s*(\"[^\"]*\"|'[^']*')\s*:\s*(\"[^\"]*\"|'[^']*')", is_expr, re.S) if isinstance(is_expr, str) else None
                    if tern:
                        for lit in (tern.group(1)[1:-1], tern.group(2)[1:-1]):
                            rec["values"][lit] = rec["values"].get(lit, 0) + 1
                    else:
                        rec["exprCount"] += 1
                        rec["unknownCount"] += 1
                # bare boolean prop → counted, no value
    site_files |= rx_vfiles
    if sites == 0 and not vuses and not rx_vfiles and not shadow:
        continue
    # declared-but-unused: a prop of the part's own props type that no call site passes; a union value never used.
    # With the tree the props type is known (declaredProps), so a union in another `*Props` type of the file (a
    # context's `state: "expanded" | "collapsed"`) is not this part's prop. A {...spread} at a call site, or a use as
    # a value (`component: Page`, rendered elsewhere as `<Component {...props} />`), can pass any prop: a prop no site
    # names is then unknown, not unused (declaredButUnknown).
    own = declared_props(name, decl) if not shadow else (PARTS.get(os.path.normpath(decl), {}).get(name) or {}).get("props")
    unions = declared_unions(decl, sfc_props(decl)["types"]) if decl.endswith(SFC) else declared_unions(decl)
    if own is not None:
        unions = {p: v for p, v in unions.items() if p in own}
    # A spread passes only names some file writes: a prop no app file but the part's own names cannot be in the
    # spread object, so it stays unused (umami Chart updateMode, spread by PieChart and BubbleChart). A use as a value
    # stays unknown: a library that renders the part passes names the app never writes.
    # limit: a spread object built outside the scan roots, or by a library (a render prop's argument), can hold a
    # name no app file writes; such a prop is then called unused.
    # The props type not read (own None): a union is any `*Props` type of the file, so it may be another part's
    # (mastodon menu/index.tsx MenuTriggerText typed `ComponentPropsWithRef<'a'>` got MenuListContextProps' `role` and
    # MenuProps' `type`). Such a prop or value is not judged: unknown, never unused.
    # A member the part destructures as its default (`type = 'actions'`, Menu) is used when no site passes the prop.
    # An .astro file is one part, and its `interface Props` is that part's: still judged.
    unread = own is None and not decl.endswith(".astro")
    defaults = sfc_props(decl)["defaults"] if decl.endswith(SFC) else destructured_defaults(local_of.get(name, name), FILES_N.get(os.path.normpath(decl)))
    declared_unused, declared_unknown, story_only = [], [], []
    story = STORY.get(key, {"props": {}, "files": set()})
    for p in sorted(set(unions) | set(own or {})):
        vals = unions.get(p, set())
        if p not in props:
            (story_only if p in story["props"] else declared_unknown if unread or vuses or rx_vfiles or (spreads > 0 and named_elsewhere(p, decl)) else declared_unused).append(p)
        elif not vals:
            continue
        elif props[p].get("exprCount", 0) or props[p].get("unknownCount", 0):
            # a call site passes an expression (`status={session.status}`), so which members reach the
            # component is unknown, not unused: on a Rails + Inertia app this dimmed LiveSessionCard status=next and
            # ChatDetailView currentUserType=student/teacher (I44)
            continue
        else:
            used_vals = set(props[p]["values"].keys()) | ({defaults[p]} if p in defaults else set())
            for v in sorted(vals - used_vals):   # a spread may pass another member: unknown (grades.mjs judged it so)
                (story_only if v in story["props"].get(p, {}) else declared_unknown if spreads > 0 or unread else declared_unused).append(f"{p}={v}")
    (local_usage if shadow else usage)[key] = {
        **({"name": name, "file": decl, "line": (PARTS.get(os.path.normpath(decl), {}).get(name) or {}).get("line")} if shadow else {}),
        "callSites": sites,
        # uses as a value (a route table, a renderer map, `cond ? A : B`), with no tag and no props to read
        # None: not measured. Only the TypeScript tree reads value uses; the regex and oxc paths wrote 0, a
        # measured zero, for umami PerformancePage (`performance: PerformancePage` in SharePage.tsx)
        "valueUses": len(vuses) if "values" in ast else None,
        "files": sorted(os.path.relpath(f) for f in site_files),
        "props": props,
        "spreads": spreads,
        "declaredButUnused": sorted(declared_unused),
        "declaredButUnknown": declared_unknown,
        # passed by a story or a test only: used, but not by the app; storyFiles are the files read
        "declaredStoryOnly": story_only,
        "storyFiles": sorted(story["files"]),
        # an installed library part (file_scope.kind_of: a ui/ folder beside components.json), as the components fact counts it
        "vendored": file_scope.kind_of(os.path.relpath(decl)) == "vendor",
        "imports": dict(sorted(imports.items())),
        # prop -> the line of its name in the part's own props type (parse.mjs); None: not measured (the regex
        # path, or a props type this file does not write)
        "declaredProps": own,
    }

# ── 3. per-page rollup: which real components each page renders ──
# Which files are PAGES (I39). `.storybook/workbench.json` `pages: ["app/frontend/pages"]` names the page
# dirs outright. Without it a path segment `pages`, `routes` or `views` makes a page, and `app` only for a
# Next.js app-router `page.tsx`: `app` alone made every file of a Rails app a page — one such app got 192
# "pages" for its 47 page files (140 component files and 5 layouts among them).
def _page_dirs():
    cfg = file_scope.workbench(".").get("pages")
    return [os.path.normpath(d) for d in cfg if isinstance(d, str)] if isinstance(cfg, list) and cfg else None
PAGE_DIR_LIST = _page_dirs()
def is_page_file(path):
    p = os.path.normpath(path)
    if PAGE_DIR_LIST is not None:
        return any(p == d or p.startswith(d + os.sep) for d in PAGE_DIR_LIST)
    segs = p.split(os.sep)
    # a `_` folder under pages/ is no route (Astro, Next private folders), as build-component-pages.py is_page_file
    if "pages" in segs[:-1] and any(x.startswith("_") for x in segs[segs.index("pages") + 1:-1]):
        return False
    if set(segs[:-1]) & {"pages", "routes", "views"}:
        return True
    return "app" in segs[:-1] and os.path.splitext(segs[-1])[0] == "page"
# A page directory is a path SEGMENT, not a substring. This tested `"/app/" in path`, so the root
# `app` gave `app/lab/page.tsx` — no leading slash, no match, 0 pages — while `./app` gave 5 on the
# same tree, and no single root could produce the rollup for a sibling layout at all. Splitting on
# the separator asks the question these names mean.
pages = {}
for path, txt in files.items():
    if not is_page_file(path):
        continue
    if path in ast["files"]:
        rendered = sorted({_owner(s["name"]) for s in ast["files"][path] if not s["external"] and not s.get("bound")} & set(names))
    else:
        rendered = sorted({_owner(t) for t in re.findall(r"<([A-Z][\w.]*)(?=[\s/>])", REGEX_TXT[path])} & set(names))
    if rendered:
        pages[os.path.relpath(path)] = rendered

# Which code this report measured. No git, or no commit yet: None.
# `dirty` leaves .storybook/ out, because the reports themselves are written there.
# The repo is untrusted: file_scope.git_state runs git with no global config, no fsmonitor, no hooks, no filter.
commit, dirty, git_limits = file_scope.git_state(".")
SFC_FILES = sorted({os.path.relpath(f) for f in names.values() if f.endswith(SFC)})
SFC_UNREAD = [f for f in SFC_FILES if sfc_props(f)["props"] is None]
report = {
    "components": usage,
    # export name → the file that declares it (not a barrel that re-exports it): the graph keys files by it
    "declared": {n: os.path.relpath(f) for n, f in sorted(names.items())},
    # export name -> the line that declares it in that file; a name whose line was not found is not here
    "declaredAt": {n: l for n, l in ((n, def_line(n, f)) for n, f in sorted(names.items())) if l},
    "pages": pages,
    # `file#Name` -> the same record as `components`, plus name, file and line: a part a second file declares again
    "localParts": dict(sorted(local_usage.items())),
    "classes": ast.get("classes") if parsed else None,
    # tag -> the kit parts with that root, the uses outside the kit, the count per file and each use's line per file
    "rawTags": raw_tags,
    "meta": {
        "generatedAt": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
        "commit": commit,
        "dirty": dirty,
        "limits": [
            "A {...spread} and a dynamic prop value are counted, not resolved.",
            "declaredButUnknown: a declared prop no call site names, while a call site has a {...spread} and another app file writes the prop's name, or the part is used as a value (valueUses): it may be passed, so it is not called unused. A prop behind a spread whose name no other app file writes is unused.",
        ] + (["%d parts are .svelte or .vue files, read as text: a part is its file, named by the file in PascalCase; a use is a `<Name` tag in a file whose default import names that file, or an import() or a default import of that file in a .js/.ts module. Their declared props are read from the <script> text (Svelte `$props()` destructuring and `export let`; Vue `defineProps` and the `props:` option); a call site's `:prop`, `v-model`, `bind:prop` and `{prop}` pass that prop, and an event or a directive passes none." % len(SFC_FILES)] if SFC_FILES else []) + (["props not measured for %d of %d .svelte/.vue parts: their props are declared in a form not read (`let props = $props()`, `defineProps(imported)`, or a props type from another file), so none of their props is unused: %s." % (len(SFC_UNREAD), len(SFC_FILES), ", ".join(SFC_UNREAD[:5]))] if SFC_UNREAD else []) + (["A file-local (not exported) component and a use as a value (valueUses) are read only from the syntax tree. The regex path adds to files only a file that imports the part (or import()s a module that leads to it) and names it as a value; valueUses stays not measured there."] if not parsed or unparsed else []) + (
            ["%d components are declared in more than one file: each later file's own part is under localParts (file#Name) with the uses in that file that import no part of that name and the uses whose import names that file; any other use goes to the first file's part, by name." % local_clash] if local_clash else []) + ([
            "rawTags: div and span roots make no rule, a tag in a story or a test is not counted, and a native tag that is the `render={<button />}` target of a component is not counted.",
        ] + (["rawTags: %d file(s) are Storybook helpers, not app code (only .mdx docs import them, or they sit in a storybook/ folder that only stories, tests and docs import), so their tags are not counted: %s." % (len(helpers), ", ".join(helpers[:5]))] if helpers else []) + KIT_LIMITS + ([] if raw_tags is not None else ["rawTags is not measured: profile.kit names only packages, and which tags their parts draw is not in the project source."] if KIT else
            ["rawTags is not measured: profile.kit is not measured and no ui/ folder holds a part with a native root. A domain folder counts only when the project profile names it (profile.kit) (Q18)."]) + (["states, classes and rawTags read the %d parsed files (.tsx/.jsx, and .astro read with the project's Astro compiler); %d other files (.astro with no compiler, or a file that does not parse) are not in them." % (len(ast["files"]), unparsed)] if unparsed else [])
          if parsed else ["states, classes and rawTags are not measured: no .tsx or .jsx file was parsed, and no .astro file was read with the project's Astro compiler (%d files were read by regex)." % unparsed] if ast["parser"]
          else ["The regex path ran (parser is null), so states and rawTags were not judged."]) + (["classes are not measured: the oxc-parser path does not read class strings."] if parsed and ast.get("classes") is None else []) + list(ast.get("limits") or []) + PROFILE_LIMITS + git_limits,
        "roots": list(roots),
        "componentsScanned": len(names),
        # parts read from .svelte or .vue files: named by the file, used by a tag with an import of that file
        "sfcParts": len(SFC_FILES),
        # of those, the parts whose declared props were not read (a form sfc_props does not read): props not measured for them
        "sfcPropsUnread": len(SFC_UNREAD),
        "componentsUsed": len(usage),
        "parser": ast["parser"],
        # the project's Astro compiler that read the .astro templates (parse.mjs loadAstro); None: regex, or no .astro
        "astroCompiler": ast.get("astro"),
        "states": states if parsed else None,
        "note": "static call-site analysis; parser null means the regex path ran and states were not judged, because the project is not trusted (design-check.sh --trust) or has no typescript; a pattern or unknown value is counted, not resolved",
    },
}
# Do not replace a populated ledger with an empty one UNLESS asked. The multi-root defect above
# wrote 0 components over 116 and exited 0, so the Usage sections went blank with nothing to read.
# An empty result is sometimes the truth — the last call site really was deleted — and this script
# cannot tell that from a mis-aimed scan: the `mcp/` run that caused this registered 23 components
# and used 0, so neither the file count nor `componentsScanned` separates the two. So it stops and
# names the flag rather than guessing, and `--allow-empty` writes the empty ledger deliberately.
if not usage and os.path.isfile(out_path) and os.environ.get("SB_ALLOW_EMPTY") != "1":
    try: prior = len(json.load(open(out_path)).get("components", {}))
    except Exception: prior = 0
    if prior:
        print("STOPPED: 0 used components found, but %s already records %d." % (out_path, prior),
              file=sys.stderr)
        print("         Scan roots were: %s" % ", ".join(roots), file=sys.stderr)
        print("         If every call site really is gone, re-run with --allow-empty to write it.",
              file=sys.stderr)
        print("         Otherwise the roots are wrong: the ledger is unchanged.", file=sys.stderr)
        sys.exit(3)

# The repo can commit a symlink at the output or at a fixed temp name: refuse a non-regular output, write a
# random temp name with an exclusive create (mkstemp), then rename it over the output.
import tempfile
os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
# a relative output sits in the project (the cwd): its real folder must stay there, so a symlinked .storybook cannot
# send the write elsewhere (the same rule as writeSafe's `within`); an absolute --out is the person's own choice
_d, _cwd = os.path.realpath(os.path.dirname(out_path) or "."), os.path.realpath(".")
if not os.path.isabs(out_path) and _d != _cwd and not _d.startswith(_cwd + os.sep):
    sys.exit(f"refused: {os.path.dirname(out_path)} leaves the project through a symlink")
if os.path.lexists(out_path) and (os.path.islink(out_path) or not os.path.isfile(out_path)):
    sys.exit(f"refused: {out_path} is a symlink or not a regular file")
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(out_path) or ".", prefix=".component-usage.", suffix=".tmp")
with os.fdopen(fd, "w") as f:
    json.dump(report, f, indent=2)
os.replace(tmp, out_path)

# human summary
if not ast["parser"]:
    print("No syntax tree: this project is not trusted or has no typescript, so the regex path ran. To trust it: design-check.sh --trust")
used = sorted(usage.items(), key=lambda kv: -kv[1]["callSites"])
print("")
print("✓ Wrote %s — %d component(s) used across %d page(s) in %s"
      % (out_path, len(usage), len(pages), ", ".join(roots)))
for n, u in used[:8]:
    parts = []
    for p, d in list(u["props"].items())[:3]:
        if d["values"]:
            vs = "/".join("%s×%d" % (v, c) for v, c in d["values"].items())
        else:
            vs = "%d×expr" % d["exprCount"]
        parts.append("%s=%s" % (p, vs))
    unused = (" · unused: " + ", ".join(u["declaredButUnused"])) if u["declaredButUnused"] else ""
    print("  %s: %d call site(s) — %s%s" % (n, u["callSites"], ", ".join(parts), unused))
PYEOF
