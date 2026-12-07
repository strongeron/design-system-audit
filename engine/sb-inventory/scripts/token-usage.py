#!/usr/bin/env python3
"""token-usage.py — the single source of truth for design-token usage.

Scans a React+Vite project's real source and classifies every DECLARED custom
property (`--foo: …` in a CSS file) as used or orphan, with an accurate
reference count and the files where it's consumed. Three consumption signals,
because a Tailwind v4 @theme token is rarely referenced via a literal var():

  1. var(--token)            — inline styles, CSS rules, custom @utility bodies, aliasing.
  2. Tailwind color utility  — `--color-<name>` consumed as `bg-/text-/border-/…-<name>`.
  3. custom @utility class    — `@utility <name> { … var(--token) … }` consumed as `<name>`.

This replaces three divergent scanners (sb-inventory `tw_theme_used`, sb-health
`unused-token`, the demo's `swatches.tokenUsage`) with one rule. sb-inventory
writes the result to project-inventory.json (`tokens.map`); sb-health reads the
orphans from there instead of re-scanning.

Usage:
  token-usage.py [SCAN_PATH ...]            # prints JSON {tokens:[…], summary:{…}} to stdout
Defaults SCAN_PATH to ./src then ./app/frontend.
"""
import sys, os, re, json, glob

# file_scope.py sits beside this script in an export, and in shared/scripts in the source tree (as for inventory-project.sh)
_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [_HERE, os.path.join(_HERE, "..", "..", "..", "shared", "scripts")]
import file_scope
import tailwind_defaults
try:
    import contrast_pairs  # absent in a build without contrast (design-system-audit 0.1)
except ImportError:
    contrast_pairs = None

not_tokens = set()  # names collect() left out: every declaration is a reset or a run-time value
reset_names = set()  # the part of not_tokens with at least one reset declaration; the rest are run-time names

SCAN_PATHS = [p for p in sys.argv[1:] if os.path.isdir(p)] or \
             [p for p in ("src", "app/frontend") if os.path.isdir(p)]

# The folder every read must stay in: the project (the cwd), or, when a scan root lies outside it (the script called with
# an absolute path from elsewhere), the nearest folder that holds every scan root. A link out of that folder is still refused.
def _project_root():
    # widen only for a scan root given on the command line as an absolute path that is not itself a link (commit review):
    # a committed `src` link out of the project keeps the cwd as the root, so its files stay refused
    cwd = os.path.realpath(".")
    reals = [os.path.realpath(p) for p in SCAN_PATHS]
    if all(r == cwd or r.startswith(cwd + os.sep) for r in reals): return "."
    if not all(os.path.isabs(p) and not os.path.islink(p) for p in SCAN_PATHS): return "."
    common = os.path.commonpath(reals)
    if len(reals) == 1 and os.path.basename(common) in ("src", "app", "styles"): common = os.path.dirname(common)
    return "." if common in ("/", os.path.realpath(os.path.expanduser("~"))) else common
ROOT = _project_root()
# Every scan root is in a docs site: the run is scoped to the site, so its own theme is the one measured.
DOCS_RUN = all(file_scope.docs_site(ROOT, os.path.relpath(p, ROOT)) is not None for p in SCAN_PATHS)

# Tailwind v4 @theme namespace → the utility prefixes that consume a token in that namespace.
# Each token is matched ONLY against its own namespace's utilities, so scale tokens that share a
# suffix (--radius-md vs --shadow-md) can't cross-contaminate each other's counts.
TW_COLOR_PREFIXES = ("bg|text|border|ring|fill|stroke|from|via|to|outline|"
                     "divide|decoration|accent|caret|placeholder|shadow")
NS_PREFIXES = {
    "color":     TW_COLOR_PREFIXES,
    "radius":    r"rounded(?:-[a-z]{1,2})?",
    "shadow":    r"shadow|inset-shadow|drop-shadow",
    "text":      r"text",                       # --text-sm  → text-sm  (font-size scale)
    "font":      r"font",                       # --font-sans → font-sans (family)
    "leading":   r"leading",
    "tracking":  r"tracking",
    "blur":      r"blur|backdrop-blur",
    "aspect":    r"aspect",
    "container": r"container|max-w|min-w|w",
    "ease":      r"ease",
    "duration":  r"duration",
    "animate":   r"animate",
    "spacing":   (r"p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|space-[xy]|w|h|size|"
                  r"min-[wh]|max-[wh]|inset(?:-[xy])?|top|right|bottom|left|start|end|basis|"
                  r"translate-[xy]|scroll-[pm][xytrbl]?"),
}
THEME_NAMESPACES = tuple(NS_PREFIXES)

EXCLUDED_DIRS = {"node_modules", "dist", "build", "storybook-static",
                 ".next", ".git", ".turbo"}

# .astro, .svelte and .vue: a <style> block plus a template, read as text (slowreader read 78 of its 113 "orphan"
# tokens in .svelte files, which this list did not hold)
SFC_EXT = (".astro", ".svelte", ".vue")
CODE_EXT = (".tsx", ".jsx", ".ts", ".js", ".cjs", ".mjs", ".html", ".css", ".scss") + SFC_EXT
UTIL_EXT = (".tsx", ".jsx", ".ts", ".js", ".html") + SFC_EXT  # where class names live (not CSS)
JS_EXT = (".ts", ".tsx", ".js", ".jsx", ".cjs", ".mjs")
# Files read for uses only: they declare no token. A .scss sheet declares only what scss_declarations reads as text
# (O1942); its $variables, #{} and loops are not run (limit; upgrade: compile with Sass).
# And a code file outside the scan roots that a scanned file imports (READ_ONLY, filled by _read_all).
READ_ONLY = set()


def _workspace_packages():
    """{package name: folder} for package.json files one or two folders below the current folder (packages/*, apps/*)."""
    pkgs = {}
    for pj in glob.glob("*/package.json") + glob.glob("*/*/package.json"):
        if "node_modules" in pj:
            continue
        try:
            name = file_scope._json(pj, ROOT).get("name")  # a link to /dev/zero is not read
        except AttributeError:
            continue
        if name:
            pkgs[name] = os.path.dirname(pj)
    return pkgs


def _resolve_js(base):
    """The file an import of `base` (a path with no or a JS extension) loads, or None."""
    for cand in (base, *(base + e for e in JS_EXT), *(os.path.join(base, "index" + e) for e in JS_EXT)):
        if os.path.isfile(cand):
            return os.path.normpath(cand)
    return None


def _imported_outside(files):
    """Code files outside the scan roots that a scanned code file imports or requires: a relative path that leaves
    the roots, or a workspace package (`@linkwarden/lib/readerViewStyles`, `require('@documenso/tailwind-config')`).
    Their var() reads are uses (linkwarden readerViewStyles.ts reads --rv-mark-bg).
    limit: one hop, and a package entry is its main field or index.*; `exports` maps and tsconfig paths are not read."""
    pkgs, found = None, set()
    spec_rx = re.compile(r"""(?:\bfrom\s+|\brequire\(\s*|\bimport\(\s*)["']([^"'\s]+)["']""")
    for p, code in files.items():
        if not p.endswith(JS_EXT):
            continue
        for spec in {m.group(1) for m in spec_rx.finditer(code)}:
            if spec.startswith("."):
                hit = _resolve_js(os.path.join(os.path.dirname(p), spec))
            else:
                if pkgs is None:
                    pkgs = _workspace_packages()
                parts = spec.split("/")
                name = "/".join(parts[:2]) if spec.startswith("@") else parts[0]
                if name not in pkgs:
                    continue
                d, sub = pkgs[name], spec[len(name) + 1:]
                if sub:
                    hit = _resolve_js(os.path.join(d, sub))
                else:
                    try:
                        main = file_scope._json(os.path.join(d, "package.json"), ROOT).get("main") or "index"
                    except AttributeError:
                        main = "index"
                    hit = _resolve_js(os.path.join(d, main))
            if hit and not hit.startswith("..") and "node_modules" not in hit:
                found.add(hit)
    return found


def _read_all():
    files = {}
    for root in SCAN_PATHS:
        for dirpath, dirs, names in os.walk(root):
            # Prune by directory NAME, in place, so os.walk never descends. The old check was a
            # substring test on dirpath for node_modules and /.git only, which let `dist/` through:
            # measured on design-harness-app, `token-usage.py .` read the built dist/assets CSS and
            # moved 6 tokens out of the under-extraction suspect list. It cannot invent an orphan
            # (extra files only add references) but it CAN hide one, so build output is pruned too.
            # Same list as inventory-project.sh's EXCLUDE_DIRS and sb-health's.
            # `coverage/` is a test report only at the top, as in file_scope.py: astro6 src/pages/admin/coverage/ is a page.
            dirs[:] = [d for d in dirs if d not in EXCLUDED_DIRS
                       and not (d == "coverage" and os.path.normpath(dirpath) == ".")]
            for n in names:
                if n.endswith(CODE_EXT) and ".stories." not in n:
                    p = os.path.join(dirpath, n)
                    # a linked source file (to /dev/zero, or out of the project) is not read
                    if file_scope.readable(p, ROOT): files[p] = file_scope.read_safe(p, ROOT)
    # A sheet outside the scan roots that the app loads: `<link href="/css/x.css">` (served from public/) or
    # `import "../styles/x.css"`. Its tokens are the app's tokens (adonis public/css/landing-page/index.css).
    # (O1942) also a .scss sheet, and the sheets a loaded .scss @imports or @uses in turn (hoppscotch src/index.ts →
    # assets/themes/themes.scss → base-themes.scss); a Sass import may leave out the extension and the partial's `_`.
    # limit: a .css sheet that another sheet @imports from outside is not read.
    seen = {os.path.normpath(p) for p in files}
    todo = list(files)
    while todo:
        p = todo.pop(0)
        code, sass = files[p], p.endswith(".scss")
        for m in re.finditer(r"""(?:href=|import\s+|@(?:import|use|forward)\s+(?:url\()?)["']([^"'\s]+)["']""", code):
            ref = m.group(1)
            if not ref.endswith((".css", ".scss")) and not (sass and not ref.startswith(("http:", "https:")) and "." not in os.path.basename(ref)):
                continue
            if ref.startswith("/"):
                cands = (os.path.join("public", ref.lstrip("/")), ref.lstrip("/"))
            else:
                base = os.path.normpath(os.path.join(os.path.dirname(p), ref))
                cands = (base,) if ref.endswith((".css", ".scss")) else (base + ".scss", os.path.join(os.path.dirname(base), "_" + os.path.basename(base) + ".scss"))
            for cand in cands:
                if os.path.isfile(cand) and not cand.startswith(".."):
                    if cand in seen:
                        break
                    seen.add(cand)
                    if file_scope.readable(cand, ROOT):
                        files[cand] = file_scope.read_safe(cand, ROOT)
                        if cand.endswith(".scss"):
                            todo.append(cand)
                    break
    for p in sorted(_imported_outside(files) - seen):
        try:
            if not file_scope.readable(p, ROOT): continue
            files[p] = file_scope.read_safe(p, ROOT)
            READ_ONLY.add(p)
        except OSError:
            pass
    return files


def _blank(text):
    return re.sub(r"[^\n]", " ", text)


def without_comments(path, code):
    """The code with its comments blanked (newlines kept, so lines still map): a token named in a comment
    (`/* This held padding: var(--showcase-pad) */`) is no use. CSS has only /* */; `//` after a `:` or a quote is a URL."""
    pats = [r"/\*.*?\*/"] + ([] if path.endswith(".css") else [r'''(?<![:"'`])//[^\n]*''']) \
        + ([r"<!--.*?-->"] if path.endswith((".html",) + SFC_EXT) else [])
    return re.sub("|".join(pats), lambda m: _blank(m.group(0)), code, flags=re.S)


def without_prose_spans(code):
    """Code spans quoted in a string blanked: "A specimen setting `[--card-spacing:…]`" and the escaped
    \\`text-[17px]\\` of a template are prose that names a token or a class, not a declaration or a use."""
    code = re.sub(r"\\`[^`\n]*?\\`", lambda m: _blank(m.group(0)), code)
    return re.sub(r""""[^"\n]*"|'[^'\n]*'""", lambda m: re.sub(r"`[^`]*`", lambda n: _blank(n.group(0)), m.group(0)), code)


def _is_theme_file(path):
    # token DECLARATION files — counted for declarations, excluded from "usage" counts
    base = os.path.basename(path)
    return bool(re.search(r"theme(\.[a-z]+)?\.css$", base)) or base in ("tokens.css", "index.css")


# Selectors / @media text that mark a dark-theme block. Same defaults and matching rules as
# sb-figma's css-tokens.mjs (DEFAULT_DARK, darkMatcher, themeOf); a project overrides them in
# .storybook/workbench.json → figma.darkSelectors.
DEFAULT_DARK = [".dark", "[data-theme=dark]", "[data-mode=dark]", "prefers-color-scheme: dark"]


def _dark_selectors():
    return (file_scope.workbench().get("figma") or {}).get("darkSelectors") or DEFAULT_DARK


def _norm_sel(s):
    return re.sub(r"[\"'\s]", "", s).lower()


def _theme_of(prelude, keys):
    """'light', 'dark' or 'both' (`:root, .dark { … }` feeds both) for one block prelude."""
    def is_dark(text):
        p = _norm_sel(text)
        # a class selector must end there: `.dark` matches `.dark .x`, not `.darker`
        return any(re.search(re.escape(k) + r"(?![\w-])", p) for k in keys)
    if prelude.lower().startswith("@media"):
        return "dark" if is_dark(prelude) else "light"
    parts = re.sub(r":not\([^)]*\)", "", prelude, flags=re.I).split(",")
    dark = sum(1 for part in parts if is_dark(part))
    return "light" if dark == 0 else "dark" if dark == len(parts) else "both"


_DECL_RE = re.compile(r"(--[a-z][a-z0-9-]*)\s*:\s*([^;{}]+?)\s*(?:;|$)", re.S)


def css_declarations(code, keys):
    """Every custom-property declaration in one CSS file, in source order, as
    (token, value, line, scope, selector). `scope` is the theme the enclosing blocks put it in;
    `selector` is the innermost block prelude (`@theme`, `:root`, `.dark`, …)."""
    # blank comments out but keep their newlines, so offsets still map to the right line
    code = re.sub(r"/\*.*?\*/", lambda m: re.sub(r"[^\n]", " ", m.group(0)), code, flags=re.S)
    out, stack, start = [], [], 0

    def take(text, offset):
        if not stack:
            return
        themes = [t for t, _ in stack]
        scope = "dark" if "dark" in themes else "both" if "both" in themes else "light"
        for m in _DECL_RE.finditer(text):
            line = code.count("\n", 0, offset + m.start(1)) + 1
            out.append((m.group(1), " ".join(m.group(2).split()), line, scope, stack[-1][1]))

    for i, ch in enumerate(code):
        if ch not in "{}":
            continue
        chunk = code[start:i]
        if ch == "{":
            cut = chunk.rfind(";") + 1  # declarations of the enclosing block before this nested one
            take(chunk[:cut], start)
            prelude = " ".join(chunk[cut:].split())
            stack.append((_theme_of(prelude, keys), prelude))
        else:
            take(chunk, start)
            if stack:
                stack.pop()
        start = i + 1
    return out


# (O1942) a Sass block whose body text cannot be read exactly: a loop, a condition or a function
_SASS_CONTROL = re.compile(r"@(?:each|for|if|else|while|function)\b")
# a theme root: :root, html, body or :host, with only theme classes or data attributes on it (.dark, .light, .theme-x,
# .x-theme, [data-theme=x]); a Sass `&` joins one to its parent. A component class (.dp__theme_dark, .table) is none.
_THEME_ROOT = re.compile(r"^&?(?::root|html|body|:host)?(?:\.(?:dark|light|theme-[\w-]+|[\w-]+-theme)|\[data-[\w-]+(?:[~|^$*]?=[^\]]*)?\])*$")


def _theme_scope(prelude):
    """A block that sets theme tokens: every selector in it a theme root, or an at-rule (@media, @supports, @layer)."""
    if prelude.startswith(("@media", "@supports", "@layer")):
        return True
    parts = [re.sub(r"\s+", "", x) for x in prelude.split(",")]
    return all(x and _THEME_ROOT.match(x) for x in parts)
_INCLUDE = re.compile(r"@include\s+([\w-]+)\s*([(;]|$)")


def scss_declarations(sheets, keys):
    """(O1942) The custom-property declarations of .scss sheets, read as text (no Sass run), as
    [(file, token, value, line, scope, selector)]. A declaration in a plain block reads as in CSS (nesting kept on the
    block stack). One in a `@mixin name { }` with no parameters is declared where each `@include name;` puts it, with
    that block's theme: hoppscotch `:root.light { @include light-theme; }` declares --primary-color in light.
    Only theme blocks count (_theme_scope): a .scss sheet that sets a library's or a component's names on its class
    (`.dp__theme_dark { --dp-danger-color }`, `.dark .table { --bs-table-accent-bg }`) declares no project token.
    Left out, since text gives no exact value: a declaration in @each, @for, @if, @else, @while or @function; in a mixin
    with parameters or one included with arguments; a value with a $variable or #{…}; a mixin no read sheet includes."""
    events, mixins, bad = [], {}, set()

    def themed(stack):
        themes = [_theme_of(pre, keys) for pre in stack]
        return "dark" if "dark" in themes else "both" if "both" in themes else "light"

    for p in sorted(sheets):
        code = re.sub(r"/\*.*?\*/", lambda m: _blank(m.group(0)), sheets[p], flags=re.S)
        code = re.sub(r"""(?<![:"'`\w(])//[^\n]*""", lambda m: _blank(m.group(0)), code)  # not url(//cdn…)
        stack, start = [], 0

        def take(text, offset):
            mix = next((i for i, pre in enumerate(stack) if pre.startswith("@mixin")), None)
            control = any(_SASS_CONTROL.match(pre) for pre in stack)
            if mix is not None:
                head = re.match(r"@mixin\s+([\w-]+)\s*(\()?", stack[mix])
                name, params = (head.group(1), bool(head.group(2))) if head else (None, True)
                sink = None if params or control or not name else mixins.setdefault(name, [])
                inner = stack[mix + 1:]
            else:
                sink, inner = (None if control else events), list(stack)
            items = []
            for m in _DECL_RE.finditer(text):
                tok, value = m.group(1), " ".join(m.group(2).split())
                if sink is None or "$" in value or "#{" in value:
                    continue
                items.append((m.start(1), ("decl", p, tok, value, code.count("\n", 0, offset + m.start(1)) + 1, inner)))
            for m in _INCLUDE.finditer(text):
                if m.group(2) == "(":
                    bad.add(m.group(1))
                elif sink is not None:
                    items.append((m.start(), ("include", m.group(1), inner)))
            if sink is not None:
                sink.extend(x for _, x in sorted(items, key=lambda t: t[0]))

        for i, ch in enumerate(code):
            if ch not in "{}":
                continue
            chunk = code[start:i]
            if ch == "{":
                cut = chunk.rfind(";") + 1
                take(chunk[:cut], start)
                stack.append(" ".join(chunk[cut:].split()))
            else:
                take(chunk, start)
                if stack:
                    stack.pop()
            start = i + 1

    out = []
    # a mixin that includes another one many times grows as fan-out ** depth, so every item read counts against one
    # budget, and a mixin already open in this include chain is not opened again (a cycle). ponytail: past the budget
    # the rest is skipped and not said in the facts; upgrade: add a limit line through the tokens summary.
    budget = [20000]

    def expand(items, outer, depth, chain=()):
        for it in items:
            budget[0] -= 1
            if budget[0] < 0:
                return
            if it[0] == "decl":
                _, p, tok, value, line, inner = it
                st = outer + inner
                if st and all(_theme_scope(x) for x in st):
                    out.append((p, tok, value, line, themed(st), st[-1]))
            elif it[1] in mixins and it[1] not in bad and it[1] not in chain and depth < 8:
                expand(mixins[it[1]], outer + it[2], depth + 1, chain + (it[1],))

    expand(events, [], 0)
    return out


_JS_LITERAL = re.compile(r"""(["'])([^"'\n]*)\1\s*(?=[,}\n)]|$)|(-?[\d.]+)\s*(?=[,}\n)]|$)""")
# CSS text: up to `;`, `}`, a quote or the line end, with ${…} and nested parens kept whole (color-mix(in oklab, …))
_CSS_VALUE = re.compile(r"""(?:\$\{[^}]*\}|\((?:[^()]|\([^()]*\))*\)|[^;}\n"'`(])*""")
_CSS_IN_JS_TAG = re.compile(r"(?:\bcss|\bkeyframes|\binjectGlobal|\bcreateGlobalStyle|\bstyled(?:\.\w+|\([^)]*\))(?:\.attrs\([^)]*\))?)\s*$")


def _style_value(body, m):
    """(value, selector) for one name set outside a sheet. A style object's value is a JS expression: only a string
    or a number literal is a value; `bgColor` or `transparent ? a : b` is built at run time, so None. CSS text in a
    template (`style={`--d:${i * 22}ms`}`, `lines.push(`  --x: color-mix(in oklab, …);`)`) runs to its `;`. A
    template that is not a style attribute or a CSS-in-JS tag is emitted CSS text, a stylesheet written as a string:
    selector "css-text", so a name in it is judged like a sheet's (used or orphan), not as one a component sets."""
    head, rest = m.group(0)[0], body[m.end():]
    if head in "\"'":
        lit = _JS_LITERAL.match(rest)
        return (lit.group(2) if lit.group(2) is not None else lit.group(3)) if lit else None, "style"
    if head == "[":
        return " ".join(re.match(r"[^\]\n]*", rest).group(0).split()), "style"
    value = " ".join(_CSS_VALUE.match(rest).group(0).split()) or None
    if head == "`" and not _CSS_IN_JS_TAG.search(body[max(0, m.start() - 80):m.start()]):
        return value, "css-text"
    return value, "style"


def _literal_keys(files):
    """{family prefix: set of keys} for a template family whose ${…} is the parameter of a local function that every
    call passes a string literal: `const tokenColor = (token) => ({ color: `var(--agentprism-${token})` })` with
    tokenColor('code-base') and tokenColor('muted-foreground') reads those two names and no other.
    A family with an exported builder, a non-literal call, a bare reference or no call is left out."""
    defs, keys, bad = {}, {}, set()
    for code in files.values():
        for m in re.finditer(r"var\(\s*(--[a-z][a-z0-9-]*-)\$\{\s*(\w+)\s*\}", code):
            fam, param = m.groups()
            fn = None
            for d in re.finditer(r"(?:\b(?:const|let)\s+(\w+)\s*=\s*(?:\(\s*" + param + r"\b|" + param + r"\s*=>)|\bfunction\s+(\w+)\s*\(\s*" + param + r"\b)", code[:m.start()]):
                fn = d.group(1) or d.group(2)
            if not fn or re.search(r"\bexport\s+(?:const|let|function)\s+" + fn + r"\b|\bexport\s*\{[^}]*\b" + fn + r"\b", code):
                bad.add(fam)
                continue
            defs.setdefault(fam, set()).add(fn)
    for fam, names in defs.items():
        for name in names:
            for code in files.values():
                for r in re.finditer(r"(?<![\w$])" + name + r"\b(?:\s*\(\s*(['\"])([a-z0-9-]+)\1\s*\))?", code):
                    before = code[max(0, r.start() - 3):r.start()]
                    if before.endswith(".") and before != "...":
                        continue            # another object's member (`x.tokenColor`), not this function
                    if r.group(2):
                        keys.setdefault(fam, set()).add(r.group(2))
                    elif not re.match(r"\s*=\s*(?:\(|\w+\s*=>)", code[r.end():]) and not re.search(r"\bfunction\s*$", code[:r.start()]):
                        bad.add(fam)        # a call with a non-literal argument, or the function passed by name
    return {fam: ks for fam, ks in keys.items() if fam not in bad}


# A CSS-wide keyword (`--x: initial !important;` in a reset block) sets no design value.
_RESET = re.compile(r"(?:initial|inherit|unset|revert|revert-layer)(?:\s*!important)?", re.I)


def collect(files):
    # 1. declared custom properties, every declaration with its theme scope. `declared` keeps the
    # first light declaration per token (the first dark one when a token has no light value).
    declared = {}       # token -> (file, line, value)
    declarations = {}   # token -> [{scope, selector, value, at}]
    keys = [_norm_sel(s) for s in _dark_selectors()]
    def add(p, tok, value, line, scope, selector):
        # a reset, or a value only known at run time (`"--w": width`, value None), declares no token.
        # limit: such a name is left out whole, not kept as a non-token row. Upgrade: a status for it.
        if value is None or _RESET.fullmatch(value):
            not_tokens.add(tok)
            if value is not None: reset_names.add(tok)
            return
        declarations.setdefault(tok, []).append({"scope": scope, "selector": selector, "value": value,
                                                 "at": f"{os.path.relpath(p)}:{line}"})
        if tok not in declared or (scope != "dark" and declared[tok][3] == "dark"):
            declared[tok] = (p, line, value, scope)
    css_first = sorted(files, key=lambda p: not p.endswith(".css"))  # a sheet's value wins over a style object's
    for p in css_first:
        # a test or story file declares no project token: actual's customThemes.test.ts holds CSS strings
        # (`--color-primary-: #007bff`) that are fixtures, not the app's theme. One rule, file_scope.scope_of.
        # limit: no profile is passed, so a story is found by its name (.stories./.story.), not a main.* glob.
        if file_scope.scope_of(os.path.relpath(p), {}) in ("test", "story") or p in READ_ONLY or p.endswith(".scss"):
            continue  # .scss: read below, all sheets at once (a mixin may be declared in one and included in another)
        # a docs site's theme (Docusaurus --ifm-*, VitePress --vp-*) is not the app's, unless the run is scoped to the
        # site. Its var() reads stay uses.
        if not DOCS_RUN and file_scope.docs_site(ROOT, os.path.relpath(os.path.dirname(p) or ".", ROOT)) is not None:
            continue
        code = files[p]
        if p.endswith(".css"):
            for d in css_declarations(code, keys):
                add(p, *d)
            continue
        # Outside a sheet: an .astro, .svelte or .vue <style> block, and a property a component sets — a style object key
        # ("--sidebar-width": w, Emotion's '--rdg-color': c), a Tailwind arbitrary property ([--cell-size:…]),
        # a style attribute (style={`--char-delay:${d}ms`}). Selector "style" says it is not in a sheet.
        for m in re.finditer(r"<style\b[^>]*>(.*?)</style>", code, re.S) if p.endswith(SFC_EXT) else ():
            pre = code.count("\n", 0, m.start(1))
            for tok, value, line, scope, selector in css_declarations(m.group(1), keys):
                add(p, tok, value, line + pre, scope, selector)
        body = re.sub(r"<style\b[^>]*>.*?</style>", lambda m: re.sub(r"[^\n]", " ", m.group(0)), code, flags=re.S)
        body = without_prose_spans(re.sub(r"/\*.*?\*/|//[^\n]*", lambda m: re.sub(r"[^\n]", " ", m.group(0)), body, flags=re.S))
        for m in re.finditer(r"""(?:["']|\[|style=["'{`]+[^"'`]*?|`[^`]*?(?<=[\s;{`]))(--[a-z][a-z0-9-]*)["']?[ \t]*:[ \t]*""", body):
            value, selector = _style_value(body, m)
            add(p, m.group(1), value, body.count("\n", 0, m.start(1)) + 1, "light", selector)
    sass = {p: files[p] for p in files if p.endswith(".scss") and p not in READ_ONLY
            and file_scope.scope_of(os.path.relpath(p), {}) not in ("test", "story")
            and (DOCS_RUN or file_scope.docs_site(ROOT, os.path.relpath(os.path.dirname(p) or ".", ROOT)) is None)}
    sass_decls = scss_declarations(sass, keys) if sass else []
    for d in sass_decls:
        add(*d)
    declared = {t: v[:3] for t, v in declared.items()}
    not_tokens.difference_update(declared)

    # 2. custom @utility class -> token it wires (e.g. `@utility border-strong { border-color: var(--color-border-strong) }`)
    util_to_token = {}
    for p, code in files.items():
        if not p.endswith(".css"):
            continue
        for m in re.finditer(r"@utility\s+([a-z][a-z0-9-]*)\s*\{([^}]*)\}", code, re.S):
            name, body = m.group(1), m.group(2)
            vm = re.search(r"var\(\s*(--[a-z][a-z0-9-]*)", body)
            if vm:
                util_to_token.setdefault(vm.group(1), []).append(name)
    return declared, declarations, util_to_token


def _use_rx(tok, util_to_token):
    """(regex, needles) for one token's consumption sites: var(--x), w-(--x), its namespace utility, its @utility class."""
    # var(--x), and Tailwind 4's shorthand w-(--x)
    patterns = [r"(?:var|-)\(\s*" + re.escape(tok) + r"(?![\w-])"]
    parts = tok.split("-")  # '--color-error-border' → ['', '', 'color', 'error', 'border']
    ns = parts[2] if len(parts) > 2 and parts[2] in THEME_NAMESPACES else None
    suffix = tok[len("--" + ns + "-"):] if ns else None
    if ns and suffix:
        # consumed as a Tailwind utility for THIS namespace only: <prefix>-<suffix> whole class token.
        # `font-weight: 700` is a CSS property, not the class font-weight (actual: --font-weight read as used)
        patterns.append(r"(?:^|[^\w-])(?:" + NS_PREFIXES[ns] + r")-" + re.escape(suffix) + r"(?![\w-]|\s*:\s*[^:\s])")
    for cls in util_to_token.get(tok, []):
        patterns.append(r"(?:^|[^\w-])" + re.escape(cls) + r"(?![\w-])")
    # 345 tokens by 556 files took 54 s in the regex. Every match holds one of these strings, and `in` is far cheaper.
    return re.compile("|".join(patterns)), ("-" + suffix if suffix else tok, *util_to_token.get(tok, []))


def usage(tok, files, util_to_token, decl_reads=None):
    """Return (count, sorted_files) of real consumption sites for one token."""
    rx, needles = _use_rx(tok, util_to_token)
    reads = (decl_reads or {}).get(tok, {})
    count, hit_files = 0, []
    for p, code in files.items():
        if not any(s in code for s in needles):
            continue
        # The token's own declaration (`--tok: value`) never contains var(--tok) or a utility class,
        # so declaration sites don't inflate the count; @utility bodies legitimately do. A var(--tok) in another
        # token's sheet declaration (`--color-hover: var(--color-blue-400)`, in any scope) is not counted here:
        # main() counts it only when the reading token is used (token_reads).
        n = max(0, len(rx.findall(code)) - reads.get(os.path.relpath(p), 0))
        if n:
            count += n
            hit_files.append(os.path.relpath(p).replace("\\", "/"))
    return count, sorted(set(hit_files))


def _norm_color(v):
    """Normalize a flat color value (rgb/rgba/hex) to a comparable key, or None for
    oklch / color-mix / var() / gradients (not flat-matchable to a primitive)."""
    if not v:
        return None
    v = v.strip().rstrip(";").strip()
    m = re.match(r"rgba?\(([^)]+)\)\s*$", v)
    if m:
        nums = re.findall(r"[\d.]+", m.group(1))
        return "c:" + ",".join(nums)
    m = re.match(r"#([0-9a-fA-F]{3,8})\s*$", v)
    if m:
        h = m.group(1)
        if len(h) in (3, 4):
            h = "".join(c * 2 for c in h)
        return "c:" + ",".join(str(int(h[i:i + 2], 16)) for i in range(0, 6, 2))
    return None


# (O1942) Tailwind's theme("colors.gray.50") in a sheet is a palette colour: hoppscotch's --popover-color: theme("colors.white")
_RE_COLOR_FUNC = re.compile(
    r"""^\s*(#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|hwb|color)\s*\(|theme\(\s*["']colors\.)""", re.I)
# A bare channel triplet: `L C H` (OKLCH) or `H S% L%` (shadcn-HSL), optional `/ alpha`.
# Used by withOklch-style themes where the var holds raw channels and a helper wraps
# oklch()/hsl() around it at use-site (so the value never literally says "oklch"). Units
# like px/rem/em disqualify it (those are scale values, e.g. a shadow `0 1px 2px`).
# The last channel may end in % (`--primary: 222.2 47.4% 11.2%`, shadcn on Tailwind 3).
_RE_COLOR_TRIPLET = re.compile(
    r"^\s*-?[\d.]+%?\s+-?[\d.]+%?\s+-?[\d.]+(?:%|deg)?\s*(?:/\s*[\d.]+%?\s*)?;?\s*$")
# (O1938) an hsl list whose hue carries `deg` (`240deg 5.88% 90%`) or whose channels are comma-separated (`240, 5%, 96%`,
# read as hsl(var(--x))): the H S% L% shape only, so an rgb list (`255, 128, 0`) or a length list stays no colour.
_RE_HSL_LIST = re.compile(
    r"^\s*-?[\d.]+(?:deg)?(?:\s*,\s*|\s+)[\d.]+%(?:\s*,\s*|\s+)[\d.]+%\s*(?:/\s*[\d.]+%?\s*)?;?\s*$")


def value_is_color(v):
    """True when a token VALUE is a color — a CSS color function/hex, or a bare channel
    triplet. Project-agnostic: catches shadcn-style bare role tokens (`--accent: 0.95 0.001
    234`) and chart colors that carry no `color-` namespace or name prefix."""
    if not v:
        return False
    v = v.strip().rstrip(";").strip()
    return bool(_RE_COLOR_FUNC.match(v) or _RE_COLOR_TRIPLET.match(v) or _RE_HSL_LIST.match(v))


def resolve_literal(tok, declared, _seen=None):
    """Follow a `var(--x)` alias chain to the first literal value, so an aliased role token
    (`--primary: var(--payne-blue-600)`) is classified by the primitive it points at, not by
    the opaque `var()` string. Cycle-guarded."""
    if _seen is None:
        _seen = set()
    if tok in _seen or tok not in declared:
        return declared.get(tok, (None, None, None))[2]
    _seen.add(tok)
    v = (declared[tok][2] or "").strip().rstrip(";").strip()
    m = re.match(r"var\(\s*(--[a-z0-9-]+)\s*\)\s*$", v, re.I)
    if m:
        return resolve_literal(m.group(1), declared, _seen)
    return v


def is_primitive_color(tok):
    """A primitive is a raw palette step — `--color-<scale>-<n>`, `--base-*`, or white/black —
    as opposed to a role/semantic token (`--color-foreground`, `--color-border-subtle`)."""
    return bool(re.search(r"\d$", tok)) or tok.startswith("--base-") or tok in ("--color-white", "--color-black")


def utilities_used(tok, files, util_to_token):
    """The Tailwind / custom @utility class names actually present in the code for this token,
    e.g. --color-foreground -> ['text-foreground']. Empty for a var()-only project (no Tailwind),
    which is correct: the wrapper then shows no utility line. Derived from real usage, not authored."""
    parts = tok.split("-")
    ns = parts[2] if len(parts) > 2 and parts[2] in THEME_NAMESPACES else None
    suffix = tok[len("--" + ns + "-"):] if ns else None
    rx = re.compile(r"(?:^|[^\w-])((?:" + NS_PREFIXES[ns] + r")-" + re.escape(suffix) + r")(?![\w-])") if (ns and suffix) else None
    customs = util_to_token.get(tok, [])
    found = set()
    for _p, code in files.items():
        if rx and "-" + suffix in code:
            for m in rx.finditer(code):
                found.add(m.group(1))
        for c in customs:
            if c in code and re.search(r"(?:^|[^\w-])" + re.escape(c) + r"(?![\w-])", code):
                found.add(c)
    return sorted(found)


# Tailwind v4 DEFAULT type scale — the framework's own utilities, used even when the project declares no
# --text-*/--font-* token of its own (the common case: a project themes colors but rides Tailwind's type
# scale). These suffixes are Tailwind's documented defaults — a FRAMEWORK constant, not a project's role
# vocabulary — so matching them surfaces the REAL typographic system in use, the part a declared-token-only
# scan can't see, without guessing. Color `text-<role>` can't collide: only size suffixes live under `text`.
TW_DEFAULT_TYPO = {
    "text":     ("xs", "sm", "base", "lg", "xl", "2xl", "3xl", "4xl", "5xl", "6xl", "7xl", "8xl", "9xl"),
    "font":     ("thin", "extralight", "light", "normal", "medium", "semibold", "bold", "extrabold", "black",
                 "sans", "serif", "mono"),
    "leading":  ("none", "tight", "snug", "normal", "relaxed", "loose", "3", "4", "5", "6", "7", "8", "9", "10"),
    "tracking": ("tighter", "tight", "normal", "wide", "wider", "widest"),
}


# Tailwind's default palette and color keywords: a utility for these works without a project token. main() replaces the
# families with the installed tailwindcss's own (tailwind_defaults.py: 4.2+ adds mauve, mist, olive, taupe); this
# list stands only when no install is read, and the tokens fact says so in a limits line.
TW_DEFAULT_COLORS = ("red orange amber yellow lime green emerald teal cyan sky blue indigo violet purple fuchsia "
                     "pink rose slate gray zinc neutral stone").split()
# every default-palette family needs one of these shades: `bg-red-500` paints, `bg-red` and `bg-red-brand` do not
TW_DEFAULT_SHADES = {"50", "100", "200", "300", "400", "500", "600", "700", "800", "900", "950"}
COLOR_KEYWORDS = {"black", "white", "transparent", "current", "inherit"}
# CSS Color 4's 148 named colours: with TW_DEFAULT_COLORS, the two published lists a palette name is read against
CSS_NAMED_COLORS = set("""aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet
brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod
darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen
darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick
floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred
indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray
lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow
lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive
olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum
powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue
slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke
yellow yellowgreen""".split())
SHADE_WORDS = {"light", "dark", "very", "mid", "pale", "deep"}


def is_palette_named(tok):
    """A colour token's name is a palette name: a word of it (after `--` and
    `color-`) is a CSS named colour or a Tailwind palette family, and it ends in a step or holds only colour and shade
    words (`--harmony-amber-100`, `--navy`, `--dark-gray`). Measured text, not a role judgement: `--chart-1` and
    `--primary` are not palette-named. limit: a custom family word (`--charcoal-300`, `--sand-1`, `--color-brand-500`)
    is on neither list, so it reads as not palette-named; the tokens fact says so in a limits line. Upgrade: a list the
    project names (an approved role policy)."""
    words = tok[2:].removeprefix("color-").split("-")
    palette = CSS_NAMED_COLORS.union(TW_DEFAULT_COLORS)
    if not any(w in palette for w in words):
        return False
    return bool(re.search(r"-\d+$", tok)) or all(w in palette or w in SHADE_WORDS or w.isdigit() for w in words)
# suffixes of non-color utilities that share a color prefix (text-sm, border-2, border-spacing-4, shadow-md, ring-offset-…)
NOT_COLOR_SUFFIX = re.compile(r"^(?:xs|sm|md|lg|xl|\d?xl|base|inner|none|left|right|center|justify|start|end|wrap|"
                              r"nowrap|balance|pretty|ellipsis|clip|solid|dashed|dotted|double|hidden|inset|offset|"
                              r"collapse|separate|spacing|opacity|cover|contain|auto|fixed|local|scroll|repeat|no-repeat|"
                              r"origin|gradient|linear|radial|conic|blend|wavy|underline|overline|line-through|"
                              r"x|y|t|r|b|l|s|e|[xytrblse]-\d+)(?:-|$)")
# whole classes that share a colour prefix and set no colour: tw-animate-css / tailwindcss-animate animation-fill-mode
NOT_COLOR_CLASS = re.compile(r"^fill-mode-(?:none|forwards|backwards|both)$")
# the Tailwind config theme keys (read as text) whose names a colour prefix also takes: `fontSize: { "mono-sm": … }`
# makes `text-mono-sm` a font size, not a colour
CONFIG_OTHER_KEYS = {"text": "fontSize", "border": "borderWidth", "shadow": "boxShadow", "ring": "ringWidth",
                     "outline": "outlineWidth", "stroke": "strokeWidth", "decoration": "textDecorationThickness"}
_STRING_RE = re.compile(r'"([^"\n]*)"|\'([^\'\n]*)\'|`([^`]*)`')
# a class string sits after a name with `class` in it (className=, class=, class:list=, :class=, a `className:`
# or `buttonClass =` key or variable) or inside a class helper call (cn, clsx, cva, tv, …, as in parse.mjs HELPERS).
# Any other string is data: `from: "accent-content"`, ["border-color", …], code: "fill-not-allowed", id="bg-prefix".
_CLASS_OPEN = re.compile(r"\b\w*[cC]lass\w*(?::list)?\s*[:=]\s*|\b(?:cn|cx|clsx|classnames|classNames|cva|tv|twMerge|twJoin)\s*(?=\()")


def class_spans(code):
    """The text of each string or bracket group that opens right after a _CLASS_OPEN match.
    limit: brackets are counted and each string is skipped to its next same quote on the line (a template may span
    lines), with no escapes or nested templates; a class kept in a plain variable (`const base = "bg-x"`, then className={base}) is not read. The
    upgrade is the parse.mjs AST walk."""
    for m in _CLASS_OPEN.finditer(code):
        i = start = m.end()
        if i >= len(code) or code[i] not in "\"'`([{":
            continue
        depth = 0
        while i < len(code):
            c = code[i]
            if c in "\"'`":
                j = code.find(c, i + 1)
                if j < 0 or (c != "`" and "\n" in code[i:j]):
                    if not depth:
                        break  # a lone quote opens no class string
                    j = i      # an apostrophe in prose (`don't`), not a string
                i = j
                if not depth:
                    break
            elif c in "([{":
                depth += 1
            elif c in ")]}":
                depth -= 1
                if not depth:
                    break
            i += 1
        yield code[start:i + 1]


_COLOR_CLASS_RE = re.compile(r"^(?:[\w-]+:)*!?(" + TW_COLOR_PREFIXES + r")-([a-z][a-z0-9-]*?)(?:/\d+)?$")


def _no_comments(text):
    """The text with its // and /* */ comments cut, strings kept, in one pass (linear): a comment such as
    `// 2xs: 0.536 * 0.9` after a theme key is not read as the next key (a fontSize scale with comments)."""
    out, i, n, q = [], 0, len(text), None
    while i < n:
        c = text[i]
        if q:
            out.append(c)
            if c == "\\" and i + 1 < n: out.append(text[i + 1]); i += 1
            elif c == q: q = None
        elif c in "'\"`": q = c; out.append(c)
        elif text.startswith("//", i):
            j = text.find("\n", i); i = n if j < 0 else j; continue
        elif text.startswith("/*", i):
            j = text.find("*/", i + 2); i = n if j < 0 else j + 2; out.append(" "); continue
        else: out.append(c)
        i += 1
    return "".join(out)


def tw3_color_names(text, key="colors"):
    """The names a Tailwind config's `colors:` objects (or another theme `key:`, such as fontSize) define, read as text
    (the config is not run):
    `primary: { DEFAULT: '#5A45FF', bright: '…' }, sand: '#f5f0e6'` → primary, primary-bright, sand (a precision
    review: adonis's literal config colours read as unknown classes). limit: a spread or a computed key is not seen."""
    names = set()
    text = _no_comments(text[:1 << 20]); n = len(text)
    key_re = re.compile(r"\s*(?:([A-Za-z0-9_$][\w$-]*)|'([^']*)'|\"([^\"]*)\")\s*:\s*")
    def obj(j, prefix, depth=0):
        # j is just after `{`; returns the index after the matching `}`
        while j < n:
            while j < n and text[j] in " \t\r\n,": j += 1
            if j >= n or text[j] == "}": return j + 1
            if text.startswith("...", j):  # a spread: skip to the next , or }
                while j < n and text[j] not in ",}": j += 1
                continue
            m = key_re.match(text, j)
            if not m:
                j += 1; continue
            key = m.group(1) or m.group(2) or m.group(3); j = m.end()
            name = prefix if key == "DEFAULT" else (f"{prefix}-{key}" if prefix else key)
            if j < n and text[j] == "{" and depth < 4:
                j = obj(j + 1, name, depth + 1)
            else:
                names.add(name)
                d = 0
                while j < n:  # skip the value: up to a , or } at this level, past strings and brackets
                    c = text[j]
                    if c in "'\"`":
                        q = c; j += 1
                        while j < n and text[j] != q: j += 2 if text[j] == "\\" else 1
                    elif c in "([{": d += 1
                    elif c in ")]}":
                        if d == 0: break
                        d -= 1
                    elif c == "," and d == 0: break
                    j += 1
        return j
    # (commit review of 21219f4b) a match inside a range an earlier call consumed is skipped, and the text and the
    # number of colours objects are capped, so a crafted config parses in linear time
    text = text[:1 << 20]; n = len(text); end = 0
    for k, m in enumerate(re.finditer(r"\b%s\s*:\s*\{" % key, text)):
        if k >= 50: break
        if m.start() < end: continue
        end = obj(m.end(), "")
    return names


def unknown_color_utilities(files, declared, util_to_token, tw3=False, config_colors=frozenset(), config_other=frozenset()):
    """Color utility classes in the app source whose token is not declared, so Tailwind generates no rule
    and the class paints nothing (`text-brand-primary` when only `--color-text-brand-primary` exists).
    Read from string literals only. A Tailwind default color, a non-color utility and a custom @utility
    never count."""
    customs = {c for names in util_to_token.values() for c in names}
    # a plain CSS class (`.border-strong { … }`) is styled too, whatever its name looks like, and so is any @utility
    # (`@utility fill-mode-backwards { animation-fill-mode: backwards }` reads no token, so util_to_token leaves it out)
    customs |= {m.group(1) or m.group(2) for p, code in files.items() if p.endswith(".css")
                for m in re.finditer(r"\.([a-z][\w-]*)\s*[,{:]|@utility\s+([a-z][\w-]*)\s*\{", code)}
    found = {}
    for p, code in files.items():
        if not p.endswith(UTIL_EXT):
            continue
        for m in (s for span in class_spans(code) for s in _STRING_RE.finditer(span)):
            for cls in (m.group(1) or m.group(2) or m.group(3) or "").split():
                cm = _COLOR_CLASS_RE.match(cls)
                base = re.sub(r"^(?:[\w-]+:)*!?", "", cls).split("/")[0]  # hover:text-x/50 → text-x
                if not cm or base in customs:
                    continue
                prefix, suffix = cm.group(1), cm.group(2)
                family, _, shade = suffix.partition("-")
                # Tailwind 3: a config colour key named as its token makes the class (shadcn:
                # `primary: "hsl(var(--primary))"` → `bg-primary`, `primary.foreground` → `text-primary-foreground`)
                if (f"--color-{suffix}" in declared or (tw3 and f"--{suffix}" in declared) or suffix in config_colors
                        or (family in TW_DEFAULT_COLORS and shade in TW_DEFAULT_SHADES) or suffix in COLOR_KEYWORDS
                        or NOT_COLOR_SUFFIX.match(suffix) or (prefix, suffix) in config_other or NOT_COLOR_CLASS.match(base)
                        or (prefix == "text" and (f"--text-{suffix}" in declared or suffix in TW_DEFAULT_TYPO["text"]))
                        or (prefix == "shadow" and f"--shadow-{suffix}" in declared)):
                    continue
                entry = found.setdefault(base, {"class": base, "token": f"--color-{suffix}", "files": set()})
                entry["files"].add(os.path.relpath(p).replace("\\", "/"))
    return [{**e, "files": sorted(e["files"])} for _k, e in sorted(found.items())]


def default_keys(cls):
    """The installed theme keys a default type utility looks up (the class table):
    text-<size> reads --text-<size> and --text-<size>--line-height, font-<weight> --font-weight-<weight>, font-sans
    --font-sans, tracking-<name> --tracking-<name>, leading-<name> --leading-<name>. leading-<n> is computed
    (calc(var(--spacing) * n)) and leading-none a static value: neither looks up a key."""
    prefix, suf = cls.split("-", 1)
    if prefix == "text":
        return [f"--text-{suf}", f"--text-{suf}--line-height"]
    if prefix == "font":
        return [f"--font-{suf}"] if suf in ("sans", "serif", "mono") else [f"--font-weight-{suf}"]
    if prefix == "tracking" or (prefix == "leading" and suf != "none" and not suf.isdigit()):
        return [f"--{prefix}-{suf}"]
    return []


def default_typography_rows(files, declared, tw_keys=None):
    """One row per Tailwind-DEFAULT type utility actually used (text-sm, font-medium, leading-none, …) that
    the project does NOT back with its own declared token. Real usage that belongs in the explorer's
    typography lane but has no `--token` declaration, so each carries source:'tailwind-default' and is
    status:'used' only (never an orphan candidate). Resolves to components/pages downstream via its files[].
    With the installed theme's keys (tw_keys, tailwind_defaults.read), a row lists the keys it looks up with their
    value and line, and its value is that key's value when it looks up exactly one key; a key the project declares
    itself is the project's token, not a default."""
    rows = []
    for prefix, suffixes in TW_DEFAULT_TYPO.items():
        for suf in suffixes:
            cls = f"{prefix}-{suf}"
            if f"--{prefix}-{suf}" in declared:     # project declares its own token for this step → handled already
                continue
            rx = re.compile(r"(?:^|[^\w-])" + re.escape(cls) + r"(?![\w-])")
            count, hit = 0, []
            for p, code in files.items():
                n = len(rx.findall(code)) if cls in code else 0
                if n:
                    count += n
                    hit.append(os.path.relpath(p).replace("\\", "/"))
            if count:
                keys = [{"name": k, "value": tw_keys[k][0], "line": tw_keys[k][1]}
                        for k in default_keys(cls) if tw_keys and k in tw_keys and k not in declared]
                rows.append({"token": cls, "category": "typography", "value": keys[0]["value"] if len(keys) == 1 else None,
                             "status": "used", "count": count, "files": sorted(set(hit)),
                             "declaredIn": f"tailwind-default:{cls}", "source": "tailwind-default",
                             "utilities": [cls], **({"keys": keys} if keys else {})})
    return rows


# Each Tailwind-v4 @theme namespace → the explorer lane its tokens belong to. This is the SOURCE of truth
# for category: a token's lane is decided by the namespace it lives in (or the namespace of the @theme
# bridge that aliases it), NOT by a hardcoded list of role names. That keeps classification project-agnostic
# — it reads the theme the project actually declared instead of assuming shadcn's vocabulary.
NS_CATEGORY = {
    "color": "color",
    "text": "typography", "font": "typography", "leading": "typography", "tracking": "typography",
    "radius": "scale", "shadow": "scale", "spacing": "scale", "blur": "scale", "aspect": "scale",
    "container": "scale", "ease": "scale", "duration": "scale", "animate": "scale",
}


def own_namespace(tok):
    """The @theme namespace a token declares itself in (`--text-sm` → text), or None for a bare token."""
    parts = tok.split("-")  # '--text-sm' → ['', '', 'text', 'sm']
    return parts[2] if len(parts) > 2 and parts[2] in THEME_NAMESPACES else None


def category(tok, bridge_ns=None, value=None):
    """Classify a token by the namespace it (or its @theme bridge) lives in — source-derived, not by name.

    bridge_ns is the namespace of a `--<ns>-x: var(--tok)` bridge that aliases this bare token (so `--card`,
    aliased by `--color-card`, inherits the color lane). `value` is the token's RESOLVED literal value (var()
    chains followed) — used as a project-agnostic fallback so bare shadcn role tokens (`--accent`, `--card`,
    `--chart-2`, `--primary`) whose names carry no `color-` namespace still land in the color lane via their
    OKLCH/hex value. Falls back to loose prefix heuristics for projects with no @theme namespaces."""
    # A colour value is a colour token, whatever its name says: `--text: #6b6375` is read as `color: var(--text)`.
    if value_is_color(value):
        return "color"
    eff_ns = own_namespace(tok) or bridge_ns
    if eff_ns in NS_CATEGORY:
        return NS_CATEGORY[eff_ns]
    t = tok.lstrip("-")
    if t.startswith(("text-", "font-", "leading-", "line-height-", "tracking-", "letter-spacing-")):
        return "typography"
    if t.startswith(("color-", "base-", "bg-", "fg-", "surface-", "brand-", "border-", "ring-",
                     "accent-", "muted-", "primary-", "secondary-", "destructive-", "foreground", "background")):
        # a length (`--border-radius: var(--radius)` → 0.625rem) is a scale value, whatever a colour-like name says
        return "scale" if value and re.match(r"^-?[\d.]+(?:px|rem|em|%)$", value.strip()) else "color"
    if t.startswith(("spacing-", "space-", "radius-", "rounded-", "size-", "sizing-", "gap-",
                     "breakpoint-", "container-", "aspect-", "blur-", "shadow-", "elevation-",
                     "duration-", "ease-", "animate-", "transition-", "z-", "inset-",
                     "control-", "icon-", "opacity-", "hover-", "active-", "focus-", "border-width")):
        return "scale"
    return "other"


def alias_targets(declared):
    """Resolve the two source-derived Tailwind-v4 alias shapes, each with its own usage direction.

    Both are read from the CSS, never assumed — so this stays project-agnostic:
      • @theme bridge (`--color-card: var(--card)`) — the bridge compiles `bg-card`; its usage flows UP to
        the bare `--card`, the token a person searches for. Returned in `bridges` as {bridge: bare}.
      • font-size modifier (`--text-xxs--line-height`) — the Tailwind v4 paired sub-property applied
        automatically whenever `text-xxs` is used. It has no utility of its own, so its used-ness flows DOWN
        from the parent size token. Returned in `modifiers` as {modifier: parent}.
    Returns (bridges, modifiers). Bridges are resolved transitively (cycle-guarded) so chains collapse."""
    direct, modifiers = {}, {}
    for tok, (_df, _dl, dv) in declared.items():
        m = re.match(r"\s*var\(\s*(--[a-z][a-z0-9-]*)\s*\)\s*;?\s*$", dv or "")
        if m and m.group(1) != tok and m.group(1) in declared:
            direct[tok] = m.group(1)                        # @theme bridge → its bare role (usage flows up)
            continue
        sub = re.match(r"(--.+?)--(?:line-height|letter-spacing|font-weight)$", tok)
        # the parent may be Tailwind's own step (--text-2xl, not declared here): text-2xl applies the companion too
        if sub and (sub.group(1) in declared or sub.group(1)[len("--text-"):] in TW_DEFAULT_TYPO["text"]):
            modifiers[tok] = sub.group(1)                   # font-size modifier → parent (status flows down)
    bridges = {}
    for tok in direct:
        t, seen = tok, set()
        while t in direct and t not in seen:
            seen.add(t)
            t = direct[t]
        if t != tok:
            bridges[tok] = t
    return bridges, modifiers


_VAR_NAME = re.compile(r"var\(\s*(--[a-z][a-z0-9-]*)(?![\w-])")


def token_reads(declarations, declared):
    """Every var() read of a declared token inside another token's sheet declaration, in any scope (:root, @media,
    [data-theme], .dark, @theme): [(reader, target, "file:line")]. `--color-theme-blue-hover: var(--color-blue-400)`
    in a dark @media block reads --color-blue-400. A read in a style object or an .astro <style> stays a direct use."""
    out = []
    for reader, decls in declarations.items():
        for d in decls:
            if d["at"].rsplit(":", 1)[0].endswith(".css"):
                out += [(reader, t, d["at"]) for t in _VAR_NAME.findall(d["value"]) if t != reader and t in declared]
    return out


def token_files(declarations):
    """The token files: each .css file with a declaration in a theme block (@theme, :root, html, :host, or a dark
    scope such as `.dark` or a dark @media). A component sheet that sets its own local name is not one."""
    return {d["at"].rsplit(":", 1)[0] for decls in declarations.values() for d in decls
            if d["at"].rsplit(":", 1)[0].endswith(".css")
            and (d["scope"] != "light" or re.match(r"(?:@theme|:root|html|:host)(?![\w-])", d["selector"] or ""))}


def primitive_reads(rows, files, util_to_token, sheets):
    """Each read of a palette-named colour token (is_palette_named) in a file that is not a token file, as
    {token, at, text}: a component or a page that skips the role layer. Same signals as usage(), with a line.
    A test or story file is left out. limit: a Tailwind 3 config class (tw3) is not read here; upgrade: its rx too."""
    out = []
    code_files = {os.path.relpath(p): code for p, code in files.items()
                  if os.path.relpath(p) not in sheets and file_scope.scope_of(os.path.relpath(p), {}) not in ("test", "story")}
    for r in rows:
        if not r.get("paletteNamed"):
            continue
        rx, needles = _use_rx(r["token"], util_to_token)
        for p, code in sorted(code_files.items()):
            if any(n in code for n in needles):
                for m in rx.finditer(code):
                    out.append({"token": r["token"], "at": f"{p}:{code.count(chr(10), 0, m.start()) + 1}",
                                "text": re.sub(r"^[^\w-]", "", m.group(0))})  # the class or var(), without the char before it
    return out


def main():
    global TW_DEFAULT_COLORS
    files = _read_all()
    # the installed tailwindcss's default theme, read as text; keys None when no install is read
    tw = tailwind_defaults.read({p: c for p, c in files.items() if p.endswith(".css") and p not in READ_ONLY})
    if tw["keys"] is not None:  # an install was read: its families, none after a `--color-*: initial`
        TW_DEFAULT_COLORS = tailwind_defaults.families(tw["keys"])
    declared, declarations, util_to_token = collect(files)
    # every use below is read from code, not from a comment
    files = {p: without_comments(p, code) for p, code in files.items()}

    # 1. base consumption per declared token (count, files, utility classes). A read inside another token's
    # declaration is left out here and counted after every pass, only when the reading token is used (5.).
    reads = token_reads(declarations, declared)
    decl_reads = {}
    for _r, t, at in reads:
        f = decl_reads.setdefault(t, {})
        f[at.rsplit(":", 1)[0]] = f.get(at.rsplit(":", 1)[0], 0) + 1
    base = {tok: usage(tok, files, util_to_token, decl_reads) for tok in declared}
    base_utils = {tok: utilities_used(tok, files, util_to_token) for tok in declared}

    # 2. alias inheritance: fold each @theme bridge's usage into the bare role it aliases, so
    # --card/--primary/--sidebar carry the bg-card/bg-primary/bg-sidebar usage the bridge collected
    # (usage() does not count the bridge's own `var()` declaration line, so a bare token that only its
    # bridge reads stays an orphan until the bridged name is used). The bridge
    # token keeps its own usage too — both resolve in the explorer; the bare one is no longer dead.
    bridges, modifiers = alias_targets(declared)
    agg_count = {t: base[t][0] for t in declared}
    agg_files = {t: set(base[t][1]) for t in declared}
    agg_utils = {t: set(base_utils[t]) for t in declared}
    for bridge, target in bridges.items():
        agg_count[target] += base[bridge][0]
        agg_files[target] |= set(base[bridge][1])
        agg_utils[target] |= set(base_utils[bridge])

    # the @theme namespace of the bridge that aliases each bare token — so `--card` (aliased by --color-card)
    # is classified into the color lane from the SOURCE, with no role-name list to maintain.
    bridge_ns = {}
    for bridge, target in bridges.items():
        ns = own_namespace(bridge)
        if ns and target not in bridge_ns:
            bridge_ns[target] = ns

    aliases = dict(bridges)             # {alias → canonical} for aliasOf marking + suspect exclusion (both kinds)
    aliases.update(modifiers)

    # 3. self-escalation — "if we can't see the full picture, scan harder before calling a token unused."
    # Any token still ≤1 reference after the namespace + alias passes gets a BROADER idiom sweep: Tailwind
    # arbitrary values (`text-[--card]`, `w-[--gap]`). The var()-wrapped form is already caught by the var()
    # signal, so this adds only the non-overlapping bracket idiom — precise, low false-positive. We track how
    # many tokens it rescues so a still-thin graph is visibly the result of exhausted signals, not an early exit.
    rescued = 0
    for t in [tok for tok in declared if agg_count[tok] <= 1]:
        rx = re.compile(r"-\[\s*" + re.escape(t) + r"\s*\]")
        extra, hit = 0, set()
        for p, code in files.items():
            n = len(rx.findall(code)) if t in code else 0
            if n:
                extra += n
                hit.add(os.path.relpath(p).replace("\\", "/"))
        if hit - agg_files[t]:
            agg_count[t] += extra
            agg_files[t] |= hit
            rescued += 1

    # 3b. a name that no text holds whole: each is a use, or the reason this run does not judge the token.
    rel = lambda p: os.path.relpath(p).replace("\\", "/")
    # a template literal builds the name: var(--v3-ink-${i}) uses every token of the family --v3-ink-*
    families, named_keys = {}, set()
    for p, code in files.items():
        for m in re.finditer(r"var\(\s*(--[a-z][a-z0-9-]*-)\$\{([^}]*)\}", code):
            families.setdefault(m.group(1), set()).add(rel(p))
            # a key that is an index (`${i}`, `${step.shade}`, `${(index % 5) + 1}`) reads a numbered step only, so a
            # named role of that family (--brand-overlay-5 beside var(--brand-${step.shade})) is judged as usual.
            # limit: the key's name is read, not its type; `${step}` and `${name}` count as named keys.
            if not re.search(r"(?:^|\.)(?:shade|index|idx|i|n)\s*$|[-+*/%]", m.group(2).strip()):
                named_keys.add(m.group(1))
    # ...unless every key is a literal at the call sites: then the family reads those names only
    literal_keys = _literal_keys(files)
    # a name built at run time from a prefix: a library's (createCssVariablesTheme({ variablePrefix: '--shiki-' }))
    # or the app's own ('--ds-' + key)
    # Only a string that builds a name: a `…prefix: '--x-'` option, `'--x-' + key`, or `--x-${key}` with no var().
    # A `.replace("--ds-", "")` strips a name for display and builds none.
    prefixes = {next(g for g in m.groups() if g) for code in files.values() for m in re.finditer(
        r"""[Pp]refix\w*["']?\s*[:=]\s*["'`](--[a-z][a-z0-9-]*-)["'`]|["'](--[a-z][a-z0-9-]*-)["']\s*\+|(?<!var\()`(--[a-z][a-z0-9-]*-)\$\{""", code)}
    # Tailwind 3: a config theme key that is the token's name (`'agentprism-border': 'var(--agentprism-border)'`, often
    # spread in from a module) makes `border-agentprism-border`. limit: the config is not run, so a key that maps a
    # token under another name is not seen; export-run says so in the tokens limits.
    # the root's config, or a scan root's own (a monorepo app: apps/remix/tailwind.config.ts)
    tw3 = any(os.path.isfile(os.path.join(d, f"tailwind.config.{e}")) for d in (".", *SCAN_PATHS) for e in ("js", "cjs", "mjs", "ts"))
    any_prefix = "|".join(NS_PREFIXES.values())
    # every token, used or not: a class use (`text-agentprism-code-base`) is a use site even when var() found others
    for t in declared if tw3 else ():
        rx = re.compile(r"(?:^|[^\w-])!?(?:" + any_prefix + r")-" + re.escape(t[2:]) + r"(?:/\d+)?(?![\w-])")
        for p, code in files.items():
            n = len(rx.findall(code)) if p.endswith(UTIL_EXT) and t[2:] in code else 0
            if n:
                agg_count[t] += n
                agg_files[t].add(rel(p))
    # a token named whole as a string in code (`["--red", "--rose"].map(c => ({ backgroundColor: `oklch(var(${c}))` }))`,
    # linkwarden preference.tsx) is read by that name.
    for t in declared:
        if agg_count[t]:
            continue
        rx = re.compile(r"""(?<!setProperty\()["'`]""" + re.escape(t) + r"""["'`](?!\s*:)""")  # a key or setProperty that sets it is no read
        for p, code in files.items():
            n = len(rx.findall(code)) if p.endswith(UTIL_EXT) and t in code else 0
            if n:
                agg_count[t] += n
                agg_files[t].add(rel(p))
    not_judged = {}
    # a dependency's name or scope (`pagefind`, `@pagefind/default-ui`): its CSS reads tokens named after it
    dep_heads = set()
    for pj in {os.path.join(d, "package.json") for d in (".", *SCAN_PATHS)}:
        pkg = file_scope._json(pj, ROOT)  # a link, a device or a file outside the project is not read
        if not isinstance(pkg, dict):
            continue
        for k in (*pkg.get("dependencies", {}), *pkg.get("devDependencies", {})):
            dep_heads.add(k.lstrip("@").split("/")[0])
    for t in declared:
        if agg_count[t]:
            continue
        fam = next((f for f in families if t.startswith(f)), None)
        if fam in literal_keys:
            if t[len(fam):] in literal_keys[fam]:
                agg_count[t] += len(families[fam])
                agg_files[t] |= families[fam]
                continue
            fam = None  # no literal key names it, so this family does not read it
        # a step of a numbered scale (--v3-ink-9) is what an index reads; a named role (--agentprism-timeline-mcp)
        # is picked by a key the text does not hold
        if fam and t[len(fam):].isdigit():
            agg_count[t] += len(families[fam])
            agg_files[t] |= families[fam]
            continue
        if fam in named_keys:
            not_judged[t] = "a template literal var(" + fam + "${…}) may read it, and a named role, unlike a numbered step, is picked by a key the text does not hold"
        elif any(t.startswith(px) for px in prefixes):
            not_judged[t] = "code builds its name at run time from the prefix " + next(px for px in prefixes if t.startswith(px)) + " (a library's variablePrefix, or a string joined to a key), which source text cannot follow"
        elif t[2:].split("-")[0] in dep_heads:
            not_judged[t] = "it is named after the package " + t[2:].split("-")[0] + ", whose own CSS reads it (Pagefind reads --pagefind-ui-*); that CSS is not scanned"
        elif all(d["selector"] == "style" for d in declarations[t]):
            not_judged[t] = "a component sets it and nothing in the scanned source reads it: a library's own CSS may (react-data-grid reads --rdg-*)"

    # 4. modifier inheritance: a font-size modifier (`--text-xxs--line-height`) is applied wherever its
    # parent size token is used, so it carries the parent's resolved usage — never a false orphan. Run last,
    # after the parent's count is final (namespace + alias + escalation).
    default_typo = default_typography_rows(files, declared, tw["keys"])
    default_use = {r["token"]: r for r in default_typo}
    for modifier, parent in modifiers.items():
        if parent in declared:
            agg_count[modifier] = max(agg_count[modifier], agg_count[parent])
            agg_files[modifier] |= agg_files[parent]
        elif parent[2:] in default_use:            # Tailwind's default step: its utility's own uses
            agg_count[modifier] = max(agg_count[modifier], default_use[parent[2:]]["count"])
            agg_files[modifier] |= set(default_use[parent[2:]]["files"])

    # 5. a read inside another token's declaration (any scope) is a use when the reading token is used:
    # `--color-theme-blue-hover: var(--color-blue-400)` in a dark block makes --color-blue-400 used. Followed as a chain:
    # a token read only by an orphan token stays orphan, and one read only by a not-judged token is not judged.
    # A bridge's own declaration is not counted again when its usage was folded into the bare token in 2. A bridge used
    # only through a later pass (a Tailwind 3 config class, a name in a string) folded nothing, so its read counts.
    read_by = {}
    for r, t, at in reads:
        read_by.setdefault(t, []).append((r, at))
    used = {t for t in declared if agg_count[t] > 0}
    grow = True
    while grow:
        grow = False
        for t, rs in read_by.items():
            if t not in used and any(r in used for r, _ in rs):
                used.add(t)
                grow = True
    for t, rs in read_by.items():
        for r, at in rs:
            if r in used and not (bridges.get(r) == t and base[r][0] and at == f"{os.path.relpath(declared[r][0])}:{declared[r][1]}"):
                agg_count[t] += 1
                agg_files[t].add(at.rsplit(":", 1)[0])
    grow = True
    while grow:
        grow = False
        for t, rs in read_by.items():
            if t not in used and t not in not_judged and any(r in not_judged for r, _ in rs):
                not_judged[t] = "it is read only by tokens this run does not judge: " + ", ".join(sorted({f"{r} ({at})" for r, at in rs if r in not_judged}))
                grow = True

    rows = []
    for tok, (df, dl, dv) in sorted(declared.items()):
        c, fs = agg_count[tok], sorted(agg_files[tok])
        rec = {"token": tok, "category": category(tok, bridge_ns.get(tok), resolve_literal(tok, declared)), "value": dv,
               "status": "used" if c > 0 else "not-judged" if tok in not_judged else "orphan", "count": c,
               "files": fs, "declaredIn": f"{os.path.relpath(df)}:{dl}",
               "declarations": declarations[tok]}
        if rec["status"] == "not-judged":
            rec["notJudged"] = not_judged[tok]
        if rec["category"] == "color":    # a palette name (replaces stepNamed); a fact of the name only:
            rec["paletteNamed"] = is_palette_named(tok)  # "this token is a role" is a judgement (grades.mjs roleTokens)
        if tok in read_by:              # the token declarations that read it, used or not
            rec["readBy"] = [{"token": r, "at": at} for r, at in sorted(set(read_by[tok]))]
        if tok in aliases:              # transparency: which canonical token this alias/bridge feeds
            rec["aliasOf"] = aliases[tok]
        utils = sorted(agg_utils[tok])
        if utils:                       # empty for var()-only projects — no utility line then
            rec["utilities"] = utils
        rows.append(rec)

    # Color "maps to": how each role token is wired to a palette step. Two signals, in order:
    #   1. DECLARED — `--color-foreground: var(--color-neutral-900)` → the authored parent (exact).
    #   2. INFERRED — a raw color (`--color-foreground: rgb(42,42,40)`) that equals a primitive's
    #      value → value-match. Less exact (two same-valued tokens share a parent), but the only
    #      signal when a theme declares roles as raw colors, not var() chains.
    prim_index = {}
    for r in rows:
        if r["category"] == "color" and is_primitive_color(r["token"]):
            k = _norm_color(r["value"])
            if k:
                prim_index.setdefault(k, r["token"])
    reverse = {}  # primitive token -> [role tokens that resolve to it]
    for r in rows:
        if r["category"] != "color" or is_primitive_color(r["token"]):
            continue
        vm = re.match(r"var\(\s*(--[a-z][a-z0-9-]*)", r["value"] or "")
        if vm and vm.group(1) != r["token"]:
            r["mapsTo"] = vm.group(1)            # declared parent — exact
            reverse.setdefault(vm.group(1), []).append(r["token"])
        else:
            k = _norm_color(r["value"])
            mt = prim_index.get(k)
            if mt and mt != r["token"]:
                r["mapsTo"] = mt                 # value-matched — inferred
                r["mapsToInferred"] = True
                reverse.setdefault(mt, []).append(r["token"])
            elif k:
                r["rawColor"] = True             # a flat color that is not a palette step
    # reverse relation: which roles consume each primitive (answers "what breaks if I change it")
    for r in rows:
        roles = reverse.get(r["token"])
        if roles:
            r["usedBy"] = sorted(roles)

    # Tailwind-DEFAULT type utilities actually used (text-sm, font-medium, leading-none…) — surfaced so the
    # explorer's typography lane reflects the REAL type system, not just the handful of declared --text-*.
    rows.extend(default_typo)

    rows.sort(key=lambda r: (r["category"], r["status"] == "used", r["token"]))
    # The declared-token health triple stays internally consistent (used + orphan == declared); Tailwind
    # default utilities are real usage but undeclared, so they're counted separately, never as orphans.
    declared_rows = [r for r in rows if r.get("source") != "tailwind-default"]
    declared_used = sum(1 for r in declared_rows if r["status"] == "used")
    # used + orphan + notJudged == declared: a token this run cannot judge is neither
    declared_nj = sum(1 for r in declared_rows if r["status"] == "not-judged")
    summary = {"totalDeclared": len(declared_rows), "usedCount": declared_used,
               "orphanCount": len(declared_rows) - declared_used - declared_nj, "totalRows": len(rows)}
    if declared_nj:
        summary["notJudgedCount"] = declared_nj
    if default_typo:
        summary["tailwindDefaultTypography"] = len(default_typo)
    if rescued:
        summary["escalationRescued"] = rescued
    if not_tokens:
        summary["notTokenCount"] = len(not_tokens)
        summary["notTokenResets"] = len(not_tokens & reset_names)

    # Self-diagnosis (mirrors extract-app-graph.mjs's UNDER-EXTRACTION alarm): a CLASSIFIED token (color,
    # typography, or scale — a thing the app's design system clearly references) that still resolves to ≤1
    # reference after every pass is most likely a SCANNER miss (an unhandled consumption idiom), not a real
    # orphan. Bare "other" tokens are excluded — those genuinely may be one-offs. Surfaced in summary
    # (machine-readable, survives the orchestrator's 2>/dev/null) AND on stderr so a thin graph never passes
    # silently as complete. The fix loop is: add the idiom to usage()/escalation, not lower the bar.
    suspects = sorted(r["token"] for r in rows
                      if r["category"] in ("color", "typography", "scale")
                      and r["count"] <= 1 and r["token"] not in aliases and r["token"] not in not_judged
                      and r.get("source") != "tailwind-default")  # default utilities are exact scans, not misses
    if suspects:
        summary["suspectUnderExtracted"] = suspects
        print(f"⚠ token-usage: {len(suspects)} classified token(s) resolve to ≤1 reference after "
              f"namespace + alias + arbitrary-value passes — likely an unhandled consumption idiom, not real "
              f"orphans: {', '.join(suspects[:12])}{' …' if len(suspects) > 12 else ''}", file=sys.stderr)

    sheets = token_files(declarations)
    prim = primitive_reads(rows, files, util_to_token, sheets)
    summary["primitiveReadsOutsideTokens"] = len(prim)
    summary["tokenFiles"] = sorted(sheets)
    # (O1942) .scss declarations that text cannot read exactly ($variables, #{}, @each/@if, a mixin with parameters, or a
    # name this reader does not hold whole) are missing from declared/used/orphan. Say how many there are, so the fact is
    # partial and never a measured 0.
    scss = {p: set(re.findall(r"(?m)^\s*(--[A-Za-z][\w-]*)\s*:", c)) - set(declared) for p, c in files.items()
            if p.endswith(".scss") and p not in READ_ONLY and file_scope.scope_of(os.path.relpath(p), {}) not in ("test", "story")}
    scss = {p: s for p, s in scss.items() if s}
    if scss:
        summary["scssDeclarationsNotRead"] = {"tokens": len(set().union(*scss.values())), "files": len(scss)}
    # the Tailwind config, read as text and never run: the root's or a scan root's tailwind.config.*, and each file a
    # Tailwind 4 stylesheet loads with `@config "<path>"` (a path out of the project is not read: read_safe)
    _paths = [os.path.join(_d, f"tailwind.config.{_e}") for _d in (".", *SCAN_PATHS) for _e in ("js", "cjs", "mjs", "ts")]
    _paths += [os.path.join(os.path.dirname(p), m.group(1)) for p, code in files.items() if p.endswith(".css")
               for m in re.finditer(r"""@config\s+["']([^"']+)["']""", code)]
    _cfg, _other = set(), set()
    for _p in dict.fromkeys(os.path.normpath(x) for x in _paths):
        _t = file_scope.read_safe(_p, ROOT)
        if not _t: continue
        _cfg |= tw3_color_names(_t)
        _other |= {(pre, k) for pre, key in CONFIG_OTHER_KEYS.items() for k in tw3_color_names(_t, key)}
    unknown = unknown_color_utilities(files, declared, util_to_token, tw3, _cfg, _other)
    if unknown:
        summary["unknownUtilityCount"] = len(unknown)
    tailwind = {"file": tw["file"] and os.path.relpath(tw["file"]).replace("\\", "/"), "version": tw.get("version"),
                "spec": tw.get("spec"), "keys": None if tw["keys"] is None else len(tw["keys"]),
                "families": "hard-coded" if tw["keys"] is None else "installed", "limits": tw["limits"]}
    # contrast pairs: which colour sits on which background, resolved per theme; the
    # maths runs in contrast-run.mjs (colorjs.io, --with-contrast)
    dark_keys = [_norm_sel(x) for x in _dark_selectors()]
    pairs = [] if contrast_pairs is None else contrast_pairs.pairs(files, declarations, tw, TW_DEFAULT_COLORS, class_spans, lambda sel: _theme_of(sel, dark_keys),
                                 skip=lambda p: p in READ_ONLY or p.endswith(".scss")
                                 or file_scope.scope_of(os.path.relpath(p), {}) in ("test", "story"))
    print(json.dumps({"tokens": rows, "summary": summary, "unknownUtilities": unknown, "primitiveReads": prim,
                      "tailwind": tailwind, "contrastPairs": pairs}, indent=2))


if __name__ == "__main__":
    main()
