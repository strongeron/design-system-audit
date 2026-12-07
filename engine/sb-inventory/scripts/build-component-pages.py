#!/usr/bin/env python3
"""build-component-pages.py — the component↔page import graph the ComponentUsage worklist renders.

COMPOSES (does not re-scan) from the three discovery JSONs the other extractors already wrote:
  .storybook/component-usage.json   (extract-component-usage.sh)  → callSites, props, declaredButUnused,
                                                                     per-component `files`, and a page→components rollup
  .storybook/project-inventory.json (inventory-project.sh)        → each real component's `file` + `kind`
  .storybook/flows.json             (extract-flows.sh)            → routes: path + access(role) per page

Writes .storybook/component-pages.json:
  { generatedAt, components: { <Name>: {
      callSites, props, declaredButUnused,
      parents[]  — components whose file renders <Name> (one level up),
      children[] — components <Name>'s own file renders (one level down),
      pages[]    — routed surfaces that render <Name>, directly OR transitively via the render graph,
                   each { path, title, role, storyId }
      tokens[]   — the design tokens this component's file consumes (reverse of tokens[*].components).
      icons[]    — the icons its file imports and draws (reverse of icons[*].components); absent when none.
      isPage     — true ONLY when <Name>'s own def file IS a routed page surface (its file keys
                   usage_pages). A page is mounted by the router as a config value ({ component: X }),
                   never as JSX — so callSites/props are 0 by construction (accurate, not missing).
      route      — the path that page serves (e.g. "/scheduler"); present iff isPage. NOT folded into
                   pages[] (a page appearing on itself reads circular) — it's the route it *serves*.
                   Measured only: the route table or a file route names it. A path guessed from the file name
                   is `route: null` plus `routeGuess` (fact contract).
                   pages[] and pageFiles do the same: `path` is null and the guess is in `routeGuess`. A page
                   entry carries its page `file`, and readers key pages on the file, not on `path`.
  } },
    tokens:    { <--token>: { category, count, components[], pages[] } }  — forward "where is this token used".
    icons:     { <IconName>: { glyph, sites, components[], pages[] } }  — forward "where is this icon used".
    fileIndex: { <src file>: { component, kind, pages[] } }  — path-keyed projection of the same graph,
                   so a token/size's raw usage paths resolve to component + page NAMES (and a story to jump to).
                   A fileIndex page is its page file, a key of pageFiles, which holds its {path, title, …};
                   a page whose pageFiles entry differs stays the whole object (O1980).
  }
  Together: one file answers "where is X used" for a token, component, or page — in either direction.

This is a DRAFT like every other extractor (static import/JSX analysis) — barrel re-exports, dynamic
imports, and aliased imports may under-link. Verify against the source for anything load-bearing.

  build-component-pages.py [ROOT]          # ROOT defaults to "."; reads/writes ROOT/.storybook/
"""
import json, os, re, subprocess, sys, tempfile
from datetime import datetime, timezone

USAGE = """build-component-pages.py — build .storybook/component-pages.json (the usage graph)

  python3 build-component-pages.py [project-root]

  project-root   defaults to the current directory

Reads .storybook/component-usage.json and project-inventory.json, writes component-pages.json.
"""

# A leading `-` is never a project root. Without this, `--help` was taken as one and the script
# CREATED `--help/.storybook/` wherever it ran (LOG O505/O507 — same shape as read-contracts.mjs).
_arg = sys.argv[1] if len(sys.argv) > 1 else None
if _arg in ("--help", "-h"):
    print(USAGE, end="")
    sys.exit(0)
if _arg is not None and _arg.startswith("-"):
    sys.stderr.write(f"build-component-pages.py: unknown option `{_arg}`\n\n{USAGE}")
    sys.exit(2)
ROOT = _arg if _arg is not None else "."
# SBW_REPORTS: the stage reports' folder (default .storybook); the audit points it at its run folder
SB = os.path.abspath(os.environ["SBW_REPORTS"]) if os.environ.get("SBW_REPORTS") else os.path.join(ROOT, ".storybook")
OUT = os.path.join(SB, "component-pages.json")


CFG = os.path.join(ROOT, ".storybook")  # the client's own config (workbench.json, a hand-written rails-routes.json)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import file_scope

def load(name, folder=None):
    """A report or config as JSON, or {}. A link, a device or (in the client's .storybook) a file outside the project is
    not read; a stage report may be large."""
    v = file_scope._json(os.path.join(folder or SB, name), ROOT if (folder or SB) == CFG else None, 1 << 28)
    # a dict, or a list (rails-routes.json is a list of rows); anything else reads as {}
    return v if isinstance(v, (dict, list)) else {}


usage_doc = load("component-usage.json")
inv_doc = load("project-inventory.json")
flows_doc = load("flows.json")
health_doc = load("design-system-health.json")

# component-usage.json keys a part by its name, or by `file#Name` when two files declare one name. Both are read: the
# name-keyed views below take the first entry of a name; the render graph keys every part on (file, name).
def _key(k):
    f, sep, n = (k or "").rpartition("#")
    return (os.path.normpath(f), n) if sep and f else (None, k)
usage, usage_entries = {}, []                           # Name -> {callSites, files[], props{}, declaredButUnused[]}
for _k, _v in (usage_doc.get("components") or {}).items():
    usage.setdefault(_key(_k)[1], _v)
    usage_entries.append((_key(_k), _v))
usage_pages = {pf: [_key(n)[1] for n in ns] for pf, ns in (usage_doc.get("pages") or {}).items()}   # page_file -> [Names rendered directly]
decl_nodes = {}                                         # (file, name) -> declaring line or None
for _k, _f in (usage_doc.get("declared") or {}).items():
    _kf, _n = _key(_k)
    decl_nodes[(_kf or os.path.normpath(_f), _n)] = None
# localParts: a part a second file declares again, with the uses in its own file (grafana Switch.tsx's InlineSwitch renders
# that file's Switch; adonis IntegrationSection renders its own IntegrationCardContent). Its renders are edges too.
for _k, _v in (usage_doc.get("localParts") or {}).items():
    usage_entries.append((_key(_k), _v))
    decl_nodes[_key(_k)] = _v.get("line")
_legacy_decl = {}
for (_f, _n) in decl_nodes:
    _legacy_decl.setdefault(_n, _f)
for _k, _ln in (usage_doc.get("declaredAt") or {}).items():
    _kf, _n = _key(_k)
    if _kf or _legacy_decl.get(_n):
        decl_nodes[(_kf or _legacy_decl[_n], _n)] = _ln
usage_doc["declared"] = _legacy_decl
usage_doc["declaredAt"] = {n: decl_nodes.get((f, n)) for n, f in _legacy_decl.items() if decl_nodes.get((f, n))}

# ── Pages: which files are pages, what they are called, where they route, which area they belong to ──
# Same rule as extract-component-usage.sh (I39): `.storybook/workbench.json` `pages: [dirs]` when set,
# else a `pages`/`routes`/`views` path segment, or a Next.js app-router `page.tsx` under `app/`.
def _workbench():
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import file_scope
    return file_scope.workbench(ROOT)
_wb = _workbench()
PAGE_DIR_LIST = [os.path.normpath(d) for d in _wb.get("pages")] if isinstance(_wb.get("pages"), list) and _wb.get("pages") else None
def is_page_file(path):
    p = os.path.normpath(path)
    if PAGE_DIR_LIST is not None:
        return any(p == d or p.startswith(d + os.sep) for d in PAGE_DIR_LIST)
    segs = p.split(os.sep)
    # a `_` folder under pages/ is no route (Astro and Next's private folders: astro-paper pages/posts/[...slug]/_components/);
    # Remix's routes/_layout+/ is a pathless route, so routes/ keeps it
    if "pages" in segs[:-1] and any(x.startswith("_") for x in segs[segs.index("pages") + 1:-1]):
        return False
    if set(segs[:-1]) & {"pages", "routes", "views"}:
        return True
    return "app" in segs[:-1] and os.path.splitext(segs[-1])[0] == "page"
def page_rel(path):
    """The page's path under its page dir, no extension: app/frontend/pages/teacher/courses/show.tsx →
    teacher/courses/show. Keeping `app/frontend/pages/` made three pages read `Pages/browse` (I39)."""
    p = os.path.splitext(os.path.normpath(path))[0]
    if PAGE_DIR_LIST is not None:
        for d in PAGE_DIR_LIST:
            if p.startswith(d + os.sep):
                return p[len(d) + 1:]
    segs = p.split(os.sep)
    cut = max((i for i, s in enumerate(segs[:-1]) if s in ("pages", "routes", "views", "app")), default=-1)
    rel = "/".join(segs[cut + 1:])
    return re.sub(r"(^|/)page$", "", rel) or "index"
# Rails (Inertia) routes: rails-routes.json rows {path, page, lane}, `page` being the page's rel path. Another layer writes
# this file (a list, or {routes: [...]}); a row that is not an object with a string `page` is not read.
_rails = load("rails-routes.json") or load("rails-routes.json", CFG)
_rails = _rails.get("routes") if isinstance(_rails, dict) else _rails
RAILS_BY_PAGE = {r["page"]: r for r in (_rails if isinstance(_rails, list) else []) if isinstance(r, dict) and isinstance(r.get("page"), str)}
# Areas of the app: `workbench.json` `areas: {"/dashboard": "student", "/teacher": "teacher"}` names a route
# prefix; a public route is `public`; anything else is its first path segment (or `root`).
AREAS = sorted(((k.rstrip("/") or "/", v) for k, v in (_wb.get("areas") or {}).items()), key=lambda kv: -len(kv[0]))
def area_of(path, role):
    if (role or "").lower() == "public":
        return "public"
    for prefix, name in AREAS:
        if path == prefix or path.startswith(prefix + "/"):
            return name
    seg = [s for s in (path or "").strip("/").split("/") if s]
    return seg[0] if seg else "root"
def page_name(path):
    """A page's graph name from its rel path (teacher/courses/show → TeacherCoursesShow), so the generic
    default exports Show, Index, Edit no longer fold several pages into one entry (I40). A Next route group `(dashboard)`
    and the brackets of `[id]` / `[[...slug]]` are not in the name (`(dashboard)DashboardBilling`)."""
    rel = re.sub(r"\[+(?:\.\.\.)?([^\]]*)\]+", r"\1", re.sub(r"(^|/)\([^)/]*\)(?=/|$)", r"\1", page_rel(path)))
    return "".join(w[:1].upper() + w[1:] for w in re.split(r"[-_./]", rel) if w) or "Index"

# Real components from the inventory, keyed by name, with their defining file + kind.
real = (inv_doc.get("components", {}) or {}).get("real", []) or []
name2file, file2name, kind_of = {}, {}, {}
for e in real:
    f = e.get("file")
    if not f:
        continue
    nm = os.path.splitext(os.path.basename(f))[0]
    # Normalize to the PascalCase export the usage scan keys on (button.tsx -> Button; course-card -> CourseCard).
    # A page is named by its path instead (I40).
    pascal = page_name(f) if is_page_file(f) else "".join(p[:1].upper() + p[1:] for p in re.split(r"[-_.]", nm) if p)
    name2file[pascal] = f
    file2name[f] = pascal
    kind_of[pascal] = e.get("kind", "component")

# Every export the usage scan declared (component-usage.json `declared`): its own file, so an export whose
# name is not its file's (FAQSection in faq-section.tsx, GiftFAQSection in gifts/faq-section.tsx) has a render
# subtree and pages. A file is then NAMED by its export, not by a name derived from its basename (I40).
declared = {n: os.path.normpath(f) for n, f in (usage_doc.get("declared") or {}).items()}
exports_of = {}
for n, f in declared.items():
    exports_of.setdefault(f, []).append(n)
for n in usage:
    if declared.get(n):
        name2file[n] = declared[n]
        kind_of.setdefault(n, "component")
for f, ns in exports_of.items():
    if is_page_file(f):
        continue
    stale = file2name.get(f) or file2name.get("./" + f)
    if stale and stale not in ns and stale in name2file and not usage.get(stale):
        del name2file[stale]                                   # the basename guess, now replaced by the export
    pick = sorted(ns, key=lambda n: (n not in usage, n))[0]    # a used export first
    file2name[f] = pick
    file2name["./" + f] = pick

# Some components are only known via the usage scan (rendered but inventory bucketed elsewhere) — keep them.
for nm in usage:
    name2file.setdefault(nm, None)
    kind_of.setdefault(nm, "component")

# basename → PascalCase export (button.tsx → Button; course-card.tsx → CourseCard). Defined here because
# both the render-graph backfill below and the fileIndex projection later resolve files the same way.
def derive_name(path):
    if is_page_file(path):
        return page_name(path)
    own = sorted(exports_of.get(os.path.normpath(path), []), key=lambda n: (n not in usage, n)) if "exports_of" in globals() else []
    if own:
        return own[0]
    base = os.path.splitext(os.path.basename(path))[0]
    if base == "index":                      # course-survey-widget/index.tsx is CourseSurveyWidget, not Index
        base = os.path.basename(os.path.dirname(path)) or base
    return "".join(p[:1].upper() + p[1:] for p in re.split(r"[-_.]", base) if p)

# Backfill def files for components the inventory's `real` list missed (it buckets most under `usage`).
# Every render-site path in usage[*].files IS the def file of the component that file declares (one
# component per file), so derive that name and fill name2file when it's still unknown. Without this the
# render graph below only resolves the handful of components in inventory.real → parents/children stay
# empty for the long tail even though usage[*].files carries the edges. Mirrors fileIndex's resolution.
for u in usage.values():
    for f in (u.get("files", []) or []):
        nm = file2name.get(f) or derive_name(f)
        if name2file.get(nm) is None:
            name2file[nm] = f

# ── Render graph: a node is a part in its file, (file, name); an edge is a real render or import ──
# A page reaches a part only through a chain of renders from that page (run-folder spec, part 5). usage[*].files says
# WHICH file renders a name; the source pass below says which file that name comes from, and which part of a file
# with several parts writes the tag. It also links the three edges the usage scan does not: an aliased default import
# (`import AppLayoutTemplate from "@/layouts/app/app-sidebar-layout"`), an import() (next/dynamic, React.lazy), and a
# component map (a page imports EXAMPLE_VIEWS, whose module imports the parts as values).
# limit: a regex read of import statements, beside the parser's (parse.mjs). A relative specifier resolves on disk;
# an @/ ~/ #/ alias by its tail when exactly one file ends with it; any other is not followed. Upgrade: component-usage
# writes each render site's owner part and target file, and this pass goes.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import file_scope
_profile = file_scope.stored_profile(ROOT)[0]
_EXT = re.compile(r"\.(tsx|jsx|ts|js|astro)$")
SRC = {}
# meta.roots comes from a file the repo can commit: it passes the same check as workbench.json roots
_lim = []
for _r in file_scope._inside(ROOT, (usage_doc.get("meta") or {}).get("roots") or [], _lim) or _profile.get("scanRoots") or ["."]:
    for _d, _dirs, _names in os.walk(os.path.join(ROOT, _r)):
        _dirs[:] = sorted(x for x in _dirs if x not in ("node_modules", "dist", "build") and not x.startswith("."))
        for _n in sorted(_names):
            _f = os.path.normpath(os.path.relpath(os.path.join(_d, _n), ROOT))
            if _EXT.search(_n) and not _n.endswith(".d.ts") and file_scope.scope_of(_f, _profile) in ("app", "mounted"):
                if file_scope.readable(os.path.join(ROOT, _f), ROOT):
                    SRC[_f] = file_scope.read_safe(os.path.join(ROOT, _f), ROOT)
_stem = lambda f: re.sub(r"/index$", "", _EXT.sub("", f))
_by_stem, _by_tail = {}, {}
for _f in SRC:
    _by_stem.setdefault(_stem(_f), _f)
    _segs = _stem(_f).split("/")
    for _k in range(1, len(_segs) + 1):
        _by_tail.setdefault("/".join(_segs[-_k:]), set()).add(_f)
unresolved_specs = set()
# The project's own alias maps: tsconfig `paths` (mastodon: "mastodon/*" -> app/javascript/mastodon/*) and package.json
# `imports` (actual: "#components/*" -> ./src/components/*.tsx), from the root and each scan root's nearest folder.
def _loose_json(path):
    t = file_scope.read_safe(path, ROOT)   # a link to /dev/zero or out of the project is not read
    t = re.sub(r'("(?:\\.|[^"\\])*")|//[^\n]*|/\*.*?\*/', lambda m: m.group(1) or "", t, flags=re.S)
    try:
        return json.loads(re.sub(r",(\s*[}\]])", r"\1", t))
    except ValueError:
        return {}
ALIASES = []                                                     # (key, target): a key with `*` maps a prefix
for _top in {"."} | {os.path.normpath(r) for r in (_profile.get("scanRoots") or [])}:
    _d = _top
    while True:
        for _cfg in ("tsconfig.json", "jsconfig.json"):
            _o = (_loose_json(os.path.join(ROOT, _d, _cfg)).get("compilerOptions") or {})
            _base = os.path.join(_d, _o.get("baseUrl") or ".")
            for _k, _v in (_o.get("paths") or {}).items():
                if _v: ALIASES.append((_k, os.path.normpath(os.path.join(_base, _v[0]))))
        for _k, _v in ((_loose_json(os.path.join(ROOT, _d, "package.json")).get("imports") or {}).items()):
            _v = _v.get("default") if isinstance(_v, dict) else _v
            if isinstance(_v, str): ALIASES.append((_k, os.path.normpath(os.path.join(_d, _v))))
        if _d in ("", "."): break
        _d = os.path.dirname(_d) or "."
# the repo's own workspace packages (documenso `@documenso/ui/primitives/tooltip`, actual `@actual-app/components/view`):
# a bare specifier that names one is app code, not an outside package. Its `exports` keys, then name/* on the folder and src/.
for _top in ("packages", "apps"):
    _tp = os.path.join(ROOT, _top)
    for _p in (sorted(os.listdir(_tp)) if os.path.isdir(_tp) else []):
        _pj = _loose_json(os.path.join(_tp, _p, "package.json"))
        _nm, _dir = _pj.get("name"), os.path.join(_top, _p)
        if not _nm: continue
        for _k, _v in ((_pj.get("exports") or {}).items() if isinstance(_pj.get("exports"), dict) else ()):
            _v = (_v.get("import") or _v.get("default")) if isinstance(_v, dict) else _v
            if isinstance(_v, str) and _k.startswith("."): ALIASES.append((_nm + _k[1:], os.path.normpath(os.path.join(_dir, _v))))
        ALIASES += [(_nm + "/*", os.path.join(_dir, "*")), (_nm + "/*", os.path.join(_dir, "src", "*")), (_nm, os.path.join(_dir, "index")), (_nm, os.path.join(_dir, "src", "index"))]
ALIASES = sorted(set(ALIASES), key=lambda kv: -len(kv[0]))       # the longest key first, as Node and tsc pick it
def _by_alias(spec):
    for k, v in ALIASES:
        if "*" in k:
            pre, post = k.split("*", 1)
            if spec.startswith(pre) and spec.endswith(post) and len(spec) >= len(pre) + len(post):
                hit = _by_stem.get(_stem(v.replace("*", spec[len(pre):len(spec) - len(post) or None], 1)))
                if hit: return hit
        elif spec == k:
            hit = _by_stem.get(_stem(v))
            if hit: return hit
    return None
def resolve(frm, spec):
    if spec.startswith("."):
        hit = _by_stem.get(_stem(os.path.normpath(os.path.join(os.path.dirname(frm), spec))))
    elif _by_alias(spec):
        hit = _by_alias(spec)
    else:
        m = re.match(r"^[@~#]/(.+)$", spec)
        if not m:
            return None                                          # a package: not app code
        hits = _by_tail.get(_stem(m.group(1).rstrip("/")), set())
        if len(hits) > 1 and len({_stem(h) for h in hits}) == 1:   # `lab/View2D`: View2D.tsx before View2D/index.ts, as tsc resolves it
            hits = {h for h in hits if not re.search(r"/index\.\w+$", h)} or hits
        hit = next(iter(hits)) if len(hits) == 1 else None
    if not hit:
        unresolved_specs.add((frm, spec))
    return hit

IMPORT_RE = re.compile(r"""\bimport\s+(?!type\s)([\w$*{}\s,]+?)\s+from\s*['"]([^'"]+)['"]""")
DYN_RE = re.compile(r"""\bimport\(\s*['"]([^'"]+)['"]\s*\)(?:\s*\.then\(\s*\(?\s*(\w+)\s*\)?\s*=>\s*(?:\(\s*\{\s*default\s*:\s*)?\2\.(\w+))?""")
# A comment is no import, no render and no declaration: a block, an HTML or a line comment is blanked, its line breaks
# kept, so every offset and line stays where it was. `://` (a URL) and a `//` right after a word or a quote is no comment.
# A one-line quoted string is kept as it is, and no comment starts inside it: `path="/reports/*"` opened a block comment
# that blanked the rest of actual's FinancesApp.tsx, its routes and its renders.
COMMENT_RE = re.compile(r"""("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|<!--.*?-->|/\*.*?\*/|(?<![:\w'"`\\])//[^\n]*""", re.S)
_line = lambda text, at: text.count("\n", 0, at) + 1
BARE = {f: COMMENT_RE.sub(lambda m: m.group(1) if m.group(1) is not None else re.sub(r"[^\n]", " ", m.group(0)), t) for f, t in SRC.items()}
def _clause(c):
    """`X, { A, B as C, type D }` / `* as NS` → {local: imported}; `default` for a default import."""
    names = {}
    brace = re.search(r"\{([^}]*)\}", c)
    if brace:
        for part in brace.group(1).split(","):
            a, _, b = part.strip().partition(" as ")
            if a and not a.startswith("type "):
                names[(b or a).strip()] = a.strip()
        c = c[:brace.start()] + c[brace.end():]
    ns = re.search(r"\*\s*as\s+([\w$]+)", c)
    if ns:
        names[ns.group(1)] = "*"
        c = c[:ns.start()] + c[ns.end():]
    d = re.match(r"\s*([\w$]+)", c)
    if d:
        names[d.group(1)] = "default"
    return names
all_imports, dyn, importers_of = {}, {}, {}                     # all_imports: file → [(names, target file or None, line)]
for _f, _t in BARE.items():
    _fm = re.match(r"\s*---\n.*?\n---", _t, re.S) if _f.endswith(".astro") else None
    _code = _t if not _f.endswith(".astro") else (_fm.group(0) if _fm else "")   # an .astro file imports in its frontmatter
    for m in IMPORT_RE.finditer(_code):
        T = resolve(_f, m.group(2))
        # None: a package (no app part), or a relative or alias specifier this pass did not resolve (a barrel, a file
        # outside the roots), which falls back to the name's own file
        all_imports.setdefault(_f, []).append((_clause(m.group(1)), T if T else (None if re.match(r"^(\.|[@~#]/)", m.group(2)) else False), _line(_t, m.start())))
        if T:
            importers_of.setdefault(T, []).append((_f, _clause(m.group(1))))
    for m in DYN_RE.finditer(_code):
        T = resolve(_f, m.group(1))
        if T:
            # the handle it is bound to (`const Chart = dynamic(() => import("./chart"))`): its tags are the renders
            h = re.search(r"(?:const|let|var)\s+([A-Z][\w$]*)\s*(?::[^=]*)?=\s*(?:React\.)?(?:lazy|dynamic|loadable)\s*(?:<[^>]*>)?"
                          r"\(\s*(?:async\s*)?\(\s*\)\s*=>\s*(?:\{\s*return\s+)?$", _code[max(0, m.start() - 200):m.start()])
            dyn.setdefault(_f, []).append((T, m.group(3), _line(_t, m.start()), h.group(1) if h else None))
imports = {f: [(n, T, at) for n, T, at in xs if T] for f, xs in all_imports.items()}

# The parts a file declares, each with its declaring line: the usage scan's, and a top-level declaration of a name the scan
# knows that it keyed to another file (two files declare `Page`, `BarGaugeCell`, `ExportButton`).
DECL_RE = re.compile(r"^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Z][A-Z0-9$]*[a-z][\w$]*)", re.M)
_known = set(usage) | {n for _, n in decl_nodes}
# A name another file imports by name from a .ts/.js module and writes as a tag is a part of that module: the usage scan
# reads no .ts file, so actual's `export function InitialFocus` (component-library/src/InitialFocus.ts) was no node and
# `<InitialFocus>` no child (g7). Only a function is one: `export const EditorJotaiProvider = jotai.Provider`
# (excalidraw editor-jotai.ts) is a library's provider, no part of the module.
_tag_imported = {}                                               # module → {name another file imports and tags}
for _T, _xs in importers_of.items():
    if not _T.endswith((".tsx", ".jsx", ".astro")):
        for _f, _names in _xs:
            _tag_imported.setdefault(_T, set()).update(i for l, i in _names.items() if i not in ("default", "*")
                                                         and re.search(r"<" + re.escape(l) + r"(?=[\s/>])", BARE.get(_f, "")))
_FN = re.compile(r"\s*(?:<[^;{}()]*?>\s*)?\(|\s*(?::[^=]*)?=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]*)?=>")
parts_of = {}                                                    # file → {name: declaring line or None}
for (_f, _n), _ln in decl_nodes.items():
    parts_of.setdefault(_f, {})[_n] = _ln
for _f, _b in BARE.items():
    for m in DECL_RE.finditer(_b):
        # `const X = dynamic(() => import("./x"))` is a handle on the part in ./x, not a part of this file; a loader the
        # router mounts (`export function CollectionDetail() { return import("../detail").then(…) }`, mastodon
        # async-components.ts) is a part, the parent of what its import() names (g6; Explore was one by its name only)
        if ((m.group(1) in _known or (m.group(1) in _tag_imported.get(_f, ()) and _FN.match(_b, m.end())) or re.match(r"\s*\(\s*\)\s*\{\s*return\s+import\(", _b[m.end():])) and not (parts_of.get(_f) or {}).get(m.group(1))
                and not re.match(r"\s*(?::[^=]*)?=\s*(?:React\.)?(?:lazy|dynamic|loadable)\s*[(<]", _b[m.end():])):
            parts_of.setdefault(_f, {})[m.group(1)] = _line(_b, m.start())
# A part the file keeps to itself (`const LibraryMenuContent = memo(…)`, excalidraw; `const ActiveRoomDialog = (…) =>`) is
# a part when the same file renders it as a tag: its renders are its own, and the part that writes its tag is its parent.
# A class component counts (mastodon media_gallery.jsx `class Item extends PureComponent`, whose tags were MediaGallery's),
# a generic arrow too (`const AccountEditItemButtons = <Item extends AnyItem>({…}) =>`), and so does the part a default
# export wraps in a HOC (`export default connect(m)(injectIntl(UI))`, written as no tag in its file).
def _wrapped_default(b):
    """The part `export default hoc(…)(Name)` hands on: the last capitalised name in the statement that `b` declares."""
    m = re.search(r"^export\s+default\s+(?!async\b|function\b|class\b)([\w$.]+)\s*\(([^;]*)", b, re.M)
    ns = re.findall(r"(?<![\w$.])([A-Z][\w$]*)(?![\w$.])", m.group(2)[:400] if m else "")
    for n in (ns if m and m.group(1) == "Object.assign" else reversed(ns)):    # Object.assign(Root, { Item }) is Root
        if re.search(r"^(?:export\s+)?(?:const|let|var|function\*?|class)\s+" + re.escape(n) + r"\b", b, re.M):
            return n
    return None
# ── The TypeScript graph (option A): edges from the project's own checker ──
# ts-graph.mjs resolves every JSX tag, import(), import.meta.glob file and value use to its declaring `file#Name` through
# renamed imports, barrels and namespace members, with the use's file:line. It runs only on a trusted project with its
# own typescript (parse.mjs's loader, SECURITY.md). With it, a .ts/.tsx/.js/.jsx file's edges are the checker's, and the
# regex read above stays only for the files the checker does not read (.astro). Without it: the regex read, and a limits
# line that names why.
TS_GRAPH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ts-graph.mjs")
_TS_EXT = re.compile(r"\.(tsx?|jsx?|mjs|cjs)$")
def _ts_graph():
    files = sorted(f for f in SRC if _TS_EXT.search(f) and not f.endswith(".d.ts"))
    if not files:
        return None, "no .ts, .tsx, .js or .jsx file under the scan roots"
    if not os.path.exists(TS_GRAPH):
        return None, "ts-graph.mjs is not beside build-component-pages.py"
    try:
        run = subprocess.run(["node", TS_GRAPH, ROOT], input=json.dumps(files), capture_output=True, text=True, timeout=900)
    except FileNotFoundError:
        return None, "node is not on PATH"
    except subprocess.TimeoutExpired:
        return None, "ts-graph.mjs ran longer than 900 s"
    if run.returncode == 3:
        return None, "the project is not on the trust list or has no typescript of its own, so its checker was not loaded"
    if run.returncode != 0:
        return None, "ts-graph.mjs failed: " + (run.stderr.strip().splitlines() or ["no message"])[-1][:200]
    try:
        return json.loads(run.stdout), None
    except json.JSONDecodeError:
        return None, "ts-graph.mjs printed no JSON"
TSG, TSG_WHY = _ts_graph()
TS_FILES = {f for f in SRC if _TS_EXT.search(f) and not f.endswith(".d.ts")} if TSG else set()
# A member a file attaches (`TabTriggers: DefaultTabTriggers` in Object.assign, `Card.Title = CardTitle`) is a part too, and
# so is a named function a member is set to (`PostItem.Skeleton = function PostItemSkeleton()`, taxonomy): `<X.M>` renders
# it, not X (g6). A type annotation may hold `=>` (`: FC<{ onToggle: () => void }>`), and forwardRef may take type
# arguments (`React.forwardRef<A, B>(…)`), and any wrapper call may hold the arrow (`withInternalFallback("Name", (p) => …)`):
# mastodon StatusWarningDisplay, taxonomy AlertDialogOverlay, excalidraw TTDDialogBase (g6).
# limit: the annotation is read up to 2000 characters, and a wrapper's first argument may be one string; a type with
# `=` (a default type argument) or a wrapper that takes the arrow later is not read. Upgrade: the parser's declarations.
_MEMBER_FN = re.compile(r"^[\w$]+\.[A-Z][\w$]*\s*=\s*function\s+([A-Z][\w$]*)", re.M)
LOCAL_PARTS = {}
for _f, _b in BARE.items():
    if not _f.endswith((".tsx", ".jsx")):
        continue
    _w = _wrapped_default(_b)
    for m in DECL_RE.finditer(_b):
        _n = m.group(1)
        # regex path only: with the checker graph, the usage scan's declarations say which member is a part, and a
        # member tag whose member is none draws its head (ts-graph `head`)
        _member_of = not TSG and (re.search(r"^[\w$]+\.[A-Z][\w$]*\s*=\s*" + re.escape(_n) + r"\s*;?\s*$", _b, re.M)
                      or ("Object.assign(" in _b and re.search(r"^\s*[A-Z][\w$]*\s*:\s*" + re.escape(_n) + r"\s*,?\s*$", _b, re.M)))
        # a name another file declares too is still this file's part when this file declares it (excalidraw HelpDialog's
        # `const Section = (…) =>` beside components/Section.tsx, mastodon followers' `const EmptyMessage: FC = …`): only the
        # usage scan's own declaration of it here keeps it out (g7). A wrapper call may take a named function
        # (`const TransactionEditInner = memo<P>(function TransactionEditInner(…`, actual).
        if ((_n not in (parts_of.get(_f) or {}) or (_f, _n) not in decl_nodes) and (_n == _w or _member_of or re.search(r"<" + re.escape(_n) + r"(?=[\s/>.])", _b))
                and not re.match(r"\s*(?::[^=]*)?=\s*(?:React\.)?(?:lazy|dynamic|loadable)\s*[(<]", _b[m.end():])   # a handle, not a part
                and re.match(r"\s*(?::(?:[^=]|=>){0,2000})?=(?!>)\s*(?:[\w$.]+\s*(?:<[^;{}()]*?>)?\s*\(\s*(?:[\x22'][^\x22'\n]*[\x22']\s*,\s*)?)?(?:<[^;{}()]*?>\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]*)?=>"
                             r"|\s*(?::[^=]*)?=\s*(?:[\w$.]+\s*(?:<[^;{}()]*?>)?\s*\(\s*)+(?:async\s+)?function\b"
                             r"|\s*(?:<[^;{}()]*?>\s*)?\(|\s+extends\s+(?:React\.)?(?:Immutable)?(?:Pure)?Component\b", _b[m.end():])):
            parts_of.setdefault(_f, {})[_n] = _line(_b, m.start()); LOCAL_PARTS.setdefault(_f, set()).add(_n)
    for m in _MEMBER_FN.finditer(_b):
        if m.group(1) not in (parts_of.get(_f) or {}):
            parts_of.setdefault(_f, {})[m.group(1)] = _line(_b, m.start()); LOCAL_PARTS.setdefault(_f, set()).add(m.group(1))
def _derived_is_part(f, n):
    """A name made from a file name is a part only for an .astro file or a page (the whole file), a file this pass did not
    read, or a file that declares that name. UseTimeSync for useTimeSync.ts names no part."""
    return (f.endswith(".astro") or is_page_file(f) or f not in SRC
            or bool(re.search(r"\b(?:function\*?|const|let|var|class)\s+" + re.escape(n) + r"\b", BARE[f])))
_PLAIN = {}
_REACT_CLASS = re.compile(r"^(?:React\.)?(?:Immutable)?(?:Pure)?Component$")   # mastodon: ImmutablePureComponent
def _plain_classes(f):
    """Classes of `f` that extend no React component (`class WideNoChartLayout extends BigValueLayout`, or no class at all:
    excalidraw `export class ActionManager {`): no part."""
    if f not in _PLAIN:
        _PLAIN[f] = {m.group(1) for m in re.finditer(r"\bclass\s+([\w$]+)(?:\s*<[^{]*?>)?(?:\s+extends\s+([\w$.]+))?[^{;]*\{", BARE.get(f, ""))
                     if not _REACT_CLASS.match(m.group(2) or "")}
    return _PLAIN[f]
# A context is no part: `export const SidebarContext: React.Context<…> = React.createContext<…>(…)` is read through a
# hook or written as <SpanRawContext.Provider>, and draws nothing of its own.
_CONTEXT_RE = re.compile(r"\b(?:const|let|var)\s+([\w$]+)\s*(?::[^=]*)?=\s*(?:React\.)?createContext\b")
_CTX = {}
def _contexts(f):
    if f not in _CTX:
        _CTX[f] = set(_CONTEXT_RE.findall(BARE.get(f, "")))
    return _CTX[f]
_COMPONENT_NAME = re.compile(r"^[A-Z][A-Z0-9$]*[a-z]")         # Button, UIShell; not LUCIDE_GLYPHS or measureParts
def names_in(f):
    """The parts `f` declares, in line order; a file that declares none is one part named from its path."""
    # a name in capitals is a part when the usage scan declared it in this file and saw it written as a tag (umami
    # `export function UTM`, rendered by UTMPage); `export const SIZES = [1, 2]` is none
    own = {n: ln for n, ln in (parts_of.get(f) or {}).items()
           if (_COMPONENT_NAME.match(n) or ((f, n) in decl_nodes and n in usage)) and n not in _plain_classes(f) and n not in _contexts(f)}
    if own:
        return sorted(own, key=lambda n: (own[n] or 0, n))
    if (f.endswith((".tsx", ".jsx", ".astro")) and _derived_is_part(f, derive_name(f)) and derive_name(f) not in _contexts(f)
            and derive_name(f) not in _plain_classes(f)):
        return [derive_name(f)]
    return []
def default_of(f):
    """The part `f`'s default export is: `export default function X`, `export default X;`, or the part a wrapper call hands
    on (`export default React.memo(LinkCard)` is LinkCard, not React: linkwarden); else its one part."""
    b = BARE.get(f, "")
    m = (re.search(r"export\s+default\s+(?:async\s+)?(?:function\*?|class)\s+([A-Z][\w$]*)", b)
         or re.search(r"^export\s+default\s+([A-Z][\w$]*)\s*;?\s*$", b, re.M))
    own = names_in(f)
    return m.group(1) if m else (_wrapped_default(b) or (own[0] if len(own) == 1 else None))
canon = {n: os.path.normpath(f) for n, f in name2file.items() if f}
declared_at = usage_doc.get("declaredAt") or {}
_has_part = lambda f: any((parts_of.get(f) or {}).get(n) for n in names_in(f))   # declares a part, with its line
spans = {f: sorted((ps[n], n) for n in names_in(f) if ps.get(n)) for f, ps in parts_of.items()}
spans = {f: s for f, s in spans.items() if len(s) > 1}           # file → [(declaring line, name)], for a file with 2+ parts
def owner(f, line):
    """The part of `f` whose span (its declaring line up to the next part's) holds `line`; None before the first part."""
    own = None
    for at, n in spans.get(f, []):
        if at <= line:
            own = n
    return own
_TOPNAME = re.compile(r"^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:(?:const|let|var|function\*?|class)\s+|[\w$]+\.[A-Z][\w$]*\s*=\s*function\s+)([\w$]+)", re.M)
_tops = {}
def tops(f):
    """`f`'s top-level declarations, [(line, name)]."""
    if f not in _tops:
        b = BARE.get(f, "")
        _tops[f] = [(_line(b, m.start()), m.group(1)) for m in _TOPNAME.finditer(b)]
    return _tops[f]
def owners(f, line):
    """The parts of `f` an edge at `line` belongs to: the part whose declaration holds it; every part for a module-level
    edge (an import line). A line in a top-level helper (`const renderLoading = (id) => <DrawerLoading />`, `const VIEWS =
    {…}`) belongs to no part: the helper is the direct renderer, and its users only name it (g6 mastodon MultiColumnContent)."""
    parts = names_in(f)
    if line is None or f not in SRC or not _has_part(f):         # an .astro file or a page named by its path: one part
        return parts
    cur = None
    for ln, n in tops(f):
        if ln <= line:
            cur = n
    if cur is None or cur in parts:
        return [cur] if cur else parts
    # a part that wraps the helper (`export const ColorPicker = memo(ColorPickerComponent, eq)`) is that helper
    return [p for p in parts if re.search(r"^(?:export\s+)?(?:const|let|var)\s+" + re.escape(p) + r"\s*(?::[^=]*)?=\s*(?:[\w$.]+\s*(?:<[^;{}()]*?>)?\s*\(\s*)+"
                                          + re.escape(cur) + r"\s*[,)]", BARE[f], re.M)]
def span_text(f, nm):
    """The source of part `nm` of `f`: its declaring line up to the next part's; the whole file for a file with one part."""
    s, b = spans.get(f), BARE.get(f, "")
    if not s or nm not in {n for _, n in s}:
        return b
    lines = b.split("\n")
    at = dict((n, ln) for ln, n in s)[nm]
    nxt = min((ln for ln, _ in s if ln > at), default=len(lines) + 1)
    return "\n".join(lines[at - 1:nxt - 1])

rend = {}
for (_kf, b), u in usage_entries:
    for f in u.get("files") or []:
        rend.setdefault(os.path.normpath(f), set()).add(b)
def _bound(f, local):
    """The import that binds `local` in `f`: (imported name, target file / None unresolved / False package, line)."""
    for names, T, at in all_imports.get(f, []):
        if local in names:
            return names[local], T, at
    return None
_REEXPORT_RE = re.compile(r"""\bexport\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]""")
def from_package(T, name):
    """Whether module `T` hands `name` on from a package (`export { Bar } from "recharts"` in components/ui/chart.tsx): then
    the name is that package's, never a project part of the same name in another file (next16 AssemblyWireframe's Bar)."""
    return any(not re.match(r"^(\.|[@~#]/)", m.group(2)) and name in _clause("{" + m.group(1) + "}")
               for m in _REEXPORT_RE.finditer(BARE.get(T, "")))
_EXPORT_LIST_RE = re.compile(r"""\bexport\s*\{([^}]*)\}(?!\s*from)""")
_STAR_RE = re.compile(r"""\bexport\s*\*\s*from\s*['"]([^'"]+)['"]""")
def follow(T, name, seen=None, trail=None):
    """The part `name` of module `T` is, through the re-exports its source text shows: `export { A as B } from "./a"`,
    `import A from "./a"` then `export { A as B }` or `export { B }`, `export const B = A`, `export * from "./a"`
    (excalidraw index.tsx hands FooterCenter on as Footer). None when the text shows no chain to a part. `trail` collects
    the modules the walk reads, for `_link_line`."""
    seen = seen if seen is not None else set()
    if name == "default":
        name = default_of(T) if T else None
    if not T or not name or (T, name) in seen or T not in BARE:
        return None
    seen.add((T, name))
    if name in names_in(T):
        return (T, name)
    if trail is not None:                                        # a module that hands the name on: a link
        trail.append(T)
    b = BARE[T]
    for m in _REEXPORT_RE.finditer(b):
        imp = _clause("{" + m.group(1) + "}").get(name)
        if imp:
            return follow(resolve(T, m.group(2)), imp, seen, trail)
    local = next((c[name] for c in (_clause("{" + m.group(1) + "}") for m in _EXPORT_LIST_RE.finditer(b)) if name in c), None)
    a = re.search(r"^export\s+const\s+" + re.escape(name) + r"\s*=\s*([A-Z][\w$]*)\s*;?\s*$", b, re.M)
    local = local or (a.group(1) if a else name)
    if local in names_in(T):
        return (T, local)
    hit = _bound(T, local)
    if hit and hit[1] and hit[0] != "*":
        return follow(hit[1], hit[0], seen, trail)
    for m in _STAR_RE.finditer(b):
        r = follow(resolve(T, m.group(1)), name, seen, trail)
        if r:
            return r
    return None
def _link_line(trail, node):
    """Evidence for a part reached through re-exports or members: the last line naming it in the last link module the walk
    read (`export { FooterCenter as Footer }`, `Sidebar.Tab = SidebarTab`), or None."""
    for T in reversed(trail):
        # the part's own declaration is no link (documenso `<SignFieldNameDialog.Root />`: line 29 `export const
        # SignFieldNameDialog = createCallable(…)` was cited as an import, g6; `Item.Skeleton = function ItemSkeleton`
        # declares too): the head's import line stands instead
        hits = [h for h in re.finditer(r"(?<![\w$])" + re.escape(node[1]) + r"(?![\w$])", BARE.get(T, ""))
                if not re.search(r"\b(?:const|let|var|function\*?|class)\s+$", BARE[T][BARE[T].rfind("\n", 0, h.start()) + 1:h.start()])]
        if hits:
            return (T, _line(BARE[T], hits[-1].start()))
    return None
def target(f, b):
    """The node `<b>` in `f` is, with the line of the import that brings it in: the file the import names, when that file
    declares it; else the name's own file (a barrel re-export, a specifier this pass did not resolve); the part `f`
    declares. None for a package import, or for a name `f` neither imports nor declares: a local variable or a prop
    (`{ icon: Icon }` then `<Icon />`) is not the part of that name."""
    hit = _bound(f, b)
    if hit:
        imp, T, at = hit
        if T is False or imp == "*":
            return None
        name = (default_of(T) or b) if imp == "default" and T else (b if imp == "default" else imp)
        if T and name in names_in(T):
            return (T, name), at
        trail = []
        via = follow(T, name, trail=trail) if T else None        # a barrel's renamed re-export: the part it names
        if via:
            return via, (_link_line(trail, via) if via[1] != name else None) or at   # a same name: the import names it
        if T and from_package(T, name):
            return None
        return ((canon.get(name), name), at) if canon.get(name) else None
    return ((f, b), None) if b in names_in(f) else None
_tag = lambda name: re.compile(r"<" + re.escape(name) + r"(?=[\s/><])")   # `<Tabs<T> …>`: a generic tag too
def _alias_sites(f, local):
    """Where `f` writes a file-local alias of `local` as a tag: `const MemoChart = memo(Chart)` then `<MemoChart>` renders
    Chart (umami BarChart, g7). limit: one wrapper chain whose first argument is the name, on one statement; an
    alias of an alias or `connect(m)(X)` is not read. Upgrade: the checker graph resolves the alias on a trusted repo."""
    bare = BARE.get(f, "")
    al = re.findall(r"^(?:export\s+)?(?:const|let|var)\s+([A-Z][\w$]*)\s*(?::[^=]*)?=\s*(?:[\w$.]+\s*(?:<[^;{}()]*?>)?\s*\(\s*)+"
                    + re.escape(local) + r"\s*[,)]", bare, re.M)
    return [m.start() for a in al if a != local and a not in names_in(f) for m in _tag(a).finditer(bare)]
_TOP = re.compile(r"^(?:export\s|const\s|let\s|var\s|function\s|class\s|type\s|interface\s|async\s)", re.M)
def binding_text(T, name):
    """The declaration of `name` in module `T`, up to the next top-level statement: what a value import of it brings."""
    b = BARE.get(T, "")
    m = (re.search(r"^export\s+default\b", b, re.M) if name == "default"
         else re.search(r"^(?:export\s+)?(?:const|let|var|function\*?|class)\s+" + re.escape(name) + r"\b", b, re.M))
    if not m:
        return ""
    n = _TOP.search(b, m.end())
    return b[m.start():n.start() if n else len(b)]

def binding_closure(T, name):
    """`binding_text` of `name`, with the text of every other top-level value of `T` it names, transitively."""
    tops = set(_TOPNAME.findall(BARE.get(T, ""))) - set(names_in(T))
    seen, stack, texts = set(), [name], []
    while stack:
        n = stack.pop()
        if n in seen:
            continue
        seen.add(n)
        t = re.sub(r"\"(?:\\.|[^\"\\\n])*\"|'(?:\\.|[^'\\\n])*'", '""', binding_text(T, n))   # a name in a string is no reference
        texts.append(t)
        stack += [w for w in set(re.findall(r"[\w$]+", t)) & tops if w not in seen]
    return "\n".join(texts)

_DESTRUCT = re.compile(r"(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*(?:await\s+)?$")
_HANDLE = re.compile(r"(?:const|let|var)\s+[A-Z][\w$]*\s*(?::[^=]*)?=\s*(?:await\s+)?$")
def _draws(bare, at):
    """What the use of a registry value at `at` does with what it holds. 0: nothing drawn: `const { fallback } =
    skeletonFor(slot)` takes a flag out and calls or tags none of the names it takes (next16 ComponentDrawn). 2: it draws:
    a name it takes out is called or written as a tag (`const { render } = …; render()`), or the result is bound to a
    component handle (`const V = viewFor(k)`). 1: any other use passes a value on (`registerAction(createUndoAction(h))`,
    `const icon = getFontFamilyIcon(f)`, `getToolShortcut("x")`, excalidraw): the parts the value names are on this file's
    pages, but this file is no parent of them (a part named only as a value).
    Since g6 only 0 against the rest matters on this path: a nonzero use is a use (usedByFiles), never a child or a page.
    limit: one statement shape, read back to its `const` on the same line; a destructured name passed on to a
    child is not followed. Upgrade: a data-flow pass on the syntax tree."""
    head = bare[max(0, bare.rfind("\n", 0, at) + 1):at]
    if re.match(r"\s*export\s+default\b", head):
        return 3                         # `export default injectIntl(X)`: a HOC wraps X, so X draws no part the HOC writes
    if _HANDLE.search(head):
        return 2
    m = _DESTRUCT.search(head)
    if not m:
        return 1
    locs = [x.split("=")[0].split(":")[-1].strip(" .\n") for x in m.group(1).split(",")]   # `{ render: R, ok = 1 }` → R, ok
    return 2 if any(re.search(r"(?<![\w$.])" + re.escape(n) + r"\s*\(|<" + re.escape(n) + r"\b", bare) for n in locs if n) else 0

def _member(f, head, chain, depth=0, trail=None):
    """Where `<head.A.B>` in `f` lands: ((file, name), False) for a part, ((file, None), True) for a namespace (`import * as
    DefaultItems`), or None. A member that names nothing stops the walk at the part reached so far.
    limit: an Object.assign member is read by its `Name: Value` or shorthand `Name,` line anywhere in a file that calls
    Object.assign. Upgrade: the checker graph (ts-graph.mjs) resolves members on a trusted project. `trail` collects the
    modules the walk reads, for `_link_line`."""
    trail = trail if trail is not None else []
    hit = _bound(f, head)
    if hit and hit[0] == "*":
        if not hit[1]:
            return None
        cur, ns = (hit[1], None), True
    elif hit:
        if not hit[1]:
            return None
        h = hit[0] if hit[0] != "default" else default_of(hit[1])
        cur, ns = (follow(hit[1], h, trail=trail) if h else None) or (hit[1], h), False
    elif head in names_in(f):
        cur, ns = (f, head), False
    else:
        return None
    for M in chain:
        if ns:
            r = follow(cur[0], M, trail=trail)
            if not r:
                return None
            cur, ns = r, False
            continue
        T = cur[0]
        trail.append(T)
        if M in names_in(T):
            cur = (T, M)
            continue
        b2 = BARE.get(T, "")
        a = (re.search(r"\b[\w$]+\." + re.escape(M) + r"\s*=\s*([A-Z][\w$.]*)\s*;?\s*$", b2, re.M)
             or re.search(r"\b[\w$]+\." + re.escape(M) + r"\s*=\s*function\s+([A-Z][\w$]*)", b2)
             or re.search(r"\bObject\.assign\([^)]*?\b" + re.escape(M) + r"\s*:\s*([A-Z][\w$.]*)", b2, re.S)
             or ("Object.assign(" in b2 and re.search(r"^\s*" + re.escape(M) + r"\s*(?::\s*([A-Z][\w$.]*))?\s*,?\s*$", b2, re.M)))
        st = _member(T, (a.group(1) or M).split(".")[0], (a.group(1) or M).split(".")[1:], depth + 1, trail) if a and depth < 6 else None
        if not st or (not st[1] and st[0][1] not in names_in(st[0][0])):
            break
        cur, ns = st
    return cur, ns

# file → [(line or None, node, evidence)]. `line` places the edge in a part of the file (None: every part). `evidence` is
# (file, line) of the import that brings the node in, or None for a part the file declares itself. file_edges are renders
# (parent and child); file_values are parts the file reaches only as a value: no parent and no page, only a use (g6).
file_edges, file_values = {}, {}
for f in sorted(set(rend) | set(SRC)):
    bare = BARE.get(f)
    out = file_edges.setdefault(f, [])
    if bare is None:                                             # a file this pass did not read: the usage scan's word
        out += [(None, (canon.get(b), b), None) for b in sorted(rend.get(f, ()))]
        continue
    keyed = set()
    for b in sorted(rend.get(f, ())):
        hit = target(f, b)
        # a tag is a render; a name used only as a value (`render: TooltipTrigger`, `X.Legend = Legend`,
        # `children.type === RadioButtonGroup`) is no child, and a tag inside a comment is none either
        sites = [m.start() for m in _tag(b).finditer(bare)] + _alias_sites(f, b)
        if hit and sites:
            keyed.add(b)
            ev = hit[1] if isinstance(hit[1], tuple) else (f, hit[1]) if hit[1] else None   # a tuple: a re-export's line
            out += [(_line(bare, at), hit[0], ev) for at in sites]
    for names, T, at in imports.get(f, []):
        for local, imp in names.items():
            if local in keyed or imp == "*":
                continue
            used = [m.start() for m in _tag(local).finditer(bare)] + _alias_sites(f, local)
            name = default_of(T) if imp == "default" else imp
            if used and name and not (name not in names_in(T) and from_package(T, name)):
                # a render the usage scan keys on no declared name: an aliased default import
                # (`import AuthLayoutTemplate from …/auth-simple-layout` is AuthSimpleLayout), or a render it missed
                trail = []
                node = follow(T, name, trail=trail) or (canon.get(name), name)
                ev = _link_line(trail, node) if name != node[1] else None
                out += [(_line(bare, u), node, ev or (f, at)) for u in used]
            elif not used and name not in names_in(T) and T in SRC:
                # a value that is no part (a component map, a registry, a function that picks a part): the parts its
                # declaration names in its module, through the module's other top-level values, by import or by import(),
                # are reached from where this file uses it. A page file is a route, not a map entry.
                text = binding_closure(T, imp)
                if not text:
                    continue
                uses = [u.start() for u in re.finditer(r"(?<![\w$.])" + re.escape(local) + r"\b", bare) if _line(bare, u.start()) != at]
                kept = [(u, _draws(bare, u)) for u in uses]
                kept = [(u, d) for u, d in kept if d]
                if uses and not kept:                               # it only reads data from the registry
                    continue
                at_use = [(_line(bare, u), d) for u, d in kept] or [(at, 1)]
                hits = [((T, p), None) for p in names_in(T) if re.search(r"(?<![\w$.])" + re.escape(p) + r"\b", text)]
                for n2, T2, at2 in imports.get(T, []):
                    for l2, i2 in n2.items():
                        d2 = i2 if i2 not in ("default", "*") else default_of(T2)
                        if d2 and d2 in names_in(T2) and not is_page_file(T2) and re.search(r"\b" + re.escape(l2) + r"\b", text):
                            hits.append(((T2, d2), (T, at2)))
                for T2, x, at2, h2 in dyn.get(T, []):               # by its handle (`consumer: ConsumerExample`), or inline
                    if (not is_page_file(T2) and _COMPONENT_NAME.match(x or default_of(T2) or "")
                            and (re.search(r"\b" + re.escape(h2) + r"\b", text) if h2 else "import(" in text)):
                        hits.append(((T2, x or default_of(T2)), (T, at2)))
                # a value draws nothing here: even a handle drawn as `<V />` or a registry entry that writes the tag is no
                # render of this file, so the part is no child and gets no page through it (g6 umami BoardProvider)
                for node, ev in hits:
                    for ln, d in at_use:
                        file_values.setdefault(f, []).append((ln, node, ev))
    # a static member written as a tag (`<Card.Heading>`, `<MainMenu.DefaultItems.Socials>`): the member's part, named
    # where the module attaches it (`Card.Heading = CardHeading`, `Object.assign(Modal, { Body: ModalBody })`, a namespace
    # import), through that module's imports and re-exports; when a member is no part (a file-local function), the last
    # part the chain reached is the one rendered (`<Sidebar.Desktop>` is Sidebar)
    for m in re.finditer(r"<([A-Z][\w$]*)((?:\.[A-Z][\w$]*)+)(?=[\s/><])", bare):
        chain = m.group(2)[1:].split(".")
        if chain[-1] in ("Provider", "Consumer"):                # <X.Provider> is a context, not the part X
            continue
        trail = []
        st = _member(f, m.group(1), chain, trail=trail)
        if st and not st[1] and st[0][1] in names_in(st[0][0]):
            hit = _bound(f, m.group(1))
            # evidence names the part: the tag line when the tag spells it (`<MainMenu.DefaultItems.Socials`), else the link
            # that attaches it (`Sidebar.Tab = SidebarTab`), else the head's import line
            ev = ((f, _line(bare, m.start())) if st[0][1] in chain else _link_line(trail, st[0])) or ((f, hit[2]) if hit else None)
            out.append((_line(bare, m.start()), st[0], ev))
    # an import(): at its line; a `const Chart = dynamic(() => import(…))` handle at each `<Chart` tag, so the part that
    # writes the tag renders it (the handle is no helper: documenso PDFViewerLazy's `lazy(() => import("./pdf-viewer"))`)
    for T, x, at, _h in dyn.get(f, []):
        if _COMPONENT_NAME.match(x or default_of(T) or ""):          # `.then((m) => m.LUCIDE_GLYPHS)` brings data, no part
            out += [(ln, (T, x or default_of(T)), (f, at)) for ln in ([_line(bare, m.start()) for m in _tag(_h).finditer(bare)] if _h else [at])]

# A route table's rows `{ component: XPage, protected: true }` (read here, used for the mounts below): page file → guarded.
_ROUTE_VALUE = re.compile(r"\b(?:const|let)\s+([A-Z][\w$]*)\s*=\s*[\w$.?\[\]\"']*[Rr]oute[\w$.?\[\]\"']*\.(?:component|element|Component)\b")
_ROW = re.compile(r"\{[^{}]*?\b(?:component|element)\s*:\s*<?([A-Z][\w$]*)[^{}]*\}")
_rows = {}                                                       # page file → guarded (True) or not
for f, b in BARE.items():
    for m in _ROW.finditer(b):
        hit = _bound(f, m.group(1))
        if hit and hit[1] and is_page_file(hit[1]):
            flag = re.search(r"\b(?:protected|private|requiresAuth|auth)\s*:\s*(true|false)\b", m.group(0))
            _rows[hit[1]] = _rows.get(hit[1], False) or not (flag and flag.group(1) == "false")

# A routed file the framework mounts is a page whether or not the usage scan keyed it (an .astro page it did not read),
# when it renders a part, or (a Next page.tsx) returns JSX of its own: taxonomy app/(marketing)/page.tsx writes only <Link>
# and HTML, and the root layout's parts missed it (g6). A .ts/.js file there is an endpoint, and a file page that
# renders nothing (a redirect) is none a user sees. A page a route table row names is a page even when it renders nothing:
# the row mounts it inside the app shell (react-vite home-page.tsx, `return null`, is protected: true, so AppLayout wraps it).
# limit: "JSX of its own" is a `return <` or `=> <` in the page's text; a page that returns JSX through a variable is
# still none. Upgrade: the parser's returns.
_page_norm = {os.path.normpath(pf) for pf in usage_pages}
for _f in SRC:
    if _f not in _page_norm and (_f in _rows or (_f.endswith((".tsx", ".jsx", ".astro")) and is_page_file(_f)
            and file_scope.scope_of(_f, _profile) == "mounted" and (any(t[1] for _, t, _ in file_edges.get(_f, []))
                or (re.match(r"page\.[jt]sx$", os.path.basename(_f)) and re.search(r"(?:\breturn\b|=>)\s*\(?\s*<[A-Za-z>]", BARE[_f]))))):
        usage_pages[_f] = []

# ── React Router: a route's element is its page ──
# `<Route path="/custom" element={<ReportBoundary><CustomReport /></ReportBoundary>} />` (actual) or `component={About}`
# (mastodon) mounts the element's parts at that path, and no page file stands for it: every part had no page. The last part
# the element writes is the page, keyed on its file, with the path flows.json read for that row; every part the element
# writes is on that page. An element whose own file declares routes (`/reports/*` → ReportRouter) is a router, not a page:
# its rows are pages of their own.
# limit: the element is read as text, from the row's `<Tag` to the brace that closes `element={`; an element held in a
# variable or built in a loop is not followed. Upgrade: the checker graph names the element of each route row.
ROUTE_PAGES = {}                                                 # page file → {path, access, name, starts}
_route_rows = [r for r in ((flows_doc.get("perScreenRecommendations") or []) if isinstance(flows_doc, dict) else [])
               if isinstance(r, dict) and isinstance(r.get("line"), int) and r.get("path")
               and os.path.normpath(r.get("file") or "") in BARE]
_router_files = {os.path.normpath(r["file"]) for r in _route_rows}
for r in _route_rows:
    rf = os.path.normpath(r["file"]); b = BARE[rf]
    ls = sum(len(x) + 1 for x in b.split("\n")[:r["line"] - 1])   # where the row's line starts
    le = b.find("\n", ls)
    attr = re.compile(r"\b(?:path|index)\b").search(b, ls, le if le >= 0 else len(b))   # the `<Tag` before the row's path
    s = max((m.start() for m in re.finditer(r"<[A-Z][\w$.]*", b[:attr.start() if attr else (le if le >= 0 else len(b))])), default=None)
    nxt = re.compile(r"<[A-Z/]").search(b, s + 1) if s is not None else None
    el = re.compile(r"\b(element|[Cc]omponent)\s*=\s*\{").search(b, s, nxt.start() if nxt else len(b)) if s is not None else None
    if not el:
        continue
    depth, i = 1, el.end()
    while i < len(b) and depth:
        depth += {"{": 1, "}": -1}.get(b[i], 0); i += 1
    text = b[el.end():i - 1]
    # A conditional element (`goBack ? <Button><ArrowLeft/></Button> : …`, actual Titlebar `path="*"`) is no one page: its
    # last tag was an icon. limit: a top-level `?`/`&&` before a tag skips the row; a page chosen inside a
    # helper call is not followed.
    if re.search(r"(\?|&&)\s*\(?\s*<[A-Z]", text):
        continue
    names =re.findall(r"<([A-Z][\w$]*)", text) if el.group(1) == "element" else re.findall(r"^\s*([A-Z][\w$]*)\s*$", text)
    nodes = [t[0] for t in (target(rf, n) for n in names) if t and t[0][0] in SRC]
    if nodes and nodes[-1][0] not in _router_files:
        rp = ROUTE_PAGES.setdefault(nodes[-1][0], {"path": r["path"], "access": r.get("access"), "name": nodes[-1][1], "starts": set()})
        rp["starts"] |= set(nodes)
for _f in ROUTE_PAGES:
    usage_pages.setdefault(_f, [])

def _ts_node(i):
    """The part a checker id `file#Name` is, or None for a holder (a map, a registry, a helper, a context, `<module>`)."""
    f, _, n = i.rpartition("#")
    own = names_in(f)
    if n in own:
        return (f, n)
    d = default_of(f)
    if n == "default" and d in own:
        return (f, d)
    if len(own) == 1 and not _has_part(f) and n in ("default", d):   # a file named by its path (a page): its default
        return (f, own[0])
    return None
_ts_out = {}
for _e in (TSG or {}).get("edges", []):
    _ts_out.setdefault(_e["from"], []).append(_e)
CHILD_KINDS = {"tag", "dynamic", "glob"}
def _ts_links(src):
    """What `src`'s code names, as (part, kind, at, via): directly, or through the holders it uses (a map, a registry, a
    helper function), each hop a checker edge. `via` is the first holder and the kind of the hop into it."""
    res, seen, stack = [], {src}, [(e, None) for e in _ts_out.get(src, [])]
    while stack:
        e, via = stack.pop()
        node = _ts_node(e["to"])
        if node:
            res.append((node, e["kind"], e["at"], via))
            continue
        if e.get("head") and _ts_node(e["head"]):                  # `<Sidebar.Desktop>`, Desktop no part: the head is drawn
            res.append((_ts_node(e["head"]), e["kind"], e["at"], via))
        if e["to"] not in seen:
            seen.add(e["to"])
            stack += [(x, via or (e["to"], e["kind"])) for x in _ts_out.get(e["to"], [])]
    return res
# A render is a tag, an import() or a glob; a part a holder names (a registry value, a helper's tag) is rendered by the
# part that uses the holder, as before. A part named directly as a value (a prop value, an argument, a static) is on
# the namer's pages, but the namer is no parent: it renders nothing by naming it.
_is_child = lambda kind, via: (kind in CHILD_KINDS) if via is None else via[1] != "static"

for _f, _ns in LOCAL_PARTS.items():                              # a same-file render of a local part is an edge
    for _n in _ns:
        file_edges.setdefault(_f, []).extend((_line(BARE[_f], m.start()), (_f, _n), None) for m in re.finditer(r"<" + re.escape(_n) + r"(?=[\s/>.])", BARE[_f]))
# ── The node graph: (file, name) → the nodes its span renders, and back ──
# node_kids: the parts a part renders (parents and children). node_reach: the parts a page walk follows from it.
node_kids, node_parents, node_in = {}, {}, {}                    # node_in: node → [(file, evidence)] of edges into it
ts_uses = {}                                                     # node → [{from, kind, file, line, via?}]: checker uses
node_reach = {}
for kids, edges in ((True, file_edges), (False, file_values)):
    for f, es in edges.items():
        if f in TS_FILES:
            continue
        for line, t, ev in es:
            # a context read by a hook or a <Ctx.Provider> is no child, nor a plain class (`useRef<ActionManager>`, a generic)
            if not t[1] or t[1] in _contexts(t[0]) or t[1] in _plain_classes(t[0]):
                continue
            node_in.setdefault(t, []).append((f, ev))
            for o in (owners(f, line) if f in SRC else names_in(f) or [derive_name(f)]) if kids else ():
                node_reach.setdefault((f, o), set()).add(t)
                node_kids.setdefault((f, o), set()).add(t)
                node_parents.setdefault(t, set()).add((f, o))
node_route = {}                                                  # node → page parts it names as a value (a route table)
for _src in sorted(_ts_out):
    _sn = _ts_node(_src)
    _top = _src.endswith("#<module>")                            # top-level code (main.tsx's render, an entry's exports)
    if not _sn and not _top:
        continue
    for t, kind, at, via in _ts_links(_src):
        if t == _sn and not (kind == "tag" and via is None):        # a part that writes its own tag renders itself (a tree)
            continue
        use = {"from": f"{_sn[0]}#{_sn[1]}" if _sn else _src, "kind": kind, "file": at["file"],
               **({"line": at["line"]} if "line" in at else {"text": at["text"]}), **({"via": via[0]} if via else {})}
        if use not in ts_uses.setdefault(t, []):
            ts_uses[t].append(use)
        if not _sn:                                              # a use, with no part to be its parent: the roots walk it
            continue
        if is_page_file(t[0]) and not (via is None and kind in CHILD_KINDS):
            # a route table row or a map naming a page's part: a page is a route, not a map entry, so the part that reads
            # the table does not draw the page's subtree on its own pages; only an entry's walk follows it, to the pages it
            # mounts. A tag or an import() of a page part (next16 BlockFrame's dynamic login-02/page) is a render.
            node_route.setdefault(_sn, set()).add(t)
            continue
        node_reach.setdefault(_sn, set()).add(t)
        if _is_child(kind, via):
            node_kids.setdefault(_sn, set()).add(t)
            node_parents.setdefault(t, set()).add(_sn)
def node_children(node):
    return node_kids.get(node, set())
import_lines = {}                                                # node → {importing file: line}
# Every import of a part that the file renders or uses as a value. An import whose name the file never writes again (its
# one render is inside a comment: astro5 enterprise.astro:47 in <!-- … -->) is no evidence: the part is not used there.
# A file the checker read gives its own evidence (ts_uses), so its regex import lines are not read.
_NOIMP = {}
def _named_after(f, local):
    if f not in _NOIMP:
        _NOIMP[f] = IMPORT_RE.sub(lambda m: re.sub(r"[^\n]", " ", m.group(0)), BARE[f])
    return bool(re.search(r"(?<![\w$.])" + re.escape(local) + r"\b", _NOIMP[f]))
_LINES = {}
def _name_line(f, at, word):
    """The line of `word` inside the import that starts at line `at`: a multi-line `import {` names each part on its own line."""
    lines = _LINES.setdefault(f, BARE.get(f, "").split("\n"))
    if not (0 < at <= len(lines) and re.match(r"\s*import\b", lines[at - 1])): return at
    for i in range(at - 1, len(lines)):
        if re.search(r"(?<![\w$])" + re.escape(word) + r"\b", lines[i]): return i + 1
        if re.search(r"\bfrom\s*['\"]", lines[i]): break
    return at
for f, xs in imports.items():
    if f in TS_FILES:
        continue
    for names, T, at in xs:
        for local, imp in names.items():
            name = default_of(T) if imp == "default" else imp
            if name and name in names_in(T) and _named_after(f, local):
                import_lines.setdefault((T, name), {}).setdefault(f, _name_line(f, at, imp if imp not in ("default", "*") else local))
for t, ins in node_in.items():
    for f, ev in ins:
        if ev and ev[1]:
            import_lines.setdefault(t, {})[ev[0]] = _name_line(ev[0], ev[1], t[1]) if isinstance(ev[1], int) else ev[1]
for (T, nm) in list(import_lines) + list(ts_uses):              # a part only an import() or a map brings in is a part too
    if T and nm not in name2file and _legacy_decl.get(nm) == T and not is_page_file(T):   # a page is named by its path (I40); T is None for a node with no file
        name2file[nm], canon[nm] = T, T
        kind_of.setdefault(nm, "component")
def node_of(nm):
    return (canon.get(nm), nm)

children = {a: sorted({c[1] for c in node_children(node_of(a))}) for a in name2file}
parents = {a: sorted({p[1] for p in node_parents.get(node_of(a), ())}) for a in name2file}
parents = {a: v for a, v in parents.items() if v}

# ── Page metadata: map a page FILE → {path, title, role, storyId} via flows.json ──
routes = flows_doc.get("perScreenRecommendations", []) or [] if isinstance(flows_doc, dict) else []
routes = [r for r in routes if isinstance(r, dict)] if isinstance(routes, list) else []   # a row another layer reshaped is not read
def page_meta(page_file):
    base = os.path.splitext(os.path.basename(page_file))[0]
    role, path, measured = None, None, False
    rel = page_rel(page_file)
    rr = RAILS_BY_PAGE.get(rel)
    rt = ROUTE_PAGES.get(os.path.normpath(page_file))
    if rr:                                                                  # Rails: the route table names the page
        path, role, measured = rr.get("path"), rr.get("lane"), bool(rr.get("path"))
    elif rt:                                                                # a React Router element: its row's path
        path, role, measured, rel = rt["path"], rt.get("access"), True, rt["path"].strip("/") or "index"
    for r in ([] if rr or rt else routes):
        rf, rp = r.get("file"), r.get("path")
        if rf and os.path.normpath(rf) == os.path.normpath(page_file):      # file-based router: exact file match
            path, role, measured = rp, r.get("access"), True; break
        if rp and base and base.lower() in rp.lower().replace("-", "").replace("_", ""):  # name appears in the path: a guess
            path, role = path or rp, role or r.get("access")
    if not path:                                                            # infer from the page's rel path: a guess
        path = "/" + re.sub(r"(^|/)index$", "", rel)
        path = path.rstrip("/") or "/"
    # The title is the rel path under the page dir, so it is distinct: Pages/teacher/courses/browse and
    # Pages/courses/browse, not Pages/browse twice (I39). A trailing /index is the folder's page.
    label = re.sub(r"/index$", "", rel) or "index"
    # Only the route table or a file route is measured. A guess never goes in `path`: it is null, and the guess is in
    # `routeGuess` (fact contract). The page file keys the page in pages[], so a reader never matches on a guess.
    meta = {"file": page_file, "path": path if measured else None, "title": f"Pages/{label}", "role": role,
            "area": area_of(path, role), "storyId": None}
    if not measured: meta["routeGuess"] = path
    return meta

# An error boundary's own JSX is its FALLBACK: it renders only when something below it throws. Walking
# into it gave Button every page on a Rails + Inertia app, through PersistentLayout → ErrorBoundary → Button (I39).
def _below(node):
    if re.search(r"getDerivedStateFromError|componentDidCatch", SRC.get(node[0] or "", "")):
        return []
    return node_reach.get(node, set())

# ── Transitive page membership: walk down the render graph from each page file ──
node_pages = {}                                                  # node → page metas, for every node a walk reaches
file_pages = {}                                                  # file → pages, for every file a walk reaches
def reach(starts, metas):
    seen, stack = set(), list(starts)
    while stack:
        c = stack.pop()
        if c in seen:
            continue
        seen.add(c)
        stack.extend(_below(c))
    for node in seen:
        node_pages.setdefault(node, []).extend(metas)
        if node[0]:
            file_pages.setdefault(node[0], []).extend(metas)
def _file_starts(f):
    """The nodes a file's code renders or names: its edges; for a file the checker read, what each of its parts and its
    top-level code name."""
    if f not in TS_FILES:
        return {c for _, c, _ in file_edges.get(f, []) if c[1]}
    out = {t for t, *_ in _ts_links(f + "#<module>")}
    for n in names_in(f):
        out |= node_reach.get((f, n), set())
    return out
mounts = {}                                                      # node → what mounts it: no import names it, the router does
def _own(f, why):
    """The part a page or a mount file is (its default export, or its one part): D2, a page component lists its own page."""
    ps, d = names_in(f), default_of(f)
    own = {(f, d)} if d in ps else ({(f, ps[0])} if len(ps) == 1 else set())
    for n in own:
        mounts.setdefault(n, why)
    return own
for page_file in usage_pages:
    _pf = os.path.normpath(page_file)
    reach(_file_starts(_pf) | _own(_pf, "the part a page file exports: the router mounts it as the page")
          | ROUTE_PAGES.get(_pf, {}).get("starts", set()), [page_meta(page_file)])

# ── Mounts: a part the app root mounts wraps every page it mounts ──
# A page mounted as <AppLayout>{page}</AppLayout>, through a router <Outlet/>, by a Next layout.tsx or from a route table
# arrives as a PROP/slot, invisible to the static JSX render graph above, so the app shell and its chrome (Header,
# Sidebar, NavMain, …) reach no page through it. Each mount below names the pages it wraps, and its render subtree reaches
# them. A shell is a part with a page slot ({children}/<Outlet>), a render subtree, that no page file renders.
SLOT_RE = re.compile(r"<Outlet[\s/>]|\{\s*children\s*\}")
# A shell mounted by a route guard wraps exactly the non-public routes. page_meta's role often can't
# resolve for a page FILE (route access is keyed by path/name in the router table, not the page file),
# so derive access by normalized-basename match against each route's name AND path, and drop only the
# pages that resolve to an explicit "public" access (the auth shell, not the app shell, wraps those).
def _norm(s):
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())
_route_access = [(_norm(r.get("name")), _norm(r.get("path")), r.get("access")) for r in routes]
def page_access(page_file):
    base = re.sub(r"page$", "", _norm(os.path.splitext(os.path.basename(page_file))[0]))
    if base:
        for rn, rp, acc in _route_access:
            if (rn and base in rn) or (rp and base in rp):
                return acc
    return None
_open = [pf for pf in usage_pages if (page_access(pf) or "").lower() != "public"]
_page_kids = set()
for pf in usage_pages:
    _page_kids |= _file_starts(os.path.normpath(pf))
def shell_pages_of(node):
    """The pages a shell wraps, each through a real mount: the page files that import it (an Inertia page names its
    layout); else, for a router layout (`<Outlet/>`), every non-public page; else the pages a mounted file that is no
    page wraps when it imports the shell (an Inertia entrypoint wraps every page, a Next layout.tsx the pages in its
    folder). A shell nothing mounts wraps no page: a `{children}` layout in a layouts folder that nothing imports
    (app-header-layout on rails) gave every page before this."""
    f, s = node
    # a page that imports the shell and names it again (`Show.layout = AppLayout`); an import it never uses wraps nothing
    # (mastodon explore/links.jsx imports DismissableBanner and writes no tag of it, g6)
    users = [pf for pf in usage_pages if any(T == f and any(i in (s, "default") and _named_after(os.path.normpath(pf), l) for l, i in names.items())
                                              for names, T, _ in imports.get(os.path.normpath(pf), []))]
    if users:
        return users
    if re.search(r"<Outlet[\s/>]", span_text(f, s)):
        # a route element with an <Outlet/> is a nested layout: it draws only the rows under its own path
        # (`<Route path="/settings" element={<Settings />}>`, actual: SettingsNav listed WelcomeScreen, g7).
        # limit: a page file keeps the path of its first route row; a file that hosts rows under two paths is read at
        # the first. Upgrade: key route pages on the row, not on the file.
        at = [rp["path"].rstrip("/*").rstrip("/") + "/" for rp in ROUTE_PAGES.values() if node in rp["starts"]]
        if at:
            return sorted(pf for pf, rp in ROUTE_PAGES.items() if any(rp["path"].startswith(p) for p in at))
        return _open
    out = []
    for m, names in importers_of.get(f, []):
        if file_scope.scope_of(m, _profile) == "mounted" and not is_page_file(m):
            here = os.path.dirname(m) + os.sep
            out += [pf for pf in _open if not file_scope.NEXT_FILES.search(m) or os.path.normpath(pf).startswith(here)]
    return sorted(set(out))
for node in sorted(node_kids, key=lambda n: (n[0] or "", n[1])):
    f, s = node
    if (f and f in SRC and not is_page_file(f) and node not in _page_kids and SLOT_RE.search(span_text(f, s))):
        s_pages = shell_pages_of(node)
        if s_pages:
            reach([node], [page_meta(pf) for pf in s_pages])
# A Next `layout.tsx` (or `template.tsx`) at any depth of app/ wraps every page under its folder: the root layout's
# <AppHeader /> is on every page, not on none. The other files Next mounts in a folder (error, loading, not-found,
# global-error, default: D2) stand in for those pages in one state, so their parts are on those pages too.
for f in sorted(SRC):
    if (file_scope.scope_of(f, _profile) == "mounted" and re.search(r"(^|/)(layout|template|error|global-error|not-found|loading|default)\.(t|j)sx?$", f)
            and re.match(r"(src/)?app/", f)):
        here = os.path.dirname(f) + os.sep
        under = [pf for pf in usage_pages if os.path.normpath(pf).startswith(here)]
        if under:
            reach(_file_starts(f) | _own(f, f"the part {os.path.basename(f)} exports: Next mounts it for the pages under its folder"),
                  [page_meta(pf) for pf in under])
# A route table's value rendered as a tag (`const Component = route.component; <Guard><Component /></Guard>`): the part
# that writes it mounts the table's pages, and so does its subtree (Route → ProtectedRoute → AppLayout on react-vite).
# The pages are the rows `{ component: XPage, protected: true }` that a guard flag does not mark false; with no row read,
# every non-public page.
# limit: a local bound to `<route…>.component` / `.element` / `.Component` in the same part (`node.recipe.element` is
# no route), and rows written as flat object literals with the page imported by name. A route table read through
# useRoutes(), a loader or a lazy row is not followed, and the mount part itself gets only the guarded rows. Upgrade: read
# each row's guard where the part branches on it.
_mounted = [pf for pf in usage_pages if _rows.get(os.path.normpath(pf))] if _rows else _open
for node in sorted(node_kids, key=lambda n: (n[0] or "", n[1])):
    f, s = node
    if f in SRC and not is_page_file(f):
        text = span_text(f, s)
        if any(_tag(v).search(text) for v in _ROUTE_VALUE.findall(text)) and _mounted:
            reach([node], [page_meta(pf) for pf in _mounted])

# ── Entries (D2, D3): a file that mounts the app, and a library's entry ──
# An entry (react-dom createRoot / hydrateRoot / render, @inertiajs createInertiaApp: ts-graph roots) mounts every page
# its code reaches, through a route table or an import.meta.glob. A part it reaches that no page, shell, layout or route
# walk above placed is on every one of those pages (main.tsx's <Providers>, a global <Toaster>); the walk stops at a page's
# own parts and at a part those walks placed. A library's roots are its entry's exports (package.json exports, main,
# source): a part they reach is public, `entries`, and has no page.
entries_of = {}
def _walk(starts, stop=lambda n: False):
    seen, stack = set(), list(starts)
    while stack:
        c = stack.pop()
        if c in seen:
            continue
        seen.add(c)
        if not stop(c):
            stack.extend(set(_below(c)) | node_route.get(c, set()))   # an entry mounts the pages its route table names
    return seen
_on_page = lambda n: bool(n[0]) and is_page_file(n[0])
for _r in (TSG or {}).get("roots", []):
    _starts = {t for t, *_ in _ts_links(_r["file"] + "#<module>")} | (_file_starts(_r["file"]) if _r["kind"] == "entry" else set())
    _all = _walk(_starts)
    for n in _all:
        entries_of.setdefault(n, set()).add(_r["file"])
    _pf = sorted(pf for pf in usage_pages if any(n[0] == os.path.normpath(pf) for n in _all)) if _r["kind"] == "entry" else []
    if _pf:
        _metas = [page_meta(pf) for pf in _pf]
        for n in _walk(_starts, stop=lambda n: _on_page(n) or n in node_pages):
            if not _on_page(n) and n not in node_pages:
                node_pages[n] = list(_metas)
                if n[0]:
                    file_pages.setdefault(n[0], []).extend(_metas)

# ── Reach through values (pagesViaValue, childrenViaValue): kept apart from pages and children (g6) ──
# `pages` and `children` are tag-written only. The real reach a value gives (a registry entry, a component
# map, a `const V = viewFor(k)` handle, a tag in a top-level helper credited to the parts that call the helper
# had it) is kept here: a part reached so lists the pages its value reader is on, and the parts below it list them too.
# limit: the regex path only; on the checker path (a trusted repo) holder edges are children already, so both stay empty.
_helper_uses = {}
def owners_via_value(f, line):
    """The parts an edge belongs to when a helper's tag counts for the parts that use the helper (the rule before g6)."""
    own = owners(f, line) if f in SRC else (names_in(f) or [derive_name(f)])
    if own or line is None or f not in SRC:
        return own
    ds, parts = tops(f), names_in(f)
    if f not in _helper_uses:
        ls, names = BARE[f].split("\n"), {n for _, n in ds}
        _helper_uses[f] = {n: set(re.findall(r"[\w$]+", "\n".join(ls[ln - 1:(ds[i + 1][0] - 1 if i + 1 < len(ds) else len(ls))]))) & names - {n}
                           for i, (ln, n) in enumerate(ds)}
    cur = None
    for ln, n in ds:
        if ln <= line:
            cur = n
    out = []
    for p in parts:
        seen, stack = set(), [p]
        while stack:
            n = stack.pop()
            if n not in seen:
                seen.add(n)
                stack += [x for x in _helper_uses[f].get(n, ()) if x not in parts]
        if cur in seen:
            out.append(p)
    return out
val_kids = {}                                                    # node → parts it reaches only through a value or a helper
for kids, edges in ((True, file_edges), (False, file_values)):
    for f, es in edges.items():
        if f in TS_FILES:
            continue
        for line, t, ev in es:
            if not t[1] or t[1] in _contexts(t[0]) or t[1] in _plain_classes(t[0]):
                continue
            strict = set(owners(f, line) if f in SRC else names_in(f) or [derive_name(f)]) if kids else set()
            for o in set(owners_via_value(f, line)) - strict:
                if t not in node_kids.get((f, o), ()):
                    val_kids.setdefault((f, o), set()).add(t)
_strict_pages = {n: {m["file"] for m in ms} for n, ms in node_pages.items()}
via_pages = {}
_all_pages = lambda n: _strict_pages.get(n, set()) | via_pages.get(n, set())
_queue = list(val_kids)
while _queue:
    _p = _queue.pop()
    for _t, _give in [(t, _all_pages(_p)) for t in val_kids.get(_p, ())] + [(t, via_pages.get(_p, set())) for t in _below(_p)]:
        _new = _give - _all_pages(_t)
        if _new:
            via_pages.setdefault(_t, set()).update(_new)
            _queue.append(_t)

comp_pages = {}
for nm in name2file:
    comp_pages[nm] = (list(node_pages.get(node_of(nm), [])) if canon.get(nm)
                      else [m for (f, n), ms in node_pages.items() if n == nm for m in ms])

# Dedup pages per component by page file, keep a role if any page supplied one.
def dedup_pages(refs):
    by_file = {}
    for r in refs:
        cur = by_file.get(r["file"])
        if cur is None:
            by_file[r["file"]] = dict(r)
        elif not cur.get("role") and r.get("role"):
            cur["role"] = r["role"]
    return sorted(by_file.values(), key=lambda r: r["file"])

# A component IS a page when its own def file is a routed page surface (a key in usage_pages). Such a
# component is mounted by the router as a config VALUE ({ component: X }), never as JSX — so it has 0
# call sites / 0 props by construction (correct, not missing). Record that it's a page and the route it
# serves so the per-component "Where it's used" block can show "serves /scheduler" instead of a
# misleading "0 call sites · no routed page". Self-route is a distinct field, NOT folded into pages[]
# (a page listed among "pages it appears on" reads circular). Normpath both sides — usage_pages keys
# and name2file values may differ by a leading "./".
page_file_by_norm = {os.path.normpath(pf): pf for pf in usage_pages}
def page_meta_for(nm):
    f = name2file.get(nm)
    pf = page_file_by_norm.get(os.path.normpath(f)) if f else None
    if pf and nm != ROUTE_PAGES.get(os.path.normpath(pf), {}).get("name", nm):
        return None                                                         # another part of a route element's file
    return page_meta(pf) if pf else None

# ── Assemble — real UI components only (drop scaffold/support; keep page hosts so the graph connects) ──
components = {}
for nm in sorted(name2file):
    if kind_of.get(nm) in ("scaffold", "support"):
        continue
    u = usage.get(nm, {})
    pm = page_meta_for(nm)
    components[nm] = {
        "callSites": u.get("callSites", 0),
        "props": len(u.get("props", {})),
        "declaredButUnused": len(u.get("declaredButUnused", [])),
        "parents": parents.get(nm, []),
        "children": children.get(nm, []),
        # this view keeps a page's own route in `route`, not in pages[] (the node below lists it, D2)
        "pages": [p for p in dedup_pages(comp_pages.get(nm, [])) if not pm or os.path.normpath(p["file"]) != os.path.normpath(pm["file"])],
    }
    lines_in = {f: ln for f, ln in (import_lines.get(node_of(nm)) or {}).items() if f not in (u.get("imports") or {})}
    if lines_in:                                                 # the edges the usage scan has no import line for
        components[nm]["importLines"] = dict(sorted(lines_in.items()))
    if pm:
        components[nm]["isPage"] = True
        components[nm]["route"] = pm["path"]
        if "routeGuess" in pm: components[nm]["routeGuess"] = pm["routeGuess"]

# ── Nodes: the same graph keyed on `file#Name`, so two parts of one name in two files stay two ──
# The name-keyed `components` above stays for the views that look a part up by name; graph.json reads these.
_id = lambda n: f"{n[0]}#{n[1]}"
nodes = {}
for node in sorted({(f, n) for f in SRC for n in names_in(f)} | set(node_in) | set(node_kids), key=lambda n: (n[0] or "", n[1])):
    f, nm = node
    if not f or (canon.get(nm) == f and kind_of.get(nm) in ("scaffold", "support")):
        continue
    lines_in = dict(import_lines.get(node, {}))
    uses = sorted(ts_uses.get(node, []), key=lambda u: (u["file"], u.get("line", 0), u["from"], u["kind"], u.get("text", "")))
    # the files that render it, and the files the usage scan says use it (a value: a route table row) where its name
    # resolves to this node, not to another part of the same name (renderers.tsx imports the TableNG BarGaugeCell). A
    # file the checker read says itself whether it uses the part (uses), so the usage scan's word for it is not taken.
    users = sorted({src for src, _ in node_in.get(node, ())} | {u["file"] for u in uses}
                   | {os.path.normpath(x) for x in (usage.get(nm, {}).get("files") or [])
                      if os.path.normpath(x) not in TS_FILES and (target(os.path.normpath(x), nm) or ((None, None),))[0] == node})
    if canon.get(nm) == f:                                       # the usage scan's import lines, for a file this pass saw render it
        # a file whose edge cites a link in another file (`export { A as B }`, `X.B = A`) keeps that link: its own import
        # line names the head or the new name, not this part
        linked = {src for src, ev in node_in.get(node, ()) if ev and ev[0] != src}
        lines_in.update({k: v for k, v in (usage.get(nm, {}).get("imports") or {}).items()
                         if k in users and k not in lines_in and k not in TS_FILES and k not in linked})
    nodes[_id(node)] = {
        "file": f, "name": nm,
        "parents": sorted(_id(p) for p in node_parents.get(node, ()) if p[0]),
        "children": sorted(_id(c) for c in node_children(node) if c[0]),
        "pages": sorted({m["file"] for m in node_pages.get(node, [])}),
        "usedByFiles": users,
        "importLines": dict(sorted(lines_in.items())),
        # reach through a value or a helper, never tag-written: apart from pages and children
        "pagesViaValue": sorted(via_pages.get(node, set()) - _strict_pages.get(node, set())),
        "childrenViaValue": sorted(_id(c) for c in val_kids.get(node, ()) if c[0]),
    }
    if uses:                                                    # each checker use: the part that names it, how, and where
        nodes[_id(node)]["uses"] = uses
        # D1: a part only its own file renders (a compound's internals, DialogOverlay) is a record, flagged
        nodes[_id(node)]["sameFile"] = not lines_in and all(u["file"] == f for u in uses)
    if entries_of.get(node):
        nodes[_id(node)]["entries"] = sorted(entries_of[node])
    if node in mounts:                                           # a page or layout part: its file is its evidence (D2)
        nodes[_id(node)]["mount"] = mounts[node]

# D5: the parts `.storybook/workbench.json` declares (`declared.parts: [{id: "file#Name", page, reason}]`): what no
# static or runtime read can see (a CMS block type chosen from data). Declared, not measured: kept apart from nodes and
# from every count; an entry with no `file#Name` id is counted and left out.
_decl_raw = _wb.get("declared").get("parts") if isinstance(_wb.get("declared"), dict) else None
declared_parts, _decl_bad = [], 0
for _d in (_decl_raw if isinstance(_decl_raw, list) else []):
    _i = _d.get("id") if isinstance(_d, dict) else None
    if isinstance(_i, str) and re.match(r"^[^#\s][^#]*#[A-Za-z_$][\w$]*$", _i) and all(isinstance(_d.get(k), (str, type(None))) for k in ("page", "reason")):
        declared_parts.append({"id": _i, "file": _i.rpartition("#")[0], "name": _i.rpartition("#")[2], "page": _d.get("page"),
                               "reason": _d.get("reason"), "declared": True})
    else:
        _decl_bad += 1

# ── File → {component, pages} index ──
# Lets any usage view (a color/size token's `files`, a prop scan) resolve a raw `src/...` path to the
# COMPONENT it defines and the PAGES that component lands on — so "used in" reads as names you recognize
# and can click, not paths. Same graph as above; this is just the path-keyed projection of it.
#
# Coverage: a token is referenced from arbitrary component files (badge.tsx, day-of-week-filter.tsx),
# most of which the inventory bucketed under `usage` (by name) rather than `real` (by file). So we resolve
# each candidate file to a component the SAME way the inventory does — basename → PascalCase export — and
# keep it when that name is a known component. This reaches the long tail `file2name` (real only) misses.
# (derive_name is defined above — shared with the render-graph backfill.)
candidate_files = set(file2name)
for u in usage.values():
    candidate_files.update(u.get("files", []) or [])           # render sites
candidate_files.update(usage_pages.keys())                     # page files
token_files = set()                                            # every file a token is read from (incl. ui/ primitives)
for r in ((inv_doc.get("tokens", {}) or {}).get("map", []) or []):
    fs = r.get("files", []) or []
    candidate_files.update(fs)                                 # token usage sites — the ones we most need to resolve
    token_files.update(fs)

# Finding sites. Seeding from token usage ALONE makes this graph blind to exactly the findings a
# designer most wants to place: `raw-color` fires on a file that reached for a hex INSTEAD of a token,
# so that file references no token and never became a candidate. Measured on the demo before this:
# 63 of 63 unplaced source findings were in token-less files, 0 were token-using-but-unindexed (I11).
# A file something has an opinion about belongs in the graph whether or not it reads a token.
for fnd in (health_doc.get("findings", []) or []):
    f = fnd.get("file") or ""
    if f and not f.startswith(".storybook/"):                  # a finding about our own data has no component
        candidate_files.add(f)

# Vendored TOOLING is not app code, and this graph takes its paths from the upstream JSONs rather than
# from a walk of its own — so an upstream leak arrives here as a legitimate-looking candidate. The
# health-findings source above already drops `.storybook/`; this does the same for every source, on the
# path SEGMENT so a legitimate `src/sb-shared-utils/` survives. `sb-shared` is the plugin's own source,
# rsynced in by shared/addons/sb-tokens/scripts/test-stories.sh: on the clean harness app it was 32 of
# 35 components before sb-inventory pruned it.
# Every component, page and layout file coverage.json lists (story-coverage.mjs): a file the usage scan never
# reached was absent from fileIndex, so its row had no name to join on (I40: ui/popover, ui/sonner,
# ui/modal/ModalBody, ui/modal/index, deferred-posthog-provider on a Rails + Inertia app).
cov_doc = load("coverage.json")
cov_exports = {f: e.get("exports") or [] for f, e in (cov_doc.get("files") or {}).items()}
candidate_files.update(cov_exports)
_VENDORED = {"node_modules", "sb-shared"}
candidate_files = {f for f in candidate_files if not _VENDORED.intersection(f.split("/"))}
token_files = {f for f in token_files if not _VENDORED.intersection(f.split("/"))}

file_index = {}
# The sources name one file two ways (`app/x.tsx` and `./app/x.tsx`). Keyed as given, that app's
# fileIndex held 229 files twice, 10,272 of the file's 65,439 lines. Every other report writes
# the form without `./`, so readers look files up that way. Sorted, so the file diffs by content and
# not by the order the sets happened to iterate in (18,234 changed lines from a run whose only
# new value was generatedAt).
for f in sorted(candidate_files, key=lambda p: (p.startswith("./"), p)):
    key = os.path.normpath(f)
    if key in file_index and file_index[key].get("component"):
        continue                                                # the plain form came first and has a name
    nm = file2name.get(f) or derive_name(f)
    if nm not in comp_pages:                                    # a file named by one of its exports (ModalBody in ui/modal/ModalBody.tsx is fine; Modal in ui/modal/index.tsx is not its basename)
        nm = next((x for x in cov_exports.get(f, []) if x in comp_pages), nm)
    if nm in comp_pages and kind_of.get(nm) not in ("scaffold", "support"):
        # the pages a walk reached this FILE on, for every part it declares: locked-course-modal.tsx renders as two
        # modals (I40), and a file whose name another file also declares keeps its own pages
        file_index[key] = {
            "component": nm,
            "kind": kind_of.get(nm, "component"),
            "pages": dedup_pages(file_pages.get(key, [])),
        }
    elif f in usage_pages:                                      # a page's own file with no tracked component
        file_index[key] = {"component": None, "kind": "page", "pages": [page_meta(f)]}
    elif f in token_files and nm and f.endswith((".tsx", ".jsx")):
        # A design-system PRIMITIVE (e.g. src/components/ui/card.tsx): not a tracked app component or
        # routed page, but it DOES consume tokens. Without this, every token used ONLY by primitives
        # (card/popover/secondary/sidebar/chart…) drops out of the graph and the explorer silently
        # shows a fraction of the palette. Surface it as the primitive consumer so "where is --color-x
        # used?" resolves to a name, not a dropped edge. No pages (primitives aren't routed).
        file_index[key] = {"component": nm, "kind": "primitive", "pages": []}
    elif f.endswith((".tsx", ".jsx", ".ts", ".js", ".css")):
        # Reached only by a finding site that resolves to no tracked component: a type module, a hook,
        # a helper, a stylesheet, a stories file. It is still a real file with a real finding, so record
        # it as `kind: "unplaced"` — a consumer can then say "no component owns this file" instead of
        # dropping the row. `pages` stays empty because nothing routes it.
        #
        # `component` stays None for a stylesheet or a stories file: derive_name would hand back
        # `ThemeEm` for theme.em.css and `WrappersExamplesStories` for a .stories.tsx, and a name nobody
        # exports is worse than no name — it reads as a component that does not exist.
        # only a JSX module can define a component, so a .ts config or a stylesheet gets no name:
        # `PublicLayoutGallery` from public-layout.gallery.ts is a guess nobody exports either
        owns = f.endswith((".tsx", ".jsx")) and ".stories." not in f
        file_index[key] = {"component": nm if owns else None, "kind": "unplaced", "pages": []}

# ── Token ⇄ component/page edges — the bidirectional "where is this used" the explorer + agents read ──
# Without these, answering "where is --color-x used?" or "which tokens does Button consume?" means joining
# the token map against fileIndex by hand. We precompute BOTH directions so one file answers either:
#   tokens[<tok>]          = {count, components[], pages[]}   — forward (token → where)
#   components[<name>].tokens = [<tok>, ...]                  — reverse (component → what it uses)
# Derived only (walk each token's usage files through fileIndex) — no new scan, no second graph file.
tokens_map = (inv_doc.get("tokens", {}) or {}).get("map", []) or []
token_index, comp_tokens = {}, {}
for tr in tokens_map:
    tok = tr.get("token")
    if not tok:
        continue
    comps, pages_by_path = set(), {}
    for f in tr.get("files", []) or []:
        e = file_index.get(os.path.normpath(f))
        if not e:
            continue
        if e.get("component"):
            comps.add(e["component"])
            # Only the reverse edge (component → tokens) needs to be a tracked, browsable component;
            # primitives surface as forward consumers but shouldn't graft tokens onto the worklist.
            if e.get("kind") != "primitive":
                comp_tokens.setdefault(e["component"], set()).add(tok)
        for p in e.get("pages", []):
            pages_by_path.setdefault(p["file"], p)
    # Show every token that is ACTUALLY USED — whether it resolves to an app component, only to a
    # design-system primitive (src/components/ui/*), or to a file we couldn't map (count>0 but no
    # consumer resolved). Real usage is the whole point of the explorer, so under-reporting it — the way
    # the old `if comps or pages_by_path` guard silently dropped every primitive-only token — IS the bug.
    # A PURE ORPHAN (0 references, no files) is the one thing left out: it has no usage to show and lives
    # in the health / orphan-token view, not in "where is this used?".
    if comps or pages_by_path or tr.get("count", 0) or (tr.get("files") or []):
        token_index[tok] = {
            "category": tr.get("category"),
            "count": tr.get("count", 0),
            "components": sorted(comps),
            "pages": sorted(pages_by_path.values(), key=lambda p: p["file"]),
        }
for nm, entry in components.items():                            # attach the reverse edge onto each component
    toks = comp_tokens.get(nm)
    if toks:
        entry["tokens"] = sorted(toks)

# ── Icon ⇄ component/page edges ─────────────────────────
# The third node kind, derived the same way as tokens: each icon's files (sb-inventory's `icons` block,
# from the shared icon scan) walked through fileIndex. icons[<Name>] = {glyph, sites, components[], pages[]};
# components[<name>].icons = [<Name>, ...]. Absent when sb-inventory found no icon package.
icon_rows = ((inv_doc.get("icons", {}) or {}).get("icons", {}) or {})
icon_index, comp_icons = {}, {}
for name, row in icon_rows.items():
    comps, pages_by_path = set(), {}
    for f in row.get("files", []) or []:
        e = file_index.get(os.path.normpath(f))
        if not e:
            continue
        if e.get("component"):
            comps.add(e["component"])
            comp_icons.setdefault(e["component"], set()).add(name)
        for p in e.get("pages", []):
            pages_by_path.setdefault(p["file"], p)
    icon_index[name] = {
        "glyph": row.get("glyph"),
        "sites": (row.get("jsx", 0) or 0) + (row.get("value", 0) or 0),
        "components": sorted(comps),
        "pages": sorted(pages_by_path.values(), key=lambda p: p["file"]),
    }
for nm, entry in components.items():
    ics = comp_icons.get(nm)
    if ics:
        entry["icons"] = sorted(ics)

_REGEX_LIMITS = [
    "graph: a part's children are the tags in its own top-level declaration (or in the helper it wraps: `memo(Impl)`); a "
    "tag in a top-level helper (`const renderLoading = () => <X />`) or in data belongs to no part. A part is a "
    "declaration the usage scan or a top-level statement names (component-usage.json declaredAt), a file-local "
    "declaration its file writes as a tag or attaches as a member (`X.M = Y`, Object.assign), or a loader "
    "`function X() { return import(…) }`; a nested function inside a part is read as that part.",
    "graph: a tag is a render only when its name is imported or declared in that file; a local or a prop of that name "
    "(`{ icon: Icon }`) is not followed, and a name used only as a value is no child. A part a component map or a "
    "registry names is a use of the file that reads it (usedByFiles), never its child, and gets no page through it, "
    "even when the file draws the value (`const V = viewFor(k)`, then `<V />`). That reach is kept apart: nodes[*]."
    "pagesViaValue and childrenViaValue (a part a value or a helper reaches, and the pages its reader is on); they are "
    "not tag-written pages or children.",
    "graph: a context (`createContext`, `<X.Provider>`) is no part; a name a module re-exports from a package is that "
    "package's; an import whose name the file never writes again (a render inside a comment) is no evidence."]
_kinds = {}
for _e in (TSG or {}).get("edges", []):
    _kinds[_e["kind"]] = _kinds.get(_e["kind"], 0) + 1
def _graph_limits():
    """The graph's limits: the checker's rules when it ran, else the regex read's and why the checker did not run."""
    out = []
    if TSG:
        _astro = sum(1 for f in SRC if f.endswith(".astro"))
        out += [
            f"graph: edges from the project's TypeScript checker ({TSG['parser']}, {TSG['files']} files, {len(TSG['edges'])} "
            "edges, tsGraph): every JSX tag, import() and value use resolves to the file#Name that declares it, through "
            "renamed imports, barrels, namespace members and `import().then(m => m.X)`; each use is in nodes[*].uses with "
            "its file and line.",
            "graph: a part's children are its JSX tags, its import() and import.meta.glob targets, and the parts that a map, "
            "a registry or a helper it uses names. A part named directly as a value (a prop value, an argument, `X.Y = Z`) "
            "is on the namer's pages, but the namer is no parent of it.",
            f"graph: a use that only tests or reads (`!REG[id]`, `id in REG`, `===`, `typeof`, a string or number read out, "
            f"a destructured name never called or written as a tag) draws nothing and is no edge ({TSG['reads']} such uses).",
            "graph: a context (`createContext`, `<X.Provider>`) is no part. A part only its own file renders is a record "
            "with sameFile true (D1); a page's own part lists its page (D2).",
            "graph: roots are the page files, the files Next mounts in app/ (layout, template, error, loading, not-found, "
            "default), the entries in tsGraph.roots (an app mount: createRoot, createInertiaApp; its parts are on every "
            "page it reaches that no other walk placed them on) and a library's entry exports (`entries`, no page; D3).",
            "graph: not seen by the checker: a name chosen at run time from data with no static list (a CMS block type, "
            "the page name an Inertia server sends: every import.meta.glob file is mounted), a child passed through a "
            "`children` function or cloneElement."]
        if TSG["template_imports"]:
            out.append(f"graph: {len(TSG['template_imports'])} import() calls with a template path are not expanded (D6): "
                       "the parts they may load get no edge from them.")
        if _astro:
            out.append(f"graph: {_astro} .astro files are not read by the checker; their edges are the regex read "
                       "(a part a tag names, through its frontmatter import).")
    else:
        out += [f"graph: the TypeScript checker graph did not run ({TSG_WHY}); edges are the regex read below, which "
                "misses a part rendered only in its own file, a page component's own page, an app entry's mounts and a "
                "library's exports."] + _REGEX_LIMITS
        if unresolved_specs:
            out.append(f"graph: {len(unresolved_specs)} relative or alias import specifiers resolve to no single file under "
                       "the scan roots (a file outside them, or an alias that is not @/ ~/ #/ or has no single match); no "
                       "edge is followed through them.")
    if declared_parts or _decl_bad:
        out.append(f"graph: parts declared in .storybook/workbench.json (declared, not measured): {len(declared_parts)}, listed "
                   "under declared, apart from nodes and from every measured count"
                   + (f"; entries with no file#Name id, left out: {_decl_bad}." if _decl_bad else "."))
    return out
_page_metas = [page_meta(pf) for pf in usage_pages]
page_files = {pf: page_meta(pf) for pf in sorted(set(usage_pages) | {f for f in cov_exports if is_page_file(f)})}
# (O1980) a fileIndex page is its file, a key of pageFiles: the whole object in every file's list made twenty's
# report 277 MB, over the 256 MB the audit reads. A page pageFiles lacks or holds differently stays the object.
def page_refs(pages):
    return [p["file"] if page_files.get(p["file"]) == p else p for p in pages]
_guessed = sum(1 for m in _page_metas if "routeGuess" in m)
report = {
    "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "limits": ([f"routes not measured for {_guessed} of {len(_page_metas)} page files: no route table row or file route "
               "names them, so their path is null and the guess from the file name is in routeGuess (components[*].route, "
               "pages[] and pageFiles)."] if _guessed else []) + _graph_limits(),
    "components": components,
    "nodes": nodes,
    # D5: what .storybook/workbench.json declares, apart from the measured nodes (declared, not measured)
    "declared": declared_parts,
    # the checker graph's own numbers (no time: a refresh with no code change writes nothing new); null when it did not run
    "tsGraph": ({"parser": TSG["parser"], "files": TSG["files"], "configs": TSG["configs"], "edges": len(TSG["edges"]),
                 "kinds": dict(sorted(_kinds.items())), "roots": TSG["roots"], "reads": TSG["reads"],
                 "templateImports": len(TSG["template_imports"])} if TSG else None),
    "tokens": token_index,
    "icons": icon_index,
    "fileIndex": {k: {**e, "pages": page_refs(e["pages"])} for k, e in sorted(file_index.items())},
    # every page file → {path, title, role, area}: story-coverage.mjs reads the areas from here
    "pageFiles": page_files,
    "meta": {
        "componentCount": len(components),
        "note": "Composed from component-usage.json + project-inventory.json + flows.json. Static graph — "
                "barrel/dynamic/aliased imports may under-link; verify load-bearing edges against source.",
    },
}
os.makedirs(SB, exist_ok=True)
fd, tmp = tempfile.mkstemp(dir=SB, suffix=".tmp")
with os.fdopen(fd, "w") as f:
    json.dump(report, f, indent=2)
os.replace(tmp, OUT)

with_pages = sum(1 for c in components.values() if c["pages"])
print(f"✓ Wrote {OUT}  ({len(components)} components, {with_pages} mapped to ≥1 page)")
print(f"  graph: {'%s, %d edges, program %d ms' % (TSG['parser'], len(TSG['edges']), TSG['program_ms']) if TSG else 'regex read: ' + TSG_WHY}")
if not usage and not real:
    print("  ⚠ no component-usage.json / project-inventory.json found — run inventory + usage extractors first", file=sys.stderr)
