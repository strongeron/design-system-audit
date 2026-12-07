#!/usr/bin/env python3
"""file_scope.py — what a file is, and what stack a project is.

The one place for both rules. Every layer reads them from here, in any language:

  python3 -I file_scope.py profile [ROOT] [SCAN_ROOT…]  prints {"profile": {…}, "limits": […]}
  python3 -I file_scope.py scope [ROOT] < paths          prints `path<TAB>scope<TAB>kind`, one line per path

A Python script imports it (sys.path.insert(0, <this folder>); import file_scope). `scope` reads the profile from
ROOT/.storybook/project-inventory.json when the inventory wrote one, else it detects the profile itself.

scope is the question "may a layer judge this file as app code": app · mounted (the framework loads it with no
import, so it is never dead) · story · test · scaffold · workbench. Source rules and grades read app + mounted.
kind is the older, separate question "what part is it" (component, page, app, vendor, module, scaffold, support):
the inventory's byKind buckets. One file has both.
"""
import functools, json, os, re, subprocess, sys

ROUTERS = ("next-app", "next-pages", "remix-flat", "astro", "inertia-rails", "inertia-adonis", "react-router", "tanstack", "nanostores", "sveltekit", "nuxt", "none")
SKIP_DIRS = {"node_modules", "dist", "build", "storybook-static", ".next", "coverage", ".git", ".turbo", "sb-shared"}
# Next mounts these special files by name; nothing imports them (nextjs.org/docs/app/api-reference/file-conventions).
NEXT_FILES = re.compile(r"(^|/)(page|layout|route|template|default|loading|error|global-error|not-found)\.(t|j)sx?$")
THEME_CALL = re.compile(r"\b(createSystem|extendTheme|createTheme|createStitches|createGlobalTheme|createThemeContract)\s*\(")
THEME_PROP = re.compile(r"<\w*(ThemeProvider|ChakraProvider|MantineProvider)\b[^>]*\b(theme|value)\s*=\s*\{?\s*([\w$]*)")
# A route definition, as the profile counts one: a router object or a <Route> element (extract-flows.sh counts them in full).
ROUTE_DEF = re.compile(r"<Routes?\b|\b(createBrowserRouter|createHashRouter|createMemoryRouter|createRoutesFromElements|useRoutes"
                       r"|createRouter|createRootRoute|createFileRoute|createLazyFileRoute|createRoute)\s*\(")


MAX_READ = 4 << 20
#  The UI stack, from the dependency list: the name the doctor and the report print, in this order. A project can
# have two (Astro with React islands). Svelte and Vue files are read as text (a <style> block plus a template, the .astro
# way); their props are not read yet.
STACKS = (("astro", "Astro", ("astro",)), ("svelte", "Svelte", ("svelte", "@sveltejs/kit")), ("vue", "Vue", ("vue", "nuxt")), ("nuxt", "Nuxt", ("nuxt",)),
          ("solid", "Solid", ("solid-js",)), ("preact", "Preact", ("preact",)), ("react", "React", ("react", "react-dom", "next")))
# the files of a component on each stack; React, Preact and Solid share JSX
UI_EXTS = (".tsx", ".jsx", ".astro", ".svelte", ".vue")


def inside(path, root="."):
    """Is path's real path (every link followed) root's real path or under it?"""
    real, top = os.path.realpath(path), os.path.realpath(root)
    return real == top or real.startswith(top + os.sep)


def read_safe(path, root=None, max_bytes=MAX_READ):
    """A regular file's text, or "". A link (to /dev/zero, or out of the project), a FIFO, a device or a file over
    max_bytes is not read. With root, the real path must be inside it."""
    if not readable(path, root, max_bytes): return ""
    try:
        with open(path, encoding="utf-8", errors="ignore") as f: return f.read(max_bytes)
    except OSError: return ""


def readable(path, root=None, max_bytes=MAX_READ):
    """The test read_safe makes: a regular file, not a link, at most max_bytes, and (with root) inside it."""
    try:
        return (not os.path.islink(path) and os.path.isfile(path) and os.path.getsize(path) <= max_bytes
                and (root is None or inside(path, root)))
    except OSError: return False


def _read(path):
    return read_safe(path)  # a FIFO or a device in the project would block open() forever


def _json(path, root=None, max_bytes=MAX_READ):
    """A JSON file read through read_safe, or None."""
    try: return json.loads(read_safe(path, root, max_bytes) or "null")
    except ValueError: return None


def _walk(root, top, exts):
    """Files under root/top with one of exts, relative to root, outside the never-source folders."""
    for d, dirs, files in os.walk(os.path.join(root, top)):
        dirs[:] = [x for x in dirs if x not in SKIP_DIRS]
        for f in files:
            if f.endswith(exts) and not os.path.islink(os.path.join(d, f)): yield os.path.relpath(os.path.join(d, f), root)


def _dir_in(root, top):
    """A folder of the project. A committed link (src -> ..) that leads out of it is not a scan root."""
    return os.path.isdir(os.path.join(root, top)) and inside(os.path.join(root, top), root)


def _holds(root, top, exts):
    return _dir_in(root, top) and next(_walk(root, top, exts), None) is not None


@functools.lru_cache(maxsize=256)
def _glob_parse(glob):
    """A Storybook glob (`**`, `*`, `?`, `{a,b}`, `@(a|b)` and the other extglobs) as a token list. A token is `**/`,
    `**`, `*`, `?`, one literal character, or a group: a list of alternatives, each a token list. None: too deep."""
    top = [[]]
    stack = [top]
    i = 0
    while i < len(glob):
        c, cur = glob[i], stack[-1][-1]
        if glob.startswith("**/", i): cur.append("**/"); i += 3; continue
        if glob.startswith("**", i): cur.append("**"); i += 2; continue
        if c == "{" or (c in "@+?!*" and glob[i + 1:i + 2] == "("):
            # limit: !(x) and +(x) read as one x, so a negated glob matches a little more than Storybook does
            if len(stack) > 32: return None
            stack.append([[]]); cur.append(stack[-1]); i += 1 if c == "{" else 2; continue
        if c in "})" and len(stack) > 1: stack.pop()
        elif c in ",|" and len(stack) > 1: stack[-1].append([])
        else: cur.append(c)
        i += 1
    return top[0]


def _glob_ends(seq, s, here):
    """Where in s the tokens of seq can end, from the start positions `here`. A set walk, not a backtracking regex:
    the glob is the scanned repo's, and 16 `*` in a regex cost one path ~1e11 steps."""
    n = len(s)
    for t in seq:
        if not here: break
        if isinstance(t, list): here = set().union(*(_glob_ends(alt, s, here) for alt in t))
        elif t == "**": here = set(range(min(here), n + 1))
        elif t == "**/": here = here | {q for q in range(min(here) + 1, n + 1) if s[q - 1] == "/"}
        elif t == "*":
            out = set()
            for p in sorted(here):
                if p in out: continue
                out.add(p)
                while p < n and s[p] != "/": p += 1; out.add(p)
            here = out
        elif t == "?": here = {p + 1 for p in here if p < n and s[p] != "/"}
        else: here = {p + 1 for p in here if p < n and s[p] == t}
    return here


def _glob_match(glob, path):
    """Does the whole relative path match the glob?"""
    seq = _glob_parse(glob)
    return seq is not None and len(path) in _glob_ends(seq, path, {0})


def story_globs(root):
    """The story globs in .storybook/main.*, relative to root; None when there is no main file."""
    main = next((os.path.join(root, ".storybook", f) for f in sorted(os.listdir(os.path.join(root, ".storybook")))
                 if re.match(r"main\.(t|j|mj|cj)s$", f)), None) if os.path.isdir(os.path.join(root, ".storybook")) else None
    if not main: return None
    text = re.sub(r"(?m)^\s*//.*$", "", _read(main))
    found = []
    # { directory: '../src', files: '**/*.story.tsx' }: the first `files` string after the folder
    for d, f in re.findall(r"""directory\s*:\s*['"`]([^'"`]+)['"`][^}]*?files\s*:[^}]*?['"`]([^'"`]*[*.][^'"`]*)['"`]""", text):
        found.append(d.rstrip("/") + "/" + f)
    text = re.sub(r"\{[^{}]*directory\s*:[^{}]*\}", "", text)
    for s in re.findall(r"""['"`](\.{1,2}/[^'"`]+)['"`]""", text):
        if "*" in s or re.search(r"\.(stories|story)\.|\.mdx$", s): found.append(s)
    return sorted({os.path.normpath(os.path.join(".storybook", g)) for g in found})


def _workspace_root(root):
    """The nearest folder at or above root that declares workspaces, as a path relative to root; '.' for none."""
    here = os.path.realpath(root)
    d = here
    while True:
        pkg = _json(os.path.join(d, "package.json")) or {}
        if pkg.get("workspaces") or any(os.path.exists(os.path.join(d, f)) for f in
                                         ("pnpm-workspace.yaml", "lerna.json", "nx.json", "turbo.json", "rush.json")):
            return os.path.relpath(d, here)
        if os.path.exists(os.path.join(d, ".git")) or os.path.dirname(d) == d: return "."
        d = os.path.dirname(d)


_CSS_IMPORT = re.compile(r"""import\s+["'][^"']*\bstyles/[^"']+\.css["']""")


def _scan_roots(root):
    """The default scan folders. One rule for every layer; each layer used to keep its own list."""
    first = [c for c in ("src", "app/frontend", "inertia") if _dir_in(root, c)]
    # (O1939) a src/ with no UI file (a Python package: sentry src/sentry) is no UI root when another folder holds the UI
    if first and (any(_holds(root, c, UI_EXTS) for c in first) or not _ui_tops(root)): return first
    # Laravel (Inertia or not): the app is resources/js, its tokens are in resources/css (laravel/react-starter-kit)
    if _holds(root, "resources/js", (".tsx", ".jsx", ".vue")):
        return ["resources/js"] + (["resources/css"] if _holds(root, "resources/css", (".css",)) else [])
    # the folder a framework config names: a vite.config `root: "client"`, else a top folder that holds a
    # svelte.config.* or nuxt.config.* (hplush/slowreader web/svelte.config.ts), its src/ when it has one; then a web/ folder
    # that holds UI files
    named = _config_roots(root)
    if named: return named
    if _holds(root, "web", UI_EXTS): return ["web"]
    # a root-layout app (I29): `app`, `components`, `pages` when they hold JSX (or Vue or Svelte files: a Nuxt app), so a
    # Rails `app/` stays out; `lib` when it holds TS
    flat = [c for c in ("app", "components", "pages") if _holds(root, c, (".tsx", ".jsx", ".vue", ".svelte"))] + \
           [c for c in ("lib",) if _holds(root, c, (".ts", ".tsx"))]
    # a root `styles/` that app code imports a stylesheet from holds the tokens (shadcn on Next: @/styles/globals.css)
    if flat and _holds(root, "styles", (".css",)) and any(_CSS_IMPORT.search(_read(os.path.join(root, f))) for top in flat for f in _walk(root, top, (".tsx", ".jsx", ".ts", ".js"))):
        flat.append("styles")
    if flat: return flat
    # (O1981) a top folder name is the repo's own: a newline or a leading `-` in it reached find as a flag (-exec)
    if first: return _inside(root, [t for t, _ in _ui_tops(root)], [])
    # a monorepo root (pnpm, turbo, nx): each package's own src; a package with no src/ that holds UI files gives its
    # app/ (a Remix or Next app: documenso apps/remix/app) or itself (a kit with top-level folders: documenso packages/ui)
    # (O1952) a package with no UI file and no stylesheet (a server, a CLI, an SDK) is no scan root; _not_ui names it
    skip = _not_ui(root)
    return _inside(root, [r for pk, r in _packages(root) if pk not in skip], [])  # a package folder name is the repo's own: the same check as an override


@functools.lru_cache(maxsize=64)
def _ui_counts(root):
    """{top folder: UI files under it}, for the top folders that hold any; never-source and dot folders left out."""
    out = {}
    try: tops = sorted(os.listdir(root))
    except OSError: return out
    for d in tops:
        if d in SKIP_DIRS or d.startswith(".") or not _dir_in(root, d): continue
        n = sum(1 for _ in _walk(root, d, UI_EXTS))
        if n: out[d] = n
    return out


def _ui_tops(root):
    """(O1939) The top folders that hold 10% or more of the project's UI files, as (folder, count), most first."""
    c = _ui_counts(root)
    total = sum(c.values())
    return sorted(((d, n) for d, n in c.items() if n * 10 >= total), key=lambda t: (-t[1], t[0]))


def _declares_workspace(root, d):
    return os.path.isfile(os.path.join(root, d, "pnpm-workspace.yaml")) or bool((_json(os.path.join(root, d, "package.json"), root) or {}).get("workspaces"))


def _workspace_bases(root):
    """The folders whose packages/ and apps/ hold the monorepo's packages: the root when it has either; else (O1949) each
    folder one or two levels down that declares a workspace (polar: clients/pnpm-workspace.yaml), sorted."""
    if any(_dir_in(root, t) for t in ("packages", "apps")): return [""]
    def subs(d):
        try: names = sorted(os.listdir(os.path.join(root, d)))
        except OSError: return []
        return [os.path.join(d, x) for x in names if x not in SKIP_DIRS and not x.startswith(".") and _dir_in(root, os.path.join(d, x))]
    found = []
    for d in subs(""):
        if _declares_workspace(root, d): found.append(d)
        else: found += [x for x in subs(d) if _declares_workspace(root, x)]
    return found


@functools.lru_cache(maxsize=64)
def _packages(root):
    """(package folder, scan root) for each apps/* and packages/* folder of a monorepo that has one, sorted."""
    found = []
    for top in (os.path.join(b, t) for b in _workspace_bases(root) for t in ("packages", "apps")):
        if not _dir_in(root, top): continue
        for d in sorted(os.listdir(os.path.join(root, top))):
            pk = os.path.join(top, d)
            # a linked package folder that leads out of the project, or a name that could read as a flag, is no package
            if not _dir_in(root, pk) or not _inside(root, [pk], []): continue
            if _dir_in(root, os.path.join(pk, "src")): found.append((pk, os.path.join(pk, "src")))
            elif _holds(root, os.path.join(pk, "app"), UI_EXTS): found.append((pk, os.path.join(pk, "app")))
            elif _holds(root, pk, UI_EXTS): found.append((pk, pk))
    return tuple(sorted(found, key=lambda t: t[1]))


def _unscanned(root, roots):
    """Limits for the monorepo packages that hold UI files but are outside every scan root (O1923): the report must say
    which part of the UI it did not read."""
    out = []
    skip = _not_ui(root)
    for pk, _ in _packages(root):
        if pk in skip: continue  # named by _not_ui_limit
        if any(pk == r or pk.startswith(r.rstrip("/") + "/") or r.startswith(pk + "/") for r in roots): continue
        n = sum(1 for _ in _walk(root, pk, UI_EXTS))
        if n: out.append("profile.scanRoots: %s holds %d UI file%s and is not scanned; pass --scope %s to read it." % (pk, n, "" if n == 1 else "s", pk))
    if len(out) > 20: out = out[:20] + ["profile.scanRoots: %d more packages with UI files are not scanned." % (len(out) - 20)]
    return out


_STYLE_EXTS = (".css", ".scss", ".sass", ".less")
_SOURCE_EXTS = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte", ".astro")


@functools.lru_cache(maxsize=64)
def _not_ui(root):
    """(O1952) {package folder: (UI files, source files)} for the packages whose scan root holds no stylesheet, no theme or
    token file, and no UI file, or fewer than 10 UI files that are under 1% of its source files (twenty packages/twenty-server: 3 seed
    templates in 13,680 files). Empty when no package holds a UI file: an Angular repo's UI is .ts and .html."""
    pks = _packages(root)
    counts = {pk: (sum(1 for _ in _walk(root, r, UI_EXTS)), sum(1 for _ in _walk(root, r, _SOURCE_EXTS))) for pk, r in pks}
    if not any(ui for ui, _ in counts.values()): return {}
    return {pk: counts[pk] for pk, r in pks if (counts[pk][0] == 0 or (counts[pk][0] < 10 and counts[pk][0] * 100 < counts[pk][1]))
            and next(_walk(root, r, _STYLE_EXTS), None) is None and not _theme_file(root, r)}


# a theme or token file: documenso packages/lib constants/theme.ts (27 theme colours), twenty-shared canvas-theme.ts. The name
# alone is not enough: twenty-server has 155 such names (access-token.service.ts, refresh-tokens, add-accent-color-…) and
# none holds a colour, so the file must also hold a colour literal
_THEME_NAME = re.compile(r"(^|[-_./])(theme|themes|tokens?|colou?rs?|palette)([-_.]|$)", re.I)
# a 6 or 8 digit hex, a 3 or 4 digit hex with a letter (#123 is an issue number), or a colour function
_COLOUR_LITERAL = re.compile(r"#(?:[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?|(?=[0-9]*[a-fA-F])[0-9a-fA-F]{3,4})\b|\b(?:rgba?|hsla?|oklch|oklab)\(")


def _theme_file(root, top):
    """(O1952) Does the folder hold a theme or token file: a theme, token, colour or palette name that holds a colour
    literal? Such a package keeps its scan root."""
    return any(_THEME_NAME.search(os.path.relpath(f, top)) and _COLOUR_LITERAL.search(read_safe(os.path.join(root, f), root))
               for f in _walk(root, top, ("",)))


def _not_ui_limit(root, roots):
    """(O1952) The not_looked_at line that names the workspace packages left out as no UI, when the scan roots are the
    packages' own (another rule, a config root, chose none of them) and no scan root covers them."""
    if not set(roots) & {r for _, r in _packages(root)}: return []
    left = {pk: n for pk, n in _not_ui(root).items() if not any(pk == r or pk.startswith(r.rstrip("/") + "/") or r.startswith(pk + "/") for r in roots)}
    if not left: return []
    fmt = lambda pk: "%s (%s UI file%s, %s source files)" % (pk, format(left[pk][0], ","), "" if left[pk][0] == 1 else "s", format(left[pk][1], ","))
    names = sorted(left)
    return ["profile.scanRoots: %d workspace package%s left out as no UI: no stylesheet, no theme or token file, and no UI file (%s) or fewer than 10 "
            "that are under 1%% of the source files: %s%s; pass --scope to read one." % (
                len(names), " is" if len(names) == 1 else "s are", ", ".join(UI_EXTS), ", ".join(fmt(pk) for pk in names[:10]),
                " and %d more" % (len(names) - 10) if len(names) > 10 else "")]


def _chosen_by_ui(root, roots):
    """(O1939) When the scan roots were chosen by where the UI files are (src/ holds none), say so, and name the folders
    with UI files that are left out."""
    if not roots or not any(_dir_in(root, c) and not _holds(root, c, UI_EXTS) for c in ("src", "app/frontend", "inertia")): return []
    c = _ui_counts(root)
    if not c or any(r not in c for r in roots): return []
    fmt = lambda d: "%s (%s UI file%s)" % (d, format(c[d], ","), "" if c[d] == 1 else "s")
    left = [d for d in sorted(c, key=lambda d: (-c[d], d)) if d not in roots]
    return ["profile.scanRoots: %s holds no UI file (%s), so the scan roots are the folders that hold the UI files: %s%s" % (
        " and ".join(x for x in ("src", "app/frontend", "inertia") if _dir_in(root, x)), ", ".join(UI_EXTS), ", ".join(fmt(r) for r in roots),
        "; left out: %s%s; pass --scope to read one." % (", ".join(fmt(d) for d in left[:10]), " and %d more" % (len(left) - 10) if len(left) > 10 else "") if left else ".")]


_VITE_ROOT = re.compile(r"""^\s*root\s*:\s*['"]([^'"]+)['"]""", re.M)
_FRAMEWORK_CONFIGS = ("svelte.config.js", "svelte.config.ts", "svelte.config.mjs", "svelte.config.cjs",
                      "nuxt.config.ts", "nuxt.config.js", "nuxt.config.mjs")


def _config_roots(root):
    """Scan roots a framework config names. A vite.config.* at the root with `root: "<folder>"`; else each top
    folder with a svelte.config.* or nuxt.config.* in it (its src/ when that holds UI files). [] for none."""
    for f in ("vite.config.ts", "vite.config.js", "vite.config.mjs", "vite.config.mts"):
        m = _VITE_ROOT.search(read_safe(os.path.join(root, f), root) or "")
        if m:
            top = os.path.normpath(m.group(1).lstrip("./") or ".")
            if top != "." and _dir_in(root, top): return _inside(root, [top], [])
    # (O1930) a framework config at the root names the root app: Nuxt 4 keeps it in app/ (elk), Nuxt 3 in top folders;
    # a docs/ folder with its own nuxt.config is a second site, not the app
    if any(os.path.isfile(os.path.join(root, f)) for f in _FRAMEWORK_CONFIGS if f.startswith("nuxt")):
        if _holds(root, "app", (".vue",)): return ["app"]
        tops = [d for d in ("components", "pages", "layouts", "composables") if _holds(root, d, (".vue", ".ts"))]
        if tops: return _inside(root, tops, [])
    found = []
    try: tops = sorted(os.listdir(root))
    except OSError: tops = []
    for d in tops:
        if d in SKIP_DIRS or d.startswith(".") or not _dir_in(root, d): continue
        if any(os.path.isfile(os.path.join(root, d, f)) for f in _FRAMEWORK_CONFIGS):
            found.append(os.path.join(d, "src") if _holds(root, os.path.join(d, "src"), UI_EXTS) else d)
    return _inside(root, found, [])


def _router(root, deps, limits, scan_roots=(), is_library=False):
    has = lambda *names: any(n in deps for n in names)
    if has("next") or any(os.path.exists(os.path.join(root, f)) for f in ("next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs")):
        if any(NEXT_FILES.search(p) for top in ("app", "src/app") for p in _walk(root, top, (".tsx", ".jsx", ".ts", ".js"))):
            return "next-app"
        # the pages router (linkwarden apps/web/pages): every file under pages/ is a route, except api/ and _app, _document
        if any(_holds(root, os.path.join(d, top), (".tsx", ".jsx")) for d in (".", *scan_roots) for top in ("pages", "src/pages")):
            return "next-pages"
        limits.append("profile.router is not measured: a Next project with no app/ and no pages/ router.")
        return None
    if has("astro"): return "astro"
    # (O1936) SvelteKit routes src/routes/**/+page.svelte, Nuxt routes pages/**: both are file routes extract-flows.sh
    # reads. A config that moves the folder (kit.files.routes; Nuxt srcDir or dir.pages) is not read: not measured.
    for name, dep, conf, moved in (("sveltekit", "@sveltejs/kit", "svelte.config", r"\bfiles\s*:\s*\{[^}]*\broutes\s*:"),
                                   ("nuxt", "nuxt", "nuxt.config", r"\bsrcDir\s*:|\bdir\s*:\s*\{[^}]*\bpages\s*:")):
        if not has(dep): continue
        cfgs = [os.path.join(d, f) for d in (".", *scan_roots, *{os.path.dirname(r) for r in scan_roots})
                for f in (conf + e for e in (".js", ".ts", ".mjs", ".cjs")) if os.path.isfile(os.path.join(root, d, f))]
        hit = next((c for c in cfgs if re.search(moved, _read(os.path.join(root, c)))), None)
        if hit:
            limits.append("profile.router is not measured: %s moves the routes folder, which the audit does not read." % os.path.normpath(hit))
            return None
        return name
    if any(d.startswith("@inertiajs/") for d in deps):
        if re.search(r"""^\s*gem\s+['"]inertia_rails['"]""", _read(os.path.join(root, "Gemfile")), re.M): return "inertia-rails"
        if has("@adonisjs/inertia") or os.path.exists(os.path.join(root, "adonisrc.ts")): return "inertia-adonis"
        limits.append("profile.router is not measured: an Inertia project whose backend is neither Rails nor AdonisJS.")
        return None
    # remix-flat-routes or @react-router/fs-routes (documenso apps/remix): the router mounts every file in an app/routes/ folder
    apps = [d if os.path.basename(d) == "app" else os.path.join(d, "app") for d in (".", *scan_roots)]
    if has("react-router", "@remix-run/react") and any(os.path.isdir(os.path.join(root, a, "routes")) and (has("remix-flat-routes", "@react-router/fs-routes")
                                                       or "flatRoutes(" in _read(os.path.join(root, a, "routes.ts"))) for a in apps):
        return "remix-flat"
    # (O1936) React Router framework mode lists its routes as code in app/routes.ts (route(), index(), layout(), prefix(),
    # often spread from other files): the audit does not read that code, so no route count stands
    conf = sorted({os.path.normpath(os.path.join(a, "routes" + e)) for a in apps for e in (".ts", ".js", ".mts", ".mjs")
                   if "@react-router/dev/routes" in _read(os.path.join(root, a, "routes" + e))})
    if has("react-router", "@remix-run/react") and conf:
        limits.append("profile.router is not measured: %s list%s the React Router routes as code (route(), index(), layout()), "
                      "which the audit does not read." % (", ".join(conf[:5]) + (" and %d more" % (len(conf) - 5) if len(conf) > 5 else ""), "s" if len(conf) == 1 else ""))
        return None
    # (O1936) a router library whose route table is code the audit does not read: "no router" would read as 0 routes
    other = [n for n in ("vue-router",) if n in deps]   # @solidjs/router routes are <Route path> tags, which the React pass reads
    if other and not has("react-router", "react-router-dom", "@tanstack/react-router", "@nanostores/router"):
        limits.append("profile.router is not measured: the project depends on %s, whose routes the audit does not read." % " and ".join(other))
        return None
    libs = [r for r, names in (("tanstack", ("@tanstack/react-router", "@tanstack/router", "@tanstack/react-start", "@tanstack/start")),
                               ("react-router", ("react-router", "react-router-dom")),
                               ("nanostores", ("@nanostores/router",))) if has(*names)]
    if len(libs) > 1:
        limits.append("profile.router is not measured: the project depends on %s." % " and ".join(libs))
        return None
    # A library (main or exports in package.json) that only links with the router and defines no route has no routes.
    if libs and is_library and not any(scope_of(p, {}) == "app" and ROUTE_DEF.search(_read(os.path.join(root, p)))
                                       for top in scan_roots for p in _walk(root, top, (".ts", ".tsx", ".js", ".jsx"))):
        return "none"
    return libs[0] if libs else "none"


def _stack(deps):
    """The UI stacks the dependency list names, in STACKS order; [] when it names none."""
    return [k for k, _n, names in STACKS if any(n in deps for n in names)]


# A docs site is a second site in the repo, with its own theme: Docusaurus (--ifm-*), VitePress (--vp-*), Nextra,
# Starlight, VuePress, Rspress, Fumadocs, Docsify, or a docs/, website/ or storybook/ workspace. Its declarations are not
# the app's tokens: a monorepo's Docusaurus custom.css read as the whole design system.
DOCS_DEPS = ("@docusaurus/core", "vitepress", "nextra", "@astrojs/starlight", "vuepress", "@vuepress/core", "@rspress/core",
             "rspress", "fumadocs-core", "docsify", "docsify-cli")
# a Nextra theme.config.tsx is not read: an app may name its own theme file so; Nextra is found by its dependency
DOCS_CONFIG = re.compile(r"^(docusaurus|rspress)\.config\.(t|j|mj|cj)s$|^\.(vitepress|vuepress|docusaurus)$")
DOCS_DIRS = ("docs", "doc", "documentation", "website", "storybook")


@functools.lru_cache(maxsize=1024)
def docs_site(root, folder):
    """The docs site a folder (relative to root) sits in, as a relative path, or None. The walk goes up to the first
    package.json: a folder with a docs config file is a site; a package is one when it depends on a docs generator or
    its folder is named docs, website or storybook. The project root itself is never a docs site: there the site is the app."""
    d = os.path.normpath(folder)
    while d not in ("", ".", os.sep) and not d.startswith(".."):
        try: names = os.listdir(os.path.join(root, d))
        except OSError: names = []
        if any(DOCS_CONFIG.match(n) for n in names): return d
        if "package.json" in names:
            pkg = _json(os.path.join(root, d, "package.json"), root) or {}
            deps = {**(pkg.get("dependencies") or {}), **(pkg.get("devDependencies") or {})} if isinstance(pkg, dict) else {}
            return d if any(n in deps for n in DOCS_DEPS) or os.path.basename(d).lower() in DOCS_DIRS else None
        d = os.path.dirname(d)
    return None


def app_scan_roots(root, scan_roots):
    """The scan roots that are not in a docs site; all of them when every one is (a run scoped to the docs site)."""
    app = [r for r in scan_roots if docs_site(root, r) is None]
    return app or list(scan_roots)


def _token_source(root, scan_roots, limits):
    found = []
    scan_roots = app_scan_roots(root, scan_roots)  # a docs site's theme is not the app's token source
    css = [p for top in scan_roots for p in _walk(root, top, (".css",))]
    if any(re.search(r"@theme\b|:root\s*\{[^}]*--[\w-]+\s*:", _read(os.path.join(root, p))) for p in css): found.append("css")
    if any(re.search(r"\btheme\s*:", _read(os.path.join(root, d, f))) for d in (".", *scan_roots) if os.path.isdir(os.path.join(root, d))
           for f in os.listdir(os.path.join(root, d)) if re.match(r"tailwind\.config\.(t|j|mj|cj)s$", f)):
        found.append("tailwind-config")
    code = [p for top in scan_roots for p in _walk(root, top, (".ts", ".tsx", ".js", ".jsx"))]
    sb = os.path.join(root, ".storybook")
    preview = [os.path.join(".storybook", f) for f in sorted(os.listdir(sb)) if re.match(r"preview\.(t|j)sx?$", f)] if os.path.isdir(sb) else []
    themes = set()
    for p in code + preview:
        text = _read(os.path.join(root, p))
        if p in code and THEME_CALL.search(text): themes.add("ts-theme")
        for m in THEME_PROP.finditer(text):
            # the theme a provider gets is a kit's own (`value={defaultSystem}` from @chakra-ui/react), or one the project declares
            src = re.search(r"""import\s*\{[^}]*\b%s\b[^}]*\}\s*from\s*['"]([^'"]+)['"]""" % re.escape(m.group(3)), text) if m.group(3) else None
            kit = src and any(src.group(1) == k or src.group(1).startswith(k + "/") for k in KIT_PACKAGES)
            if kit: themes.add("kit-theme")
            elif p in code: themes.add("ts-theme")
    found += [t for t in ("ts-theme", "kit-theme") if t in themes]
    # a token file outside the scan roots (.storybook, docs) counts only when app code names it: next16's
    # docs/captype/captype.tokens.json is a doc the app never imports (inventory-project.sh counts by the same rule)
    tok = lambda f: f == "tokens.json" or f.endswith(".tokens.json")
    named = lambda f: any(f in _read(os.path.join(root, p)) for p in code + css)
    if any(tok(os.path.basename(p)) for top in scan_roots for p in _walk(root, top, (".json",))) or \
            any(tok(f) and named(f) for top in (".storybook", "docs") for f in map(os.path.basename, _walk(root, top, (".json",)))):
        found.append("dtcg")
    if not found:
        limits.append("profile.tokenSource is not measured: no @theme or :root variables, tailwind.config theme, TS theme call, kit theme on a provider or tokens.json was found.")
        return None
    return found[0] if len(found) == 1 else found


def _alias_path(root, spec, scan_roots):
    """`@/components/ui` → the first of <scan root>/components/ui or ./components/ui that exists; else kept as written."""
    # limit: the folder is found by existence, not read from tsconfig paths (comments, baseUrl and project references
    # make tsconfig hard to read without typescript); a project whose alias points elsewhere sets profile.kit itself.
    m = re.match(r"[@~]/(.*)", spec)
    if not m: return spec
    return next((os.path.normpath(os.path.join(r, m.group(1))) for r in list(scan_roots) + ["."]
                 if os.path.isdir(os.path.join(root, r, m.group(1)))), spec)


# A kit that ships as a package. limit: the common React kits only; any other one is set in workbench.json profile.kit.
KIT_PACKAGES = ("@chakra-ui/react", "@mui/material", "@mantine/core", "antd", "@radix-ui/themes", "react-bootstrap")


def _kit(root, scan_roots, deps, limits, is_library=False):
    ui = ((_json(os.path.join(root, "components.json")) or {}).get("aliases") or {}).get("ui")
    if ui: return [_alias_path(root, ui, scan_roots)]
    # a library package (main or exports in package.json) is a kit as a whole: its own components folder (grafana-ui)
    if is_library:
        own = [os.path.join(r, "components") for r in scan_roots if os.path.isdir(os.path.join(root, r, "components"))]
        if own: return own
    declares = re.compile(r"export\s+(default\s+)?(function|const|class)\s+Button\b|export\s+default\s+Button\b|export\s*\{[^}]*\bButton\b")
    # only a ui/ or primitives/ folder; a domain folder that happens to hold a Button (adonis
    # inertia/components/agent-prism) is a kit only when workbench.json profile.kit names it
    dirs = sorted({os.path.dirname(p) for top in scan_roots for p in _walk(root, top, (".tsx", ".jsx"))
                   if re.match(r"button\.(t|j)sx$", os.path.basename(p), re.I) and scope_of(p, {}) == "app"
                   and os.path.basename(os.path.dirname(p)) in ("ui", "primitives")
                   and declares.search(_read(os.path.join(root, p)))},
                  key=lambda d: (d.count("/"), d))
    if dirs: return dirs[:1]
    pkgs = [k for k in KIT_PACKAGES if k in deps]
    if pkgs: return pkgs
    limits.append("profile.kit is not measured: no components.json ui alias, no ui/ or primitives/ folder whose button file declares Button, and no known component library package; a domain folder counts only when the project profile names it (profile.kit).")
    return None


def workbench(root="."):
    """The project's Storybook Workbench settings (workbench_settings.py), or {} where that file is not shipped (the audit)."""
    # beside this file: python -I puts no script folder on sys.path
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path: sys.path.insert(0, here)
    try: import workbench_settings
    except ImportError: return {}
    return workbench_settings.read(root)


def _inside(root, paths, limits):
    """workbench.json is the scanned repo's own file: keep only folders inside the project that cannot read as a flag."""
    keep, top = [], os.path.realpath(root)
    for p in paths if isinstance(paths, list) else []:
        real = os.path.realpath(os.path.join(root, p)) if isinstance(p, str) else ""
        rel = os.path.relpath(real, top) if real else ""
        # whitespace or a control character could split one root into two words for a bash reader, so any segment could read as a flag
        if (rel and not p.startswith("/") and (real == top or real.startswith(top + os.sep)) and os.path.isdir(real)
                and not re.search(r"[\s\x00-\x1f\x7f]", rel) and not any(s.startswith("-") for s in rel.split(os.sep))):
            keep.append(rel)
        else:
            limits.append("profile.scanRoots: %r in .storybook/workbench.json is not a folder inside the project; it is ignored." % (p,))
    return keep


def _nearest_pkg(root, top):
    d = os.path.normpath(top)
    while d not in ("", ".", os.sep):
        p = _json(os.path.join(root, d, "package.json"))
        if p: return p
        d = os.path.dirname(d)
    return {}


def detect_profile(root=".", scan_roots=None):
    """(profile, limits). A key in .storybook/workbench.json `profile` wins over a detected value; explicit scan roots win over both."""
    limits = []
    pkg = _json(os.path.join(root, "package.json")) or {}
    over = workbench(root).get("profile") or {}
    if not isinstance(over, dict): over = {}
    roots = list(scan_roots or _inside(root, over.get("scanRoots"), limits) or _scan_roots(root))
    # the root's deps and each scan root's nearest package.json (a monorepo app: apps/remix/package.json has react-router)
    deps = {}
    for p in [pkg] + [_nearest_pkg(root, r) for r in app_scan_roots(root, roots)]:  # a docs site's Next is not the app's router
        deps.update({**(p.get("dependencies") or {}), **(p.get("devDependencies") or {})})
    limits.extend(_unscanned(root, roots))
    if not scan_roots and not over.get("scanRoots"): limits.extend(_chosen_by_ui(root, roots) + _not_ui_limit(root, roots))
    if not roots: limits.append("profile.scanRoots is not measured: no src/, app/frontend/, inertia/, resources/js/, a folder a vite, svelte or nuxt config names, web/, an app/, components/ or pages/ with UI files, lib/, or packages/*/src (at the root, or in a workspace one or two folders down); pass the scan paths.")
    globs = story_globs(root)
    profile = {
        "scanRoots": roots,
        "workspaceRoot": _workspace_root(root),
        "router": _router(root, deps, limits, roots, bool(pkg.get("main") or pkg.get("exports"))) if "router" not in over else None,
        "tokenSource": _token_source(root, roots, limits) if "tokenSource" not in over else None,
        "kit": _kit(root, roots, deps, limits, bool(pkg.get("main") or pkg.get("exports"))) if "kit" not in over else None,
        "storyFiles": globs if globs is not None else ["**/*.stories.*", "**/*.story.*"],
        "stack": _stack(deps),
    }
    # (O1933) a stack the audit does not read: say so, so the counts are not taken as the app's (spartan: Angular)
    unread = [n for n in ("@angular/core", "solid-js", "preact", "lit", "@builder.io/qwik", "ember-source") if n in deps]
    if "@angular/core" in unread or (unread and not profile["stack"]):
        limits.append("profile.stack: the project depends on %s, which the audit does not read as UI%s; component, page, state "
                      "and unused counts do not describe that code." % (" and ".join(unread), " (Angular components are .ts with .html templates)" if "@angular/core" in unread else ""))
    # with no stack the audit reads, those counts are no measure at all: the inventory writes them as null, and "no
    # router" is no measure of the routes either
    if unread and not profile["stack"]:
        profile["unreadStack"] = unread
        if profile["router"] == "none" and "router" not in over:
            profile["router"] = None
            limits.append("profile.router is not measured: the routes of a %s app are not read." % " and ".join(unread))
    if globs is None and "storyFiles" not in over: limits.append("profile.storyFiles: there is no .storybook/main.*, so only the *.stories.* and *.story.* names are read.")
    for k, v in over.items():
        if k in profile and k != "scanRoots": profile[k] = v
    if not os.path.exists(os.path.join(root, "package.json")) and "router" not in over and profile["router"] == "none":
        profile["router"] = None  # no dependency list: "no router" is not measured, it is unknown
        limits.append("profile.router is not measured: there is no package.json.")
    if profile["router"] not in ROUTERS and profile["router"] is not None:
        limits.append("profile.router %r has no rule; layers treat it as not measured." % profile["router"])
    return profile, sorted(set(limits), key=limits.index)


def stored_profile(root="."):
    """(profile, limits): the profile the inventory wrote (its limits are already in the inventory), else a fresh one."""
    # SBW_REPORTS: the stage reports' folder (default .storybook); the audit points it at its run folder
    inv = _json(os.path.join(os.environ.get("SBW_REPORTS") or os.path.join(root, ".storybook"), "project-inventory.json")) or {}
    if not isinstance(inv.get("profile"), dict): return detect_profile(root)
    # the inventory file is committed in the scanned repo, so its roots pass the same check as a workbench.json override
    limits, profile = [], dict(inv["profile"])
    profile["scanRoots"] = _inside(root, profile.get("scanRoots"), limits)
    return profile, [l.replace("in .storybook/workbench.json", "in .storybook/project-inventory.json") for l in limits]


def scope_of(path, profile):
    """app · mounted · story · test · scaffold · workbench, for a path relative to the project root."""
    p = os.path.normpath(path).replace(os.sep, "/")
    name = p.rsplit("/", 1)[-1]
    globs = [g for g in profile.get("storyFiles") or [] if not g.endswith(".mdx")]
    if p.startswith(".storybook/") or "/.storybook/" in p:
        # a story the project keeps in .storybook/ (next16, astro6: .storybook/stories) is a story when its own main.*
        # names it (those globs start with .storybook/); everything else there is the workbench: config, wrappers
        return "story" if any(g.startswith(".storybook/") and _glob_match(g, p) for g in globs) else "workbench"
    # a file in a __stories__/ folder (a decorator, a story helper) is a story file, as __tests__/ is a test folder
    if re.search(r"\.(stories|story)\.", name) or "/__stories__/" in "/" + p or any(_glob_match(g, p) for g in globs): return "story"
    # a Cypress e2e file is name_spec.ts and a Deno test name_test.ts (O1962): `_spec.` and `_test.` are test names too
    if re.search(r"[._](test|spec)\.", name) or kind_of(p) == "support": return "test"
    if "/stories/" in "/" + p: return "scaffold"
    router = profile.get("router")
    if router == "next-app" and re.search(r"(^|/)(src/)?app/", p) and NEXT_FILES.search(p): return "mounted"
    # a monorepo package's Next app (documenso apps/docs/src/app, O1827 (2)) mounts its special files whatever the main router is
    if re.match(r"(apps|packages)/[^/]+/(src/)?app/", p) and NEXT_FILES.search(p): return "mounted"
    # Next's pages router mounts every file under a pages/ folder (pages/_app and pages/_document too; api/ is an endpoint)
    if router == "next-pages" and re.search(r"(^|/)pages/", p) and p.endswith((".tsx", ".jsx", ".ts", ".js")): return "mounted"
    # remix-flat: app/routes/ files are routes, and app/root and app/entry.client|server are the router's own entries.
    # limit: a colocated non-route file in app/routes/ (a v2 route folder's helper) reads mounted too; upgrade: the
    # flat-routes rule per file (a `+` folder, or route/_layout/_index names), as extract-flows.sh flat_route reads it.
    if router == "remix-flat" and re.search(r"(^|/)app/(routes/.*|root|entry\.(client|server))\.(t|j)sx?$", p): return "mounted"
    # Astro routes nothing under a _ file or folder in src/pages (astro-paper pages/posts/[...slug]/_components/)
    if router == "astro" and ((p.startswith("src/pages/") and not re.search(r"/_", p[len("src/pages"):])) or re.match(r"src/middleware\.", p)): return "mounted"
    #  SvelteKit mounts src/routes/**/+page.svelte, +layout.svelte, +error.svelte and their +page.ts, +server.ts;
    # Nuxt mounts pages/, layouts/, app.vue and error.vue. Nothing imports them.
    stack = profile.get("stack") or []
    if "svelte" in stack and re.search(r"(^|/)src/routes/(.*/)?\+[^/]+\.(svelte|[jt]s)$", p): return "mounted"
    if "vue" in stack and re.search(r"(^|/)(pages|layouts)/.*\.vue$|(^|/)(app|error)\.vue$", p) and "nuxt" in stack: return "mounted"
    if router in ("inertia-rails", "inertia-adonis") and ("/pages/" in "/" + p or "/entrypoints/" in "/" + p
                                                          or re.search(r"(^|/)(inertia/app|ssr)/[^/]+\.(t|j)sx?$", p)):
        return "mounted"
    return "app"


# Bucket a file by where it lives: a reusable component, a route/page, an app shell
# (App.tsx, src root), Storybook *scaffold* (the init tutorial under src/stories/),
# or test/factory *support*. The flat real/dead totals conflated these, so the Codex
# runs kept re-separating "17 real, but only 11 are components — the rest are the SB
# starter + the factory." scaffold/support are reported separately and excluded from
# the component real/dead headline (they're not app code to write stories for).
def kind_of(path, root="."):
    p = "/" + path.lstrip("./")
    if "/stories/" in p:                       # Storybook init tutorial components
        return "scaffold"
    if ("/test/" in p or "/tests/" in p or "/__tests__/" in p or "/__mocks__/" in p
            or "/factories/" in p or "/fixtures/" in p or "/mocks/" in p
            or "/cypress/" in p or "/e2e/" in p or "/playwright/" in p  # (O1985) end-to-end test folders
            or ".factory." in p or ".fixture." in p or ".mock." in p or ".mocks." in p):
        return "support"
    # shadcn-style installed primitives are vendored, not authored. With no components.json a `ui/`
    # folder is the project's own design system, and the parts an audit is there to read.
    if ("/components/ui/" in p or "/ui/" in p) and os.path.exists(os.path.join(root, "components.json")):
        return "vendor"
    if "/components/" in p:
        return "component"
    if p.endswith(".d.ts"):                    # a declaration has no runtime, so no importer can make it live
        return "module"
    # a .ts file holds no JSX: with no PascalCase export it is data or a helper, not a part (a client test app: 166
    # `*.gallery.ts` config objects read as dead components). `export const Button = styled.button` keeps its kind.
    if p.endswith(".ts") and not re.search(r"^export\s+(?:default\s+)?(?:const|let|function|class)\s+[A-Z][\w$]*[a-z]", _read(os.path.join(root, path)), re.M):
        return "module"
    if "/pages/" in p or "/routes/" in p or "/views/" in p:
        return "page"
    # Non-component source modules: types, helpers, hooks, utils, services, api, store, etc.
    # These are real code but NOT UI components — they pollute the "most imported components"
    # view (a types.ts is imported everywhere, so it tops the list). Bucket them as `module`
    # and keep them out of the component headline + the real[] list. (Vadim: "I see types and
    # helpers in most-imported — I want only components used in prod.")
    if ("/lib/" in p or "/utils/" in p or "/util/" in p or "/helpers/" in p or "/hooks/" in p
            or "/services/" in p or "/api/" in p or "/store/" in p or "/stores/" in p
            or "/context/" in p or "/contexts/" in p or "/constants/" in p or "/config/" in p
            or "/types/" in p or p.endswith("/types.ts") or p.endswith(".types.ts") or p.endswith("/constants.ts")
            or p.endswith("/utils.ts") or p.endswith("/helpers.ts") or p.endswith("/api.ts")):
        return "module"
    # After the module test: every file in a Rails app holds "/app/", so this test first made lib/ and hooks/ pages.
    if "/app/" in p:
        return "page"
    return "app"


# (O1950, O1963) A file the project ships but did not write: a minified build (skin.min.css), a file in a vendor or
# third-party folder, or a library copied under public/ or static/ (appsmith's TinyMCE skins in public/static/js/skins/):
# the unminified twin of a .min file there, or a file under a js/, lib/ or libs/ folder there. The project's own public/
# CSS (public/styles.css) stays. The health report leaves these files out of the values fact, so the colours task and
# the colour plan count the same records. Not a scope: an app may import a src/vendor/ module, and the parts facts read it.
VENDOR_DIR = re.compile(r"(^|/)(vendors?|third[-_]party|bower_components|node_modules)/", re.I)
MIN_FILE = re.compile(r"\.min\.[a-z0-9]+$", re.I)


def vendored(path, root="."):
    """True for a file the project ships but did not write, for a path relative to root."""
    p = os.path.normpath(path).replace(os.sep, "/")
    if MIN_FILE.search(p) or VENDOR_DIR.search(p): return True
    m = re.search(r"(^|/)(public|static)/", p)
    if not m: return False
    twin = re.sub(r"\.([a-z0-9]+)$", r".min.\1", p, flags=re.I)
    return (twin != p and os.path.isfile(os.path.join(root, twin))) or bool(re.search(r"/(js|lib|libs|libraries|vendor)/", p[m.start():])) \
        or bool(re.search(r"@\d+\.\d+\.\d+(\.min)?\.(js|css)$", p))  # (O1985) a versioned library file: echarts@5.4.3.js


def git_state(root="."):
    """(commit, dirty, limits) of the code a report measured; no git or no commit yet -> None.
    The repo is untrusted: its config may name an fsmonitor, a hook or a filter driver that `git status` would run, so git
    reads no global or system config, fsmonitor and hooks are off, and a repo that defines a filter gets dirty: None. A submodule is not entered: its own config would apply there."""
    # No lazy fetch either: a partial clone with a missing HEAD object would start `git fetch` with the repo's own
    # core.sshCommand. An older git ignores GIT_NO_LAZY_FETCH, so a promisor repo gets dirty: None.
    env = {**os.environ, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_NO_LAZY_FETCH": "1", "GIT_OPTIONAL_LOCKS": "0", "GIT_ALLOW_PROTOCOL": "none"}  # no transport
    def git(*a):
        try: return subprocess.run(("git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + os.devnull, "-c", "protocol.allow=never", "-C", root) + a,
                                   capture_output=True, text=True, timeout=10, env=env).stdout.strip()
        except (OSError, subprocess.SubprocessError): return ""
    commit = git("rev-parse", "--short", "HEAD") or None
    if not commit: return None, None, []
    if git("config", "--get", "extensions.partialclone") or git("config", "--get-regexp", r"^remote\..*\.promisor$"):
        return commit, None, ["dirty is not measured: the repo is a partial clone, and `git status` could fetch through its own git config."]
    if git("config", "--get-regexp", r"^filter\."):
        return commit, None, ["dirty is not measured: the repo's git config defines a filter driver, which `git status` would run."]
    return commit, bool(git("status", "--porcelain", "--ignore-submodules=all", "--", ".", ":!.storybook")), []


if __name__ == "__main__":
    verb, args = (sys.argv[1:2] or [""])[0], sys.argv[2:]
    root = args[0] if args else "."
    if verb == "profile":
        prof, lim = detect_profile(root, args[1:] or None)
        print(json.dumps({"profile": prof, "limits": lim}))
    elif verb == "git":
        c, d, lim = git_state(root)
        print(json.dumps({"commit": c, "dirty": d, "limits": lim}))
    elif verb == "scope":
        prof = stored_profile(root)[0]
        for line in sys.stdin:
            f = line.rstrip("\n")
            if f: print("%s\t%s\t%s" % (f, scope_of(f, prof), kind_of(f, root)))
    else:
        print(__doc__.split("\n\n")[1], file=sys.stderr)
        sys.exit(2)
