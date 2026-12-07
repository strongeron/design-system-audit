#!/usr/bin/env bash
# extract-flows.sh — Phase 3 ground truth: routes + flows + overlays + edges + nav.
#
# Discovers every navigable surface in the app so the agent knows what page
# and flow stories to author — AND how those surfaces connect. Route NODES are
# only half the picture; an audit of "all connections" must also enumerate the
# EDGES between them and every SOURCE of navigation (not just page bodies).
# That second half is what a page-body-only sweep misses (the classic miss:
# the always-present sidebar/header/footer chrome).
#
# Detects (programmatically — no LLM judgment):
#   ROUTE NODES
#   1. React Router routes (<Route path=...>)
#   2. Next.js Pages Router (pages/**, excludes pages/api)
#   3. Next.js App Router (app/**/page.tsx)
#   4. TanStack Router file-based routes (routes/**)
#   4a. Remix / React Router flat routes (app/routes/**, remix-flat-routes or @react-router/fs-routes)
#   4b. Inertia / generic imperative router (router.get/post/visit("/path"))
#       — covers Inertia-static (Rails/Laravel adapters), wouter, and any
#         "router.<verb>('/path')" convention the 4 file-based flavors miss.
#   5. Ad-hoc page switchers (const [page, setPage] = useState plus setPage())
#   6. Wizard / step machines (useState plus step OR setStep with numeric flow)
#   7. Modal/Dialog/Sheet overlays (<Dialog open=...>, <Modal open=...>)
#   EDGES + SOURCES (v1.13 — the connection half)
#   8. Navigation edges (<Link href/to>, router.visit/get/post, internal <a href>)
#   9. Persistent-nav sources (sidebar/header/footer/nav chrome — the layout
#      that links from every screen, so it is NEVER found by a page-body sweep)
#
# Output: writes .storybook/flows.json plus prints human summary.
#
# Usage:
#   extract-flows.sh                # scan profile.scanRoots (file_scope.py: the inventory's profile, else detected)
#   extract-flows.sh path/to/src    # custom scan path (wins over profile.scanRoots)
#   extract-flows.sh --out file     # custom output path
#
# Stack profile and file scope come from shared/scripts/file_scope.py:
#   - a file whose scope is story, test, workbench or scaffold is never read;
#   - profile.router gates the stack rules (next-app → Next app + pages routes, astro → src/pages, tanstack → routes/);
#   - profile.router inertia-rails, inertia-adonis or null has no route rule here: routes are "not measured"
#     (null, plus a `limits` line) and no other rule's guess fills them. Edges, nav sources, overlays,
#     wizards, page switchers and role signals are still read.
#
# Exit codes:
#   0  flows written
#   1  no routes AND no ad-hoc switcher found (probably static site / library)
#   2  bad invocation

set -uo pipefail

command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 not found in PATH. Install python3 (Alpine: apk add python3; Debian: apt install python3)." >&2; exit 2; }

# SBW_REPORTS: the folder for the stage reports (default .storybook). The audit points it at its run folder, so it writes
# nothing into the client's .storybook/.
OUT_PATH="${SBW_REPORTS:-.storybook}/flows.json"
SCAN_PATHS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT_PATH="$2"; shift 2 ;;
    -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
    *) SCAN_PATHS+=("$1"); shift ;;
  esac
done

# The stack profile: the one the inventory wrote, else detected (file_scope.stored_profile). Only the profile limits
# about what this layer reads (router, scanRoots, storyFiles) go into flows.json.
_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FILE_SCOPE="$_here/file_scope.py"; [[ -f "$FILE_SCOPE" ]] || FILE_SCOPE="$_here/../../../shared/scripts/file_scope.py"   # an export, or the source tree
TMP_PROFILE=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
python3 -I - "$FILE_SCOPE" > "$TMP_PROFILE" <<'PYEOF' || { echo "ERROR: file_scope.py could not read the stack profile." >&2; rm -f "$TMP_PROFILE"; exit 2; }
import json, os, sys
sys.path.insert(0, os.path.dirname(sys.argv[1]))
import file_scope
profile, limits = file_scope.stored_profile(".")
# the inventory keeps its profile limits in its own `limits`; the router cause lives there
inv = file_scope._json(os.path.join(os.environ.get("SBW_REPORTS") or ".storybook", "project-inventory.json")) or {}
limits = [l for l in limits + (inv.get("limits") or []) if l.startswith(("profile.router", "profile.scanRoots", "profile.storyFiles"))]
print(json.dumps({"profile": profile, "limits": sorted(set(limits), key=limits.index)}))
PYEOF
ROUTER=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["profile"].get("router") or "null")' "$TMP_PROFILE")
# (O1981) a scan root from the profile is the scanned repo's data: keep it only when it is a folder inside the project that
# cannot read as a flag (no leading -, no .. segment, no whitespace or control character). Roots arrive NUL-separated.
_root_ok() {
  local r="$1" real top
  [[ -n "$r" && "$r" != -* && "$r" != /* && "/$r/" != */../* && "$r" != *[[:space:][:cntrl:]]* && -d "$r" ]] || { echo "WARN: scan root ignored (not a folder inside the project): $(printf %q "$r")" >&2; return 1; }
  real="$(cd -- "$r" && pwd -P)" && top="$(pwd -P)" && [[ "$real" == "$top" || "$real" == "$top"/* ]] || { echo "WARN: scan root ignored (outside the project): $(printf %q "$r")" >&2; return 1; }
}
if [[ ${#SCAN_PATHS[@]} -eq 0 ]]; then
  while IFS= read -r -d '' cand; do _root_ok "$cand" && SCAN_PATHS+=("$cand"); done \
    < <(python3 -I -c 'import json,sys; sys.stdout.write("".join(r + "\0" for r in json.load(open(sys.argv[1]))["profile"].get("scanRoots") or []))' "$TMP_PROFILE")
fi
if [[ ${#SCAN_PATHS[@]} -eq 0 ]]; then
  echo "ERROR: no scan path found: profile.scanRoots is empty (file_scope.py). Pass an explicit path." >&2
  rm -f "$TMP_PROFILE"; exit 2
fi

# profile.router is the gate for the stack rules (a stack fact from the dependency list). The route-definition
# counting below (dominantRouter) stays: it is a map fact. A router with no rule here measures no routes.
IS_NEXT=0; IS_ASTRO=0; IS_TANSTACK=0; IS_REMIX=0; IS_FILEROUTES=0; ROUTES_MEASURED=1; BACKEND=0
case "$ROUTER" in
  next-app|next-pages)  IS_NEXT=1 ;;
  astro)     IS_ASTRO=1 ;;
  tanstack)  IS_TANSTACK=1 ;;
  remix-flat) IS_REMIX=1 ;;
  sveltekit|nuxt) IS_FILEROUTES=1 ;;   # (O1936) file routes: src/routes/**/+page.svelte, pages/**
  react-router|nanostores|none) ;;
  inertia-rails|inertia-adonis) ROUTES_MEASURED=0; BACKEND=1 ;;   # measured only when the backend's lister runs
  *)         ROUTES_MEASURED=0 ;;
esac

TMP_ASTRO=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_FILEROUTES=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_ENDPOINTS=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_DYNHREF=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_REACT_ROUTES=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_NEXT_PAGES=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_NEXT_APP=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_TANSTACK=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_REMIX=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_INERTIA=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_NANOSTORES=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_ADHOC=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_WIZARDS=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_OVERLAYS=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_EDGES=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_NAV=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_NAVCAND=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_ROLES=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_SKIP=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_BACKEND=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
trap 'rm -f $TMP_PROFILE $TMP_OK $TMP_SKIP $TMP_BACKEND $TMP_ASTRO $TMP_FILEROUTES $TMP_ENDPOINTS $TMP_DYNHREF $TMP_REACT_ROUTES $TMP_NEXT_PAGES $TMP_NEXT_APP $TMP_TANSTACK $TMP_REMIX $TMP_INERTIA $TMP_NANOSTORES $TMP_ADHOC $TMP_WIZARDS $TMP_OVERLAYS $TMP_EDGES $TMP_NAV $TMP_NAVCAND $TMP_ROLES' EXIT

# ─── 0. Backend routes: the framework's own lister (foundation part 6, run-folder T2) ──────────────────
# Inertia on Rails or AdonisJS keeps its routes in the backend. On a trusted project (design-check.sh --trust) this runs
# the project's own lister from the project root, with no stdin and a timeout: `bin/rails routes -E` or
# `node ace list:routes --json`. Each route keeps its evidence (Rails: the Source Location line in config/routes.rb;
# AdonisJS: start/routes.ts and "<METHOD> <pattern>") and, where the handler is readable, the Inertia page it renders.
# Untrusted, no lister, or a lister that fails: routes stay "not measured", with the cause.
if [[ $BACKEND -eq 1 ]]; then
  SB_ROUTER="$ROUTER" python3 -I - > "$TMP_BACKEND" <<'PYEOF'
import glob, json, os, re, subprocess, sys
router = os.environ["SB_ROUTER"]
root = os.path.realpath(".")
RAILS = router == "inertia-rails"
CMD = ["bin/rails", "routes", "-E"] if RAILS else ["node", "ace", "list:routes", "--json"]
TOOL = " ".join(CMD)
TIMEOUT = float(os.environ.get("SB_LISTER_TIMEOUT") or 120)
# Inertia page folders: Rails (vite_rails, jsbundling) and AdonisJS (inertia/, resources/js/).
PAGE_DIRS = ["app/frontend/pages", "app/frontend/Pages", "app/javascript/pages", "app/javascript/Pages",
             "inertia/pages", "resources/js/pages", "resources/js/Pages"]

def done(**kw):
    print(json.dumps({"tool": TOOL, **kw})); sys.exit(0)

def trusted():
    """The rule of parse.mjs isTrusted: SB_STATIC_ONLY=1 is a no; the real path, whole, on the trust list."""
    if os.environ.get("SB_STATIC_ONLY") == "1" or re.search(r"[\x00-\x1f]", root):
        return False
    # a folder another user made at a trusted path is not the one trusted
    try:
        if os.stat(root).st_uid != os.getuid(): return False
    except OSError:
        return False
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(os.environ.get("HOME", ""), ".config")
    try:
        return root in open(os.path.join(base, "storybook-workbench", "trusted-projects")).read().split("\n")
    except OSError:
        return False

def inside(rel):
    p = os.path.realpath(rel)
    return os.path.isfile(p) and p.startswith(root + os.sep)

def read(rel):
    try:
        return open(rel, encoding="utf-8", errors="replace").read()
    except OSError:
        return None

def page_file(name):
    hits = {}
    for f in (f"{d}/{name}{e}" for d in PAGE_DIRS for e in (".tsx", ".jsx", ".ts", ".js")):
        if os.path.isfile(f):
            st = os.stat(f)
            hits.setdefault((st.st_dev, st.st_ino), f)     # pages/ and Pages/ are one folder on a case-blind disk
    return next(iter(hits.values())) if len(hits) == 1 else None

if not trusted():
    done(measured=False, cause=f"the project is not trusted, so its `{TOOL}` is not run (design-check.sh --trust)")
if RAILS and not inside("bin/rails"):
    done(measured=False, cause="the project has no bin/rails file of its own")
if RAILS and not os.access("bin/rails", os.X_OK):
    done(measured=False, cause="bin/rails is not executable")
if not RAILS and not (inside("ace.js") or inside("ace")):
    done(measured=False, cause="the project has no ace or ace.js file of its own")
if not RAILS and not os.path.isfile("node_modules/@adonisjs/core/package.json"):
    done(measured=False, cause="@adonisjs/core is not installed in the project's node_modules")
try:
    # its own process group, so a timeout stops the children too (a Spring server, a sleeping child holding the pipe)
    proc = subprocess.Popen([os.path.join(root, CMD[0]), *CMD[1:]] if RAILS else CMD, cwd=root, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
except OSError as e:
    done(measured=False, cause=f"`{TOOL}` could not start: {e.strerror}: {e.filename}")
try:
    stdout, stderr = proc.communicate(timeout=TIMEOUT)
except subprocess.TimeoutExpired:
    os.killpg(proc.pid, 9)
    done(measured=False, cause=f"`{TOOL}` ran past {TIMEOUT:g} s and was stopped")
run = subprocess.CompletedProcess(proc.args, proc.returncode, stdout, stderr)
if run.returncode != 0:
    # The app's boot error can hold a database URL or a key, so flows.json gets only the error's class name (a word such
    # as EnvValidationException or Bundler::GemNotFound); the first words go to this console only.
    text = " ".join((run.stderr.strip() or run.stdout).split())
    print(f"extract-flows: `{TOOL}` failed (exit {run.returncode}): {text[:200]}", file=sys.stderr)
    kind = re.search(r"\b([A-Z][A-Za-z]+(?:::[A-Z][A-Za-z]+)*(?:Error|Exception|NotFound|Missing))\b", text)
    done(measured=False, cause=f"`{TOOL}` failed (exit {run.returncode}){': ' + kind.group(1) if kind else ''}; run it in the project to see why")

routes, endpoints, unresolved, limits = [], [], [], []
def page_route(r, page, page_from):
    pf = page_file(page)
    routes.append({**r, "page": page, "pageFile": pf, "pageFrom": page_from})
    if not pf:
        limits.append(f"{r['verb']} {r['path']}: the page {page!r} has no single file under {', '.join(PAGE_DIRS)}")

if RAILS:
    # `bin/rails routes -E` (actionpack lib/action_dispatch/routing/inspector.rb, ConsoleFormatter::Expanded): blocks of
    # "--[ Route N ]---", then "Key | value" rows: Prefix, Verb, URI, Controller#Action, Source Location (Rails 8.1+).
    text, blocks, engine = run.stdout, [], 0
    for ln in text.splitlines():
        if re.match(r"^\[ Routes for (?!application ])", ln):
            engine = text[text.index(ln):].count("--[ Route ")   # a mounted engine's table: its paths lack the mount
            break
        if ln.startswith("--[ Route "):
            blocks.append({})
        elif blocks and "|" in ln:
            k, _, v = ln.partition("|")
            blocks[-1][k.strip()] = v.strip()
    if engine:
        limits.append(f"{engine} routes of mounted engines left out: their paths are relative to the mount")
    resolver = any("component_path_resolver" in (read(f) or "") for f in glob.glob("config/initializers/*.rb"))
    gem = 0
    for b in blocks:
        verb, path, ca, src = b.get("Verb", ""), b.get("URI", ""), b.get("Controller#Action", ""), b.get("Source Location", "")
        path = path.replace("(.:format)", "") or "/"
        inline = re.search(r'component:\s*"([^"]+)"', ca)        # `inertia :x` in routes.rb: inertia_rails draws it
        m = re.match(r"^(/.*):(\d+)$", src)
        rel = os.path.relpath(os.path.realpath(m.group(1)), root) if m else None
        if rel and rel.startswith(".."):
            rel = None
        if not rel and not inline:
            gem += 1                                             # Source Location in a gem: a framework route
            continue
        r = {"verb": verb, "path": path, "name": b.get("Prefix") or None, "controller": ca, "file": rel,
             "line": int(m.group(2)) if rel else None}
        if inline:
            # the Source Location is inertia_rails' own patch; the line is the one `inertia :x` in a routes file, if one
            seg = re.escape(path.rstrip("/").rsplit("/", 1)[-1])
            hits = [(f, i + 1) for f in ["config/routes.rb", *sorted(glob.glob("config/routes/**/*.rb", recursive=True))]
                    for i, l in enumerate((read(f) or "").split("\n")) if re.search(rf"\binertia\b\s*\(?\s*[:\"']{seg}\b", l)]
            r["file"], r["line"] = hits[0] if len(hits) == 1 else (None, None)
            page_route(r, inline.group(1), {"file": r["file"], "line": r["line"], "how": "inertia route"} if r["file"] else None)
            continue
        if "GET" not in verb.split("|"):
            endpoints.append({**r, "router": "rails"}); continue
        ctrl, sep, action = ca.partition("#")
        if not sep:                                              # a redirect or a mounted Rack app: no controller action
            endpoints.append({**r, "router": "rails"}); continue
        cfile = f"app/controllers/{ctrl}_controller.rb"
        src_text = read(cfile) if re.fullmatch(r"[a-z0-9_/]+", ctrl) else None
        if src_text is None:
            unresolved.append({**r, "reason": f"{cfile} is not in the project"}); continue
        lines = src_text.split("\n")
        at = next((i for i, l in enumerate(lines) if re.match(rf"^\s*def\s+{re.escape(action)}\b", l)), None)
        if at is None:
            unresolved.append({**r, "reason": f"{cfile} defines no `def {action}`"}); continue
        indent = re.match(r"^\s*", lines[at]).group(0)
        head = lines[at].split(action, 1)[1]
        if ";" in head or re.match(r"\s*(\([^)]*\))?\s*=", head):  # `def show; end`, `def show = render …`
            body = head
        else:
            end = next((j for j in range(at + 1, len(lines)) if re.match(rf"^{indent}end\b", lines[j])), len(lines))
            body = "\n".join(lines[at + 1:end])
        names = set(re.findall(r"""(?:render\s*\(?\s*inertia:|render_inertia\s*\(?)\s*["']([^"']+)["']""", body))
        how = {"file": cfile, "line": at + 1}
        if len(names) == 1:
            page_route(r, names.pop(), {**how, "how": "render inertia"})
        elif names:
            unresolved.append({**r, "reason": f"{cfile}:{at + 1} renders {len(names)} pages: {', '.join(sorted(names))}"})
        elif re.search(r"render\s*\(?\s*inertia:\s*(?![{]|true\b)", body):
            unresolved.append({**r, "reason": f"{cfile}:{at + 1} renders a computed page name"})
        elif re.search(r"\b(render|redirect_to|redirect_back(_or_to)?|head|send_file|send_data|respond_to)\b", body) \
                and not re.search(r"(render\s*\(?\s*inertia:|render_inertia)", body):
            endpoints.append({**r, "router": "rails"})                 # renders JSON, redirects: no screen
        elif glob.glob(f"app/views/{ctrl}/{action}.*"):
            unresolved.append({**r, "reason": f"renders the view template app/views/{ctrl}/{action}, not an Inertia page"})
        elif resolver:
            unresolved.append({**r, "reason": "no page name in the action, and the project sets component_path_resolver"})
        elif page_file(f"{ctrl}/{action}"):
            # inertia_rails' default component path is "<controller_path>/<action>" (default render, `render inertia: true`)
            page_route(r, f"{ctrl}/{action}", {**how, "how": "default render"})
        else:
            unresolved.append({**r, "reason": f"{cfile}:{at + 1} names no page, and no page file {ctrl}/{action} exists"})
    if gem:
        limits.append(f"{gem} framework routes left out: their Source Location is in a gem (Action Mailbox, Active Storage, …)")
else:
    # `node ace list:routes --json` (@adonisjs/core src/cli_formatters/routes_list.ts, formatAsJSON): a list of
    # {domain, routes: [{name, pattern, methods, handler: {type, moduleNameOrPath, method}, middleware}]}.
    # the app's own log lines ("[02:23:04] INFO …") can come before and after the JSON: take the first line that
    # starts a JSON list of {domain, routes}
    domains = None
    for m in re.finditer(r"^\[", run.stdout, re.M):
        try:
            val = json.JSONDecoder().raw_decode(run.stdout, m.start())[0]
        except ValueError:
            continue
        if isinstance(val, list) and all(isinstance(x, dict) and "routes" in x for x in val):
            domains = val; break
    if domains is None:
        done(measured=False, cause=f"`{TOOL}` printed no JSON list of routes: {' '.join(run.stdout.split())[:120]!r}")
    imports = (json.loads(read("package.json") or "{}").get("imports") or {})
    def module_file(spec):
        for k, v in imports.items():
            if k.endswith("*") and spec.startswith(k[:-1]) and isinstance(v, str):
                spec = v.replace("*", spec[len(k) - 1:])
        stem = re.sub(r"\.(js|ts)$", "", os.path.normpath(spec))
        return next((stem + e for e in (".ts", ".tsx", ".js") if inside(stem + e)), None)
    ROUTES_FILE = "start/routes.ts" if os.path.isfile("start/routes.ts") else None
    # limit: the lister gives no line, so a route's evidence is the routes file and "<METHOD> <pattern>"; upgrade: find
    # the router.<verb>('<pattern>') line in start/routes.ts (a group's prefix and a resource route make that a guess)
    limits.append(f"routes: `{TOOL}` gives no line for a route, so each route's evidence is "
                  f"{ROUTES_FILE or 'no file (the project has no start/routes.ts)'} and its \"<METHOD> <pattern>\", not a line.")
    for d in domains:
        for x in d.get("routes") or []:
            verb = "|".join(m for m in x.get("methods") or [] if m != "HEAD")
            path = x.get("pattern") or ""
            h = x.get("handler") or {}
            r = {"verb": verb, "path": path, "name": x.get("name") or None, "file": ROUTES_FILE, "text": f"{verb} {path}",
                 "handler": f"{h.get('moduleNameOrPath')}.{h.get('method')}" if h.get("type") == "controller" else h.get("type")}
            if d.get("domain") not in (None, "root"):
                r["domain"] = d["domain"]
            if "GET" not in verb.split("|"):
                endpoints.append({**r, "router": "adonis"}); continue
            cfile = module_file(h.get("moduleNameOrPath") or "") if h.get("type") == "controller" else None
            if not cfile:
                unresolved.append({**r, "reason": "the handler is a closure, so the lister names no file" if h.get("type") != "controller"
                                   else f"{h.get('moduleNameOrPath')} does not resolve to a file in the project"})
                continue
            lines = (read(cfile) or "").split("\n")
            meth = re.escape(h.get("method") or "handle")
            at = next((i for i, l in enumerate(lines) if re.match(rf"^\s*(?:(?:public|async|static)\s+)*{meth}\s*\(", l)), None)
            if at is None:
                unresolved.append({**r, "reason": f"{cfile} defines no method {h.get('method')}"}); continue
            indent = re.match(r"^\s*", lines[at]).group(0)
            end = next((j for j in range(at + 1, len(lines)) if re.match(rf"^{indent}\}}", lines[j])), len(lines))
            body = "\n".join(lines[at:end])
            names = set(re.findall(r"""inertia\.render\s*\(\s*["'`]([^"'`$]+)["'`]""", body))
            if len(names) == 1:
                page_route(r, names.pop(), {"file": cfile, "line": at + 1, "how": "inertia.render"})
            elif names or "inertia.render" in body:
                unresolved.append({**r, "reason": f"{cfile}:{at + 1} renders {len(names) or 'a computed'} page{'s' if len(names) > 1 else ''}"
                                                  + (f": {', '.join(sorted(names))}" if names else "")})
            else:
                endpoints.append({**r, "router": "adonis"})             # JSON, a redirect, a file: no screen
done(measured=True, routes=routes, endpoints=endpoints, unresolved=unresolved, limits=limits)
PYEOF
  [[ "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("measured"))' "$TMP_BACKEND" 2>/dev/null)" == True ]] && ROUTES_MEASURED=1
fi

# ─── File scope: the files no pass reads ─────────────────────────────────────
# One rule for every layer (file_scope.py `scope`): a story (`*.stories.*`, `*.story.*`, a `.storybook/main.*` glob),
# a test or its support (fixtures, mocks, factories), the Storybook tutorial scaffold and anything under `.storybook/`
# are not app code, so they give no route, edge, nav source, switcher, wizard, overlay or role signal.
# The paths are kept as `find` prints them, which is how `grep -r` prints them too.
# TMP_OK, the files a pass may read (the repo is untrusted): a regular file,
# not a link, whose real path is inside the project and whose name has no newline. find prints the names NUL-separated,
# so a newline in a name (`src/x\n/dev/zero:1:`) cannot split one path into two, and a fixed folder (src/pages) under a
# committed `src -> ..` link is not in it. Every pass's list goes through in_scope, which keeps only these files.
TMP_OK=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
for p in "${SCAN_PATHS[@]}" pages src/pages app src/app src/routes app/routes; do
  [[ -d "$p" ]] && find "$p" -type f \( -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" -o -name "*.astro" -o -name "*.md" -o -name "*.mdx" -o -name "*.svelte" -o -name "*.vue" -o -name "*.mjs" \) \
    -not -path "*/node_modules/*" -print0 2>/dev/null
done | python3 -I -c '
import os, sys
top = os.path.realpath(".")
for raw in sorted(set(sys.stdin.buffer.read().split(b"\0"))):
    try: p = raw.decode()
    except UnicodeDecodeError: continue
    real = os.path.realpath(p)
    if p and "\n" not in p and "\r" not in p and not os.path.islink(p) and os.path.isfile(p) and (real == top or real.startswith(top + os.sep)):
        print(p)
' > "$TMP_OK"
python3 -I "$FILE_SCOPE" scope . < "$TMP_OK" | awk -F'\t' '$2 == "story" || $2 == "test" || $2 == "workbench" || $2 == "scaffold" { print $1 }' > "$TMP_SKIP"
# in_scope: keep the lines (`file`, or `file:line:text`) whose file is in TMP_OK and in scope.
in_scope() { awk -F: -v ok="$TMP_OK" -v skip="$TMP_SKIP" 'BEGIN { while ((getline f < ok) > 0) keep[f] = 1; while ((getline f < skip) > 0) out[f] = 1 } ($1 in keep) && !($1 in out)'; }

# ─── 1. React Router (<Route ... path=...>) ─────────────────────────────────
# Two-pass: catches both single-line (`<Route path="/x">`) and Prettier multi-line
# (`<Route\n  path="/x"\n>`). Without the second pass, Prettier-formatted apps
# report 0 routes — the dominant production failure mode.
for p in "${SCAN_PATHS[@]}"; do
  # Pass A — single-line declarations
  grep -D skip -rEn "<Route\s+[^>]*path\s*=" "$p" --include="*.tsx" --include="*.jsx" 2>/dev/null \
    | in_scope \
    | head -200 >> "$TMP_REACT_ROUTES" || true

  # Pass B — multi-line declarations. Read each file once, scan for <Route then
  # the first path= within ~10 lines. Uses POSIX bracket classes (not GNU `\s`)
  # so the awk runs portably on macOS BSD awk.
  while IFS= read -r f; do
    awk -v file="$f" '
      /<Route([[:space:]]|$)/ { in_route=1; route_start=NR; next }
      in_route && /path[[:space:]]*=[[:space:]]*["'\''{]/ {
        print file ":" route_start ":" $0
        in_route=0; next
      }
      in_route && NR - route_start > 10 { in_route=0 }
    ' "$f" 2>/dev/null
  done < <(grep -D skip -rl "<Route" "$p" --include="*.tsx" --include="*.jsx" 2>/dev/null \
            | in_scope \
            | head -200) >> "$TMP_REACT_ROUTES" || true
done

# Dedupe by file:line (single-line + multi-line passes may overlap)
sort -u -t: -k1,2 "$TMP_REACT_ROUTES" -o "$TMP_REACT_ROUTES" 2>/dev/null || true

# ─── 2. Next.js Pages Router (pages/*.tsx, excludes pages/api/) ─────────────
# Gated on profile.router next-app (a Next project that also keeps a pages/ router). A pages-router-only Next
# project has profile.router null, so its routes are not measured. pages/ alone is not a Next router.
if [[ $IS_NEXT -eq 1 ]]; then
  if [[ -d pages ]]; then
    find pages -type f \( -name "*.tsx" -o -name "*.jsx" \) -not -path "*/api/*" -not -name "_*" \
      2>/dev/null | in_scope > "$TMP_NEXT_PAGES" || true
  fi
  if [[ -d src/pages ]]; then
    find src/pages -type f \( -name "*.tsx" -o -name "*.jsx" \) -not -path "*/api/*" -not -name "_*" \
      2>/dev/null | in_scope >> "$TMP_NEXT_PAGES" || true
  fi
fi

# ─── 3. Next.js App Router (app/**/page.tsx) ────────────────────────────────
# Gated on profile.router next-app: an `app/page.tsx` with no `next` dependency is not a Next route.
[[ $IS_NEXT -eq 1 ]] && for p in app src/app; do
  # a _folder is private: Next routes nothing under it
  [[ -d "$p" ]] && find "$p" -type f -name "page.tsx" -not -path "*/_*" 2>/dev/null | in_scope >> "$TMP_NEXT_APP" || true
done

# ─── 3b. Astro file routes (src/pages/**) ───────────────────────────────────
# A route is a page a person sees (.astro, .md, .mdx). A .ts or .js file under src/pages (api/ too) answers a
# request: it is an endpoint, counted apart in 3c.
if [[ $IS_ASTRO -eq 1 && -d src/pages ]]; then
  find src/pages -type f \( -name "*.astro" -o -name "*.md" -o -name "*.mdx" \) \
    -not -name "_*" -not -path "src/pages/*/_*" 2>/dev/null | in_scope | sort > "$TMP_ASTRO" || true   # Astro skips a _ file or folder
fi

# ─── 3c. Endpoints: request handlers, not screens ─────────────────────
# Astro src/pages/**/*.ts|js, Next app/**/route.ts|js and pages/api/**. Each line is "<router><TAB><file>".
if [[ $IS_ASTRO -eq 1 && -d src/pages ]]; then
  find src/pages -type f \( -name "*.ts" -o -name "*.js" \) -not -name "_*" -not -name "*.d.ts" 2>/dev/null \
    | in_scope | sort | awk '{ print "astro\t" $0 }' >> "$TMP_ENDPOINTS" || true
fi
if [[ $IS_NEXT -eq 1 ]]; then
  for p in app src/app; do
    [[ -d "$p" ]] && find "$p" -type f \( -name "route.ts" -o -name "route.js" \) 2>/dev/null \
      | in_scope | sort | awk '{ print "nextjsApp\t" $0 }' >> "$TMP_ENDPOINTS" || true
  done
  for p in pages src/pages; do
    [[ -d "$p/api" ]] && find "$p/api" -type f \( -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" \) 2>/dev/null \
      | in_scope | sort | awk '{ print "nextjsPages\t" $0 }' >> "$TMP_ENDPOINTS" || true
  done
fi

# ─── 3d. SvelteKit and Nuxt file routes (O1936) ─────────────────────────────
# SvelteKit: each src/routes/**/+page.svelte (or +page@x.svelte) is a page, each +server.ts|js an endpoint. Nuxt: each
# file under a pages/ folder of a nuxt.config folder (or its app/, Nuxt 4) is a route, except a -name file (Nuxt's
# ignorePrefix). The files come from TMP_OK minus TMP_SKIP, so a story or a test is no route. Each line is
# "<router><TAB><file>" (router sveltekit or nuxt; sveltekit-endpoint lines go to the endpoints).
if [[ $IS_FILEROUTES -eq 1 ]]; then
  SB_ROUTER="$ROUTER" python3 -I - "$TMP_OK" "$TMP_SKIP" > "$TMP_FILEROUTES" <<'PYEOF' || true
import os, re, sys
skip = {l.rstrip("\n") for l in open(sys.argv[2])}
files = [l.rstrip("\n") for l in open(sys.argv[1]) if l.strip() and l.rstrip("\n") not in skip]
if os.environ["SB_ROUTER"] == "sveltekit":
    for f in files:
        n, b = os.path.normpath(f), os.path.basename(f)
        if not re.search(r"(^|/)src/routes/", n): continue
        if re.fullmatch(r"\+page(@[^.]*)?\.svelte", b): print("sveltekit\t" + f)
        elif re.fullmatch(r"\+server\.(ts|js)", b): print("sveltekit-endpoint\t" + f)
else:
    tops = set()
    for d, subs, fs in os.walk("."):
        subs[:] = [x for x in subs if x != "node_modules" and not x.startswith(".")] if d.count(os.sep) < 3 else []
        if any(re.fullmatch(r"nuxt\.config\.(ts|js|mjs|cjs)", x) for x in fs): tops.add(os.path.normpath(d))
    pages = [os.path.normpath(os.path.join(t, s)) for t in tops for s in ("pages", "app/pages")]
    for f in files:
        n = os.path.normpath(f)
        if (any(n.startswith(p + os.sep) for p in pages) and re.search(r"\.(vue|tsx|jsx|ts|js|mjs)$", n)
                and not n.endswith(".d.ts") and not os.path.basename(n).startswith("-")):
            print("nuxt\t" + f)
PYEOF
  { grep -E '^sveltekit-endpoint	' "$TMP_FILEROUTES" || true; } | sed 's/^sveltekit-endpoint/sveltekit/' >> "$TMP_ENDPOINTS"
  { grep -vE '^sveltekit-endpoint	' "$TMP_FILEROUTES" || true; } > "$TMP_FILEROUTES.k"; mv "$TMP_FILEROUTES.k" "$TMP_FILEROUTES"
fi

# ─── 4. TanStack Router file-based (routes/**) ──────────────────────────────
# Gated on profile.router tanstack: a routes/ folder alone is also Remix or React Router (a leftover
# app/routes/favicon[.]ico.tsx gave a phantom route on an Astro site).
[[ $IS_TANSTACK -eq 1 ]] && for p in src/routes app/routes; do
  [[ -d "$p" ]] && find "$p" -type f \( -name "*.tsx" -o -name "*.jsx" \) 2>/dev/null \
    | grep -v "__root" | in_scope >> "$TMP_TANSTACK" || true
done

# ─── 4a. Remix / React Router flat file routes (app/routes/**) ─────────────────
# Gated on profile.router remix-flat (remix-flat-routes or @react-router/fs-routes). The URL rules are in flat_route below.
[[ $IS_REMIX -eq 1 ]] && for p in "${SCAN_PATHS[@]}" app/routes; do
  [[ -d "$p" ]] && find "$p" -type f -path "*app/routes/*" \( -name "*.tsx" -o -name "*.jsx" -o -name "*.ts" -o -name "*.js" \) \
    -not -name "*.d.ts" -not -path "*/node_modules/*" 2>/dev/null | in_scope >> "$TMP_REMIX" || true
done
sort -u "$TMP_REMIX" -o "$TMP_REMIX"

# ─── 4b. Inertia / generic imperative router (router.get/post("/x")) ───────
# The file-based flavors (1-4) miss apps whose routes are declared imperatively
# in a TS/JS adapter: Inertia-static (Rails/Laravel), wouter, custom routers.
# Pattern: a `router.<verb>("/path"` or `Router.<verb>("/path"` string literal.
# visit/replace are left out: they navigate to a route, they do not define one (they are edges, pass 8).
# Scan .ts AND .tsx/.jsx — adapters are frequently plain .ts with no JSX.
for p in "${SCAN_PATHS[@]}"; do
  grep -D skip -rEn "(^|[^A-Za-z])[Rr]outer\.(get|post|put|patch|delete)\s*\(\s*[\"'\`]/" "$p" \
    --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null \
    | in_scope | grep -vE "^[^:]*\.d\.ts(:|$)" \
    | head -200 >> "$TMP_INERTIA" || true
done
sort -u -t: -k1,2 "$TMP_INERTIA" -o "$TMP_INERTIA" 2>/dev/null || true

# ─── 4c. nanostores router (@nanostores/router — createRouter({name:'/path'})) ─
# nanostores declares routes as a name→pattern object map (often a `routePatterns`
# const) passed to createRouter(). All file-based + imperative flavors miss it, so
# a nanostores app reports routeCount:0. Gate on the createRouter() CALL SITE (rare —
# the one router-definition file), NOT the @nanostores/router import (which every store
# consumer pulls in; gating on the import + head cap drops the actual definition file).
# Then extract each `name: "/path"` (bare or quoted key, value starting with "/").
for p in "${SCAN_PATHS[@]}"; do
  while IFS= read -r f; do
    # Pass A — single-line `name: "/path"`
    grep -nE "[\"']?[A-Za-z0-9_-]+[\"']?[[:space:]]*:[[:space:]]*[\"']/[^\"']*[\"']" "$f" 2>/dev/null \
      | F="$f" awk '{ print ENVIRON["F"] ":" $0 }' \
      | head -200
    # Pass B — multi-line: a bare/quoted KEY alone on a line (Prettier wraps long
    # route entries so the "/path" value lands on the NEXT line). Pass A (same-line)
    # misses these — the classic nanostores under-extraction. Synthesize a
    # `key: "/path"` snippet so the Python parser reads name + path identically.
    awk -v file="$f" '
      /^[[:space:]]*"?[A-Za-z0-9_-]+"?[[:space:]]*:[[:space:]]*$/ {
        k=$0; sub(/^[[:space:]]+/,"",k); sub(/[[:space:]]*:[[:space:]]*$/,"",k); gsub(/"/,"",k)
        key=k; keyline=NR; pend=1; next
      }
      pend==1 {
        if (match($0, /"\/[^"]*"/)) { print file ":" keyline ":" key ": " substr($0,RSTART,RLENGTH) }
        pend=0
      }
    ' "$f" 2>/dev/null | head -200
  done < <(grep -D skip -rlE "createRouter[[:space:]]*\(" "$p" \
            --include="*.ts" --include="*.tsx" 2>/dev/null \
            | in_scope | grep -vE "^[^:]*\.d\.ts(:|$)" \
            | head -20) >> "$TMP_NANOSTORES" || true
done
sort -u -t: -k1,2 "$TMP_NANOSTORES" -o "$TMP_NANOSTORES" 2>/dev/null || true

# ─── 5. Ad-hoc page switcher (const [page, setPage] = useState) ─────────────
for p in "${SCAN_PATHS[@]}"; do
  grep -D skip -rEln "const\s+\[\s*(page|view|screen|tab|currentPage|activePage)\s*,\s*set" "$p" \
    --include="*.tsx" --include="*.jsx" 2>/dev/null \
    | in_scope \
    | head -50 >> "$TMP_ADHOC" || true
done

# ─── 6. Wizard / step machine ───────────────────────────────────────────────
for p in "${SCAN_PATHS[@]}"; do
  # (a) by conventional state name: const [step, setStep] = useState<number>
  grep -D skip -rEln "const\s+\[\s*(step|currentStep|activeStep|stepIndex)\s*,\s*set(Step|CurrentStep|ActiveStep)" "$p" \
    --include="*.tsx" --include="*.jsx" 2>/dev/null \
    | in_scope \
    | head -50 >> "$TMP_WIZARDS" || true
  # (b) by component shape: a *Wizard/Stepper/Onboarding/Checkout/MultiStep
  #     component that uses useState — catches arbitrary step vars (e.g. `i`/`setI`)
  #     that pass (a) misses. POSIX patterns (BSD/GNU grep safe).
  grep -D skip -rElE "(function|const)[[:space:]]+[A-Za-z0-9_]*(Wizard|Stepper|Onboarding|Checkout|MultiStep)" "$p" \
    --include="*.tsx" --include="*.jsx" 2>/dev/null \
    | in_scope \
    | while IFS= read -r f; do grep -qE "useState" "$f" 2>/dev/null && echo "$f"; done \
    | head -50 >> "$TMP_WIZARDS" || true
done
sort -u "$TMP_WIZARDS" -o "$TMP_WIZARDS" 2>/dev/null || true

# ─── 7. Modal / Dialog / Sheet overlays (<Dialog open={...}>) ───────────────
# Same multi-line treatment as <Route> — Prettier wraps prop-heavy overlay tags.
for p in "${SCAN_PATHS[@]}"; do
  # Pass A — single-line
  grep -D skip -rEn "<(Dialog|Modal|Sheet|Drawer|Popover|AlertDialog)\s+[^>]*\bopen\s*=" "$p" \
    --include="*.tsx" --include="*.jsx" 2>/dev/null \
    | in_scope \
    | head -100 >> "$TMP_OVERLAYS" || true

  # Pass B — multi-line (POSIX awk, no GNU `\s` / `\b`)
  while IFS= read -r f; do
    awk -v file="$f" '
      /<(Dialog|Modal|Sheet|Drawer|Popover|AlertDialog)([[:space:]]|$)/ { in_tag=1; tag_start=NR; next }
      in_tag && /[[:space:]]open[[:space:]]*=/ {
        print file ":" tag_start ":" $0
        in_tag=0; next
      }
      in_tag && NR - tag_start > 10 { in_tag=0 }
    ' "$f" 2>/dev/null
  done < <(grep -D skip -rl -E "<(Dialog|Modal|Sheet|Drawer|Popover|AlertDialog)" "$p" --include="*.tsx" --include="*.jsx" 2>/dev/null \
            | in_scope \
            | head -100) >> "$TMP_OVERLAYS" || true

  # Pass C — custom overlays: role="dialog"/"alertdialog" gated by an open prop
  #          (modals built as <div role="dialog"> rather than a named <Dialog> tag).
  #          Only counted when the file ALSO carries an open/isOpen prop, so a
  #          static role=dialog landmark isn't mistaken for a controllable overlay.
  #          Skip files a named-tag pass (A/B) already matched — otherwise a
  #          <Dialog role="dialog"> element double-counts as two overlays.
  while IFS= read -r f; do
    grep -qE "([^A-Za-z]open[[:space:]]*[:=?]|isOpen)" "$f" 2>/dev/null || continue
    grep -Fxq "$f" < <(cut -d: -f1 "$TMP_OVERLAYS" 2>/dev/null) && continue
    grep -nE "role[[:space:]]*=[[:space:]]*[\"'{]*(dialog|alertdialog)" "$f" 2>/dev/null | head -1 | F="$f" awk '{ print ENVIRON["F"] ":" $0 }'
  done < <(grep -D skip -rlE "role[[:space:]]*=[[:space:]]*[\"'{]*(dialog|alertdialog)" "$p" --include="*.tsx" --include="*.jsx" 2>/dev/null \
            | in_scope \
            | head -100) >> "$TMP_OVERLAYS" || true
done

sort -u -t: -k1,2 "$TMP_OVERLAYS" -o "$TMP_OVERLAYS" 2>/dev/null || true

# ─── 8. Navigation EDGES (the connections, not just the nodes) ──────────────
# A route inventory lists destinations; an edge inventory lists how you GET
# there. Without edges you cannot prove a flow is fully captured. Sources:
#   <Link href="/x"> / <Link to="/x">   (react-router, Inertia, Next)
#   router.visit/get/post("/x")          (Inertia, imperative)
#   <a href="/x">                        (internal anchors — leading slash only,
#                                         so external https:// links are excluded)
for p in "${SCAN_PATHS[@]}"; do
  # <Link href=/to=> — capture the target literal
  grep -D skip -rEn "<Link\s+[^>]*\b(href|to)\s*=\s*[\"'\`]/" "$p" \
    --include="*.tsx" --include="*.jsx" 2>/dev/null \
    | in_scope \
    | sed -E 's/^/link:/' | head -300 >> "$TMP_EDGES" || true
  # router.visit/get/post — imperative navigation edges (Inertia & friends)
  grep -D skip -rEn "(^|[^A-Za-z])[Rr]outer\.(visit|get|post|replace)\s*\(\s*[\"'\`]/" "$p" \
    --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null \
    | in_scope | grep -vE "^[^:]*\.d\.ts(:|$)" \
    | sed -E 's/^/visit:/' | head -300 >> "$TMP_EDGES" || true
  # internal <a href="/x"> anchors (leading slash → in-app, not external)
  grep -D skip -rEn "<a\s+[^>]*href\s*=\s*[\"']/" "$p" \
    --include="*.tsx" --include="*.jsx" --include="*.astro" 2>/dev/null \
    | in_scope \
    | sed -E 's/^/anchor:/' | head -2000 >> "$TMP_EDGES" || true
  # Astro: Prettier puts each attribute on its own line, so `href="/x"` often sits below its `<a`.
  # Count a bare `href="/…"` line in an .astro template as an anchor edge too.
  if [[ $IS_ASTRO -eq 1 ]]; then
    grep -D skip -rEn "^[[:space:]]*href[[:space:]]*=[[:space:]]*[\"']/" "$p" --include="*.astro" 2>/dev/null \
      | in_scope | sed -E 's/^/anchor:/' | head -2000 >> "$TMP_EDGES" || true
    # `href={localePath('x')}` — the target is computed at build time. Record it, never guess it.
    grep -D skip -rEn "href[[:space:]]*=[[:space:]]*\{" "$p" --include="*.astro" 2>/dev/null \
      | in_scope | head -500 >> "$TMP_DYNHREF" || true
  fi
  # nanostores imperative edges: openPage/redirectPage/replacePage($router, "routeName").
  # The file-based/anchor edge passes above NEVER see these (nanostores apps navigate
  # by route NAME via @nanostores/router, not href/Link/router.visit) — the classic
  # "nanostores app reports ~0 edges" miss. The target is a route NAME; the Python layer
  # resolves it to a path via the nanostores route map.
  grep -D skip -rEn "(openPage|redirectPage|replacePage)\s*\(\s*\\\$?router\s*,\s*[\"'][A-Za-z0-9_-]+[\"']" "$p" \
    --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null \
    | in_scope | grep -vE "^[^:]*\.d\.ts(:|$)" \
    | sed -E 's/^/openpage:/' | head -300 >> "$TMP_EDGES" || true
  # nanostores imperative edges: $router.open/replace("routeName")
  grep -D skip -rEn "\\\$?router\.(open|replace)\s*\(\s*[\"'][A-Za-z0-9_-]+[\"']" "$p" \
    --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null \
    | in_scope | grep -vE "^[^:]*\.d\.ts(:|$)" \
    | sed -E 's/^/routeropen:/' | head -300 >> "$TMP_EDGES" || true
  # Multi-line form: `openPage(` (or redirect/replace) with the route NAME on a following
  # line (Prettier wraps long calls). Synthesize a single-line `openPage($router, "name")`
  # snippet so parse_edge reads it identically. Bounded 4-line lookahead.
  while IFS= read -r f; do
    awk -v file="$f" '
      /(openPage|redirectPage|replacePage)[[:space:]]*\([[:space:]]*$/ { head=NR; pend=1; next }
      pend==1 {
        if (match($0, /["'\''][A-Za-z0-9_-]+["'\'']/)) {
          tok=substr($0,RSTART,RLENGTH); gsub(/["'\'']/,"",tok)
          print file ":" head ":openPage($router, \"" tok "\")"
          pend=0
        } else if (NR-head>4) pend=0
      }
    ' "$f" 2>/dev/null | sed -E 's/^/openpage:/'
  done < <(grep -D skip -rlE "(openPage|redirectPage|replacePage)[[:space:]]*\([[:space:]]*$" "$p" \
            --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null \
            | in_scope | grep -vE "^[^:]*\.d\.ts(:|$)" \
            | head -100) >> "$TMP_EDGES" || true
done
# dedupe edge lines (single-line + multi-line passes may overlap on the same head)
sort -u "$TMP_EDGES" -o "$TMP_EDGES" 2>/dev/null || true

# ─── 9. Persistent-nav SOURCES (the chrome a page-body sweep never sees) ────
# Layout chrome links from EVERY screen. Because it lives outside any single
# page component, a sweep scoped to "page bodies + what they render" misses it
# entirely — the #1 audit miss. Enumerate it explicitly as its own source.
# Two signals: (a) filename convention, (b) the navigation landmark / <nav> tag.
for p in "${SCAN_PATHS[@]}"; do
  # (a) by filename — Sidebar/Navbar/Header/Footer/Nav/Menu/Layout/AppShell/TopBar.
  #     Exclude overlay PRIMITIVES whose names contain header/footer but are modal
  #     chrome, not persistent nav (ModalFooter, DialogHeader, SheetHeader, …) —
  #     field-verified false positive: a page-body sweep already covers those.
  find "$p" -type f \( -name "*.tsx" -o -name "*.jsx" -o -name "*.astro" \) -not -path "*/pages/*" 2>/dev/null \
    | in_scope \
    | grep -iE "(sidebar|navbar|header|footer|topbar|nav-?menu|app-?shell|layout|drawer-?nav|/nav\.astro$)" \
    | grep -viE "(modal|dialog|sheet|popover|toast|tooltip)" \
    | sed -E 's/^/file:/' | head -100 >> "$TMP_NAV" || true
  # (b) by landmark — <nav> element or role="navigation"
  grep -D skip -rElE "(<nav([[:space:]>])|role[[:space:]]*=[[:space:]]*[\"'{]*navigation)" "$p" \
    --include="*.tsx" --include="*.jsx" --include="*.astro" 2>/dev/null \
    | in_scope \
    | { if [[ $IS_ASTRO -eq 1 ]]; then grep -v "/pages/"; else cat; fi; } \
    | sed -E 's/^/landmark:/' | head -100 >> "$TMP_NAV" || true
done
sort -u "$TMP_NAV" -o "$TMP_NAV" 2>/dev/null || true

# ─── 10. Role / access gating (WHO can reach each screen) ───────────────────
# A flow graph that ignores roles is a lie: the same route map looks completely
# different to an anonymous visitor, a signed-in user, and an admin. Capture the
# guards that gate access so the flow can be laid out in role lanes (public / user /
# admin / …) and audited per persona ("can an anon reach /billing? can a plain user
# reach /admin?"). Three signal classes, each tagged so the Python layer can classify:
#   guard  — JSX route guards: <ProtectedRoute>, <RequireAuth>, <AdminRoute>, <RoleGuard>…
#   decl   — declarative gating: requiresAuth / allowedRoles / roles:[...] / meta:{auth}
#   check  — imperative gating: requireRole(), hasRole(), user.role===, redirect to /login
# Best-effort + provenance (file:line) — the agent verifies guard→route mapping (the
# central router often declares routes AND guards in one file). See flow-capture.md
# "Step — explore roles".
for p in "${SCAN_PATHS[@]}"; do
  grep -D skip -rEn "<(ProtectedRoute|PrivateRoute|RequireAuth|RequireRole|RequireAdmin|AdminRoute|AuthGuard|RoleGuard|Authenticated|RestrictedRoute|AdminOnly|RoleBased)([[:space:]>/])" "$p" \
    --include="*.tsx" --include="*.jsx" --include="*.ts" 2>/dev/null \
    | in_scope | grep -vE "^[^:]*\.d\.ts(:|$)" | sed -E 's/^/guard:/' | head -200 >> "$TMP_ROLES" || true
  grep -D skip -rEn "(requires?Auth|required?Roles?|allowedRoles|roles?[[:space:]]*:[[:space:]]*\[|meta[[:space:]]*:[[:space:]]*\{[^}]*(auth|role))" "$p" \
    --include="*.tsx" --include="*.jsx" --include="*.ts" 2>/dev/null \
    | in_scope | grep -vE "^[^:]*\.d\.ts(:|$)" | sed -E 's/^/decl:/' | head -200 >> "$TMP_ROLES" || true
  grep -D skip -rEn "(requireRole[[:space:]]*\(|requireAuth[[:space:]]*\(|verify[A-Za-z]*(Session|Auth)[[:space:]]*\(|useRequire(Auth|Role)|hasRole[[:space:]]*\(|isAdmin[^A-Za-z]|(currentUser|user|session|auth)\.role[[:space:]]*===|redirect[[:space:]]*\([[:space:]]*[\"'\`]/?(login|signin))" "$p" \
    --include="*.tsx" --include="*.jsx" --include="*.ts" 2>/dev/null \
    | in_scope | grep -vE "^[^:]*\.d\.ts(:|$)" | sed -E 's/^/check:/' | head -200 >> "$TMP_ROLES" || true
done
sort -u "$TMP_ROLES" -o "$TMP_ROLES" 2>/dev/null || true

# ─── A router with no rule: routes are not measured ─────────────────────────
# Inertia on Rails or AdonisJS keeps its routes in the backend (config/routes.rb, start/routes.ts): its routes are the
# lister's (pass 0) or not measured. A null profile.router is a stack this layer cannot name. No other pass's guess
# (a stray <Route>, router.get) stands in.
if [[ $ROUTES_MEASURED -eq 0 || $BACKEND -eq 1 ]]; then
  : > "$TMP_REACT_ROUTES"; : > "$TMP_NEXT_PAGES"; : > "$TMP_NEXT_APP"; : > "$TMP_ASTRO"; : > "$TMP_ENDPOINTS"; : > "$TMP_FILEROUTES"
  : > "$TMP_TANSTACK"; : > "$TMP_REMIX"; : > "$TMP_INERTIA"; : > "$TMP_NANOSTORES"
fi

# ─── Counts ──────────────────────────────────────────────────────────────────
REACT_ROUTE_COUNT=$(wc -l < "$TMP_REACT_ROUTES" | tr -d ' ')
NEXT_PAGES_COUNT=$(wc -l < "$TMP_NEXT_PAGES" | tr -d ' ')
ASTRO_COUNT=$(wc -l < "$TMP_ASTRO" | tr -d ' ')
FILEROUTE_COUNT=$(wc -l < "$TMP_FILEROUTES" | tr -d ' ')
DYNHREF_COUNT=$(wc -l < "$TMP_DYNHREF" | tr -d ' ')
NEXT_APP_COUNT=$(wc -l < "$TMP_NEXT_APP" | tr -d ' ')
TANSTACK_COUNT=$(wc -l < "$TMP_TANSTACK" | tr -d ' ')
REMIX_COUNT=$(wc -l < "$TMP_REMIX" | tr -d ' ')   # route files: layouts and endpoints too
INERTIA_COUNT=$(wc -l < "$TMP_INERTIA" | tr -d ' ')
NANOSTORES_COUNT=$(wc -l < "$TMP_NANOSTORES" | tr -d ' ')
ADHOC_COUNT=$(wc -l < "$TMP_ADHOC" | tr -d ' ')
WIZARD_COUNT=$(wc -l < "$TMP_WIZARDS" | tr -d ' ')
OVERLAY_COUNT=$(wc -l < "$TMP_OVERLAYS" | tr -d ' ')
EDGE_COUNT=$(wc -l < "$TMP_EDGES" | tr -d ' ')
# Unique files, not raw signal lines — a file can match both the filename and
# landmark passes; the JSON dedupes by file, so the summary must too.
# `grep -c . || echo 0` emits '0\n0' on empty input (grep prints 0 AND exits 1, so
# the `|| echo 0` fires too) — that multiline value broke printf %d and the [[ -gt ]]
# nav-sweep guard below. awk 'NF{n++} END{print n+0}' always emits one integer
# (matches the fix already in extract-prop-shapes.sh).
NAV_COUNT=$(cut -d: -f2- "$TMP_NAV" 2>/dev/null | sort -u | awk 'NF{n++} END{print n+0}')

BACKEND_COUNT=0
[[ $BACKEND -eq 1 && $ROUTES_MEASURED -eq 1 ]] && BACKEND_COUNT=$(python3 -I -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["routes"]))' "$TMP_BACKEND")
TOTAL_ROUTES=$((ASTRO_COUNT + FILEROUTE_COUNT + REMIX_COUNT + REACT_ROUTE_COUNT + NEXT_PAGES_COUNT + NEXT_APP_COUNT + TANSTACK_COUNT + INERTIA_COUNT + NANOSTORES_COUNT + BACKEND_COUNT))

# ─── L1: under-extraction self-diagnosis ─────────────────────────────────────
# A fixed-idiom extractor silently under-reports the (N+1)th navigation convention —
# the nanostores miss reported 27 routes / 2 edges where the truth was ~46. This makes
# the miss LOUD: sweep for navigation-SHAPED call sites with a deliberately broad net,
# subtract the file:line locations already captured as edges, and surface the remainder.
# Unmatched candidates are the smoking gun for an idiom the passes above don't know yet.
# (Resolution is the agent's job — see references/flow-capture.md "When extraction under-reports".)
for p in "${SCAN_PATHS[@]}"; do
  # No \b — BSD grep -E ignores it (the rest of this script uses (^|[^A-Za-z]) for the same reason).
  grep -D skip -rEn "([A-Za-z_]*[Nn]avigate[A-Za-z]*|redirect[A-Za-z]*|openPage|redirectPage|replacePage|go[Tt]o)[[:space:]]*\(|(history|\\\$?router|navigation)\.(push|replace|open|go|visit|get|post|navigate)[[:space:]]*\(" "$p" \
    --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" 2>/dev/null \
    | in_scope | grep -vE "^[^:]*\.d\.ts(:|$)" \
    | grep -vE "^[^:]*:[0-9]+:.*(^|[^A-Za-z])useNavigate[[:space:]]*\(" >> "$TMP_NAVCAND" || true
  # ↑ `const navigate = useNavigate()` gets the function; it goes nowhere. The calls of `navigate` are the candidates.
  # limit: a line that both calls useNavigate() and navigates is dropped too; rare in formatted code.
done
# Normalize candidates to file:line, then set-subtract captured edges.
# Candidate lines are `file:line:content` → fields 1,2.  (App paths carry no ':' so cut is safe.)
# (The subtraction runs after the JSON step, which also captures route helpers and multi-line JSX.)

# Determine dominant router flavor. File-based flavors win ties over the
# imperative inertia/generic flavor (a file-based convention is a stronger
# signal than scattered router.<verb> calls), so inertia is the last route
# branch before the ad-hoc fallback.
DOMINANT_ROUTER="none"
if   [[ $BACKEND_COUNT -gt 0 ]]; then
  DOMINANT_ROUTER="$ROUTER"
elif [[ $ASTRO_COUNT -gt 0 ]]; then
  DOMINANT_ROUTER="astro"
elif [[ $FILEROUTE_COUNT -gt 0 ]]; then
  DOMINANT_ROUTER="$ROUTER"
elif [[ $REMIX_COUNT -gt 0 ]]; then
  DOMINANT_ROUTER="remix-flat"
elif [[ $REACT_ROUTE_COUNT -gt 0 && $REACT_ROUTE_COUNT -ge $NEXT_PAGES_COUNT && $REACT_ROUTE_COUNT -ge $NEXT_APP_COUNT && $REACT_ROUTE_COUNT -ge $TANSTACK_COUNT ]]; then
  DOMINANT_ROUTER="react-router"
elif [[ $NEXT_APP_COUNT -gt 0 && $NEXT_APP_COUNT -ge $NEXT_PAGES_COUNT && $NEXT_APP_COUNT -ge $TANSTACK_COUNT ]]; then
  DOMINANT_ROUTER="nextjs-app"
elif [[ $NEXT_PAGES_COUNT -gt 0 && $NEXT_PAGES_COUNT -ge $TANSTACK_COUNT ]]; then
  DOMINANT_ROUTER="nextjs-pages"
elif [[ $TANSTACK_COUNT -gt 0 ]]; then
  DOMINANT_ROUTER="tanstack"
elif [[ $INERTIA_COUNT -gt 0 ]]; then
  DOMINANT_ROUTER="inertia"
elif [[ $NANOSTORES_COUNT -gt 0 ]]; then
  DOMINANT_ROUTER="nanostores"
elif [[ $ADHOC_COUNT -gt 0 ]]; then
  DOMINANT_ROUTER="adhoc-state"
fi

# ─── Write JSON output ───────────────────────────────────────────────────────
mkdir -p "$(dirname "$OUT_PATH")"
NOW=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

TMP_CAPTURED=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
ASTRO_FILE="$TMP_ASTRO" FILEROUTES_FILE="$TMP_FILEROUTES" REMIX_FILE="$TMP_REMIX" ENDPOINT_FILE="$TMP_ENDPOINTS" DYNHREF_FILE="$TMP_DYNHREF" SB_FLOWS_SCAN="$(printf '%s\n' "${SCAN_PATHS[@]}")" SB_FLOWS_CAPTURED="$TMP_CAPTURED" \
SB_FILE_SCOPE="$FILE_SCOPE" SB_FLOWS_SKIP="$TMP_SKIP" SB_FLOWS_PROFILE="$TMP_PROFILE" SB_FLOWS_ROUTES_MEASURED="$ROUTES_MEASURED" \
SB_FLOWS_BACKEND="$([[ $BACKEND -eq 1 ]] && echo "$TMP_BACKEND")" \
python3 -I - "$OUT_PATH" "$NOW" "$DOMINANT_ROUTER" \
  "$REACT_ROUTE_COUNT" "$NEXT_PAGES_COUNT" "$NEXT_APP_COUNT" "$TANSTACK_COUNT" "$INERTIA_COUNT" \
  "$ADHOC_COUNT" "$WIZARD_COUNT" "$OVERLAY_COUNT" "$EDGE_COUNT" "$NAV_COUNT" \
  "$TMP_REACT_ROUTES" "$TMP_NEXT_PAGES" "$TMP_NEXT_APP" "$TMP_TANSTACK" "$TMP_INERTIA" \
  "$TMP_ADHOC" "$TMP_WIZARDS" "$TMP_OVERLAYS" "$TMP_EDGES" "$TMP_NAV" \
  "$NANOSTORES_COUNT" "$TMP_NANOSTORES" "$TMP_ROLES" <<'PYEOF'
import json, re, sys, os, subprocess, tempfile
sys.path.insert(0, os.path.dirname(os.environ["SB_FILE_SCOPE"])); import file_scope
(out, now, dominant,
 rr_n, np_n, na_n, ts_n, in_n, ah_n, wz_n, ov_n, ed_n, nv_n,
 rr_f, np_f, na_f, ts_f, in_f, ah_f, wz_f, ov_f, ed_f, nv_f,
 ns_n, ns_f, rl_f) = sys.argv[1:]

def lines(p):
    try:
        with open(p) as f:
            return [ln.rstrip() for ln in f if ln.strip()]
    except FileNotFoundError:
        return []

def parse_grep(ln):
    # "file:line:content" → dict. Uses split with maxsplit=2 so paths containing
    # colons (Windows-style ./foo:bar, or git-mv'd files with colons) still parse.
    parts = ln.split(":", 2)
    if len(parts) >= 3 and parts[1].isdigit():
        return {"file": parts[0], "line": int(parts[1]), "snippet": parts[2].strip()[:160]}
    return {"raw": ln[:200]}

# React Router: a route's path is read from its whole <Route> tag in the file, not cut from the grep line. A path
# written as code is a string const of the same file, or it is left out with a counted limit (mastodon `path={path}`,
# `${path}/x`). A nested <Route> joins its parent's path; a file of routes that a `/x/*` route renders (its element,
# imported, or one lazy import() away) joins `/x` (actual /settings/advanced, /reports/net-worth).
_texts = {}
def _text(f):
    if f not in _texts:
        # a link (to /dev/zero), a device or a path out of the project is not read
        _texts[f] = file_scope.read_safe(f, root=".")
    return _texts[f]

def _close(text, i, stop):
    """Index of the first `stop` char at brace depth 0 from i, quotes and template literals skipped."""
    # limit: no JSX text or comment awareness; an apostrophe in a comment inside a tag ends the scan early
    depth, q = 0, None
    while i < len(text):
        c = text[i]
        if q:
            if c == "\\": i += 1
            elif c == q: q = None
        elif c in "\"'`": q = c
        elif c in "{(": depth += 1
        elif c in "})" and depth: depth -= 1
        elif c in stop and depth == 0: return i
        i += 1
    return len(text)

def _consts(text):
    found = re.findall(r"\bconst\s+(\w+)\s*=\s*([\"'`])([^\"'`$\n]*)\2", text)
    names = [n for n, _, _ in found]
    return {n: v for n, _, v in found if names.count(n) == 1}

def _settle(expr, consts):
    """A path expression → its strings, or None when the source text cannot settle it."""
    e = expr.strip()
    m = re.fullmatch(r"([\"'])([^\"'\\]*)\1", e)
    if m: return [m.group(2)]
    m = re.fullmatch(r"`([^`\\]*)`", e)
    if m:
        parts = re.split(r"\$\{\s*(\w+)\s*\}", m.group(1))
        if "${" in "".join(parts[::2]) or any(n not in consts for n in parts[1::2]): return None
        return ["".join(consts[p] if k % 2 else p for k, p in enumerate(parts))]
    if e.startswith("[") and e.endswith("]"):
        out = [_settle(x, consts) for x in e[1:-1].split(",") if x.strip()]
        return None if not out or None in out else [p for x in out for p in x]
    return [consts[e]] if e in consts else None

def _route_tags(f):
    """Every <Route> tag of a file: line, paths (None: written as code, []: no path attribute), parent, element name."""
    text, consts, tags, stack, i = _text(f), _consts(_text(f)), [], [], 0
    for m in re.finditer(r"<Route(?=[\s/>])|</Route\s*>", text):
        if m.start() < i: continue                      # inside the tag read last
        if m.group().startswith("</"):
            if stack: stack.pop()
            continue
        end = _close(text, m.end(), ">")
        tag, i = text[m.end():end], end + 1
        # the tag's own path= (brace depth 0), not one inside element={<X path=…>}
        at = next((a for a in re.finditer(r"(?<![\w.-])path\s*=\s*", tag) if tag[:a.start()].count("{") == tag[:a.start()].count("}")), None)
        lit = at and re.match(r"([\"'])([^\"']*)\1", tag[at.end():])
        paths = ([] if not at else [lit.group(2)] if lit else
                 _settle(tag[at.end() + 1:_close(tag, at.end() + 1, "}")], consts) if tag[at.end():at.end() + 1] == "{" else None)
        el = re.search(r"(?:element\s*=\s*\{\s*<|component\s*=\s*\{\s*)([A-Z]\w*)", tag)
        tags.append({"line": text.count("\n", 0, m.start()) + 1, "paths": paths, "parent": stack[-1] if stack else None,
                     "element": el.group(1) if el else None})
        if not tag.rstrip().endswith("/"): stack.append(len(tags) - 1)
    return tags

def _join(base, p):
    segs = [s for s in re.sub(r"/?\*$", "", base).split("/") + p.split("/") if s]
    return "/" + "/".join(segs)

_rr_files = {os.path.normpath(parse_grep(ln).get("file", "")) for ln in lines(rr_f)}
def _resolve(f, spec):
    if not spec.startswith("."): return None             # limit: tsconfig/package aliases (#x, @/x) are not followed
    base = os.path.normpath(os.path.join(os.path.dirname(f), spec))
    for ext in ("", ".tsx", ".jsx", ".ts", ".js", "/index.tsx", "/index.jsx", "/index.ts", "/index.js"):
        if os.path.isfile(base + ext): return base + ext
    return None

def _child_router(f, name):
    """The one file of routes that element `name` in file f is: its import, or one lazy import() inside that file."""
    text = _text(f)
    m = (re.search(r"import\s+(?:\w+\s*,\s*)?\{[^}]*\b%s\b[^}]*\}\s*from\s*[\"']([^\"']+)" % name, text)
         or re.search(r"import\s+%s\b[^;\n]*from\s*[\"']([^\"']+)" % name, text)
         or re.search(r"\b%s\s*=\s*(?:\w+\.)?lazy\([^;]*?import\(\s*(?:/\*.*?\*/\s*)?[\"']([^\"']+)" % name, text, re.S))
    t = _resolve(f, m.group(1)) if m else None
    if not t or t in _rr_files: return t
    lazy = {_resolve(t, s) for s in re.findall(r"import\(\s*(?:/\*.*?\*/\s*)?[\"']([^\"']+)[\"']\s*\)", _text(t))} & _rr_files
    return lazy.pop() if len(lazy) == 1 else None

_tags = {f: _route_tags(f) for f in _rr_files}
def _in_file(f, k):
    """Paths of tag k with its in-file parents joined; None when written as code; ('rel', paths) when no parent has a path."""
    t = _tags[f][k]
    if t["paths"] is None: return None
    if all(p.startswith("/") for p in t["paths"]): return t["paths"]
    up = t["parent"]
    while up is not None and _tags[f][up]["paths"] == []: up = _tags[f][up]["parent"]   # a layout route has no path
    if up is None: return ("rel", t["paths"])
    base = _in_file(f, up)
    if base is None or isinstance(base, tuple) or len(base) != 1: return None
    return [p if p.startswith("/") else _join(base[0], p) for p in t["paths"]]

# A `/x/*` route whose element is one file of routes: that file's routes are under /x (descendant <Routes>).
_prefixes, _splat_lost = {}, []
for f in sorted(_tags):
    for k, t in enumerate(_tags[f]):
        own = _in_file(f, k)
        for p in (own if isinstance(own, list) else []):
            if not p.endswith("/*") or p in ("/*",): continue
            child = _child_router(f, t["element"]) if t["element"] else None
            if child and child != f: _prefixes.setdefault(child, []).append((f, p))
            else: _splat_lost.append(f"{p} ({f}:{t['line']})")
def _prefix(f, seen=()):
    """The one parent path the routes of file f sit under, '' for none; None when two parents reach f."""
    ps = _prefixes.get(f, [])
    if len(ps) != 1 or f in seen: return "" if not ps else None
    pf, p = ps[0]
    up = _prefix(pf, seen + (f,))
    return None if up is None else _join(up, p) if up else p

react_routes, rr_why, _done = [], {"code": [], "rel": [], "many": set()}, set()
for ln in lines(rr_f):
    g = parse_grep(ln)
    f = os.path.normpath(g.get("file", ""))
    for k, t in enumerate(_tags.get(f, [])):
        if t["line"] != g.get("line") or t["paths"] == [] or (f, k) in _done: continue     # []: no path attribute
        _done.add((f, k))
        own, pre = _in_file(f, k), _prefix(f)
        if own is None:
            rr_why["code"].append(f"{g['file']}:{t['line']}"); continue
        if pre is None: rr_why["many"].add(g["file"])
        rel = isinstance(own, tuple)
        if rel and not pre and own[1] != ["*"]:                  # a top-level "*" is the catch-all, not a lost child
            rr_why["rel"].append(f"{g['file']}:{t['line']}")
        for p in own[1] if rel else own:
            react_routes.append({**g, "path": _join(pre, p) if pre else p})

def _first(xs, n=5): return ", ".join(xs[:n]) + (f", … ({len(xs) - n} more)" if len(xs) > n else "")
rr_limits = []
if rr_why["code"]:
    n = len(rr_why["code"])
    rr_limits.append(f"{n} route{'s have' if n > 1 else ' has'} a path written as code (a prop, a hook value, a call, or a "
                     f"name that is no string const of its file): left out of routes. {_first(rr_why['code'])}")
if rr_why["rel"]:
    n = len(rr_why["rel"])
    rr_limits.append(f"{n} route{'s have' if n > 1 else ' has'} a relative path and no parent route this script found: "
                     f"kept as written. {_first(rr_why['rel'])}")
if _splat_lost:
    n = len(_splat_lost)
    rr_limits.append(f"{n} route{'s end' if n > 1 else ' ends'} in /* with an element this script did not follow to a file of "
                     f"routes: a child router it renders, if any, keeps its paths without the prefix. {_first(_splat_lost)}")
for f in sorted(rr_why["many"]):
    rr_limits.append(f"{f}: two or more /* routes render this file's routes ({', '.join(p for _, p in _prefixes[f])}), so no prefix is joined")

def parse_inertia_path(snippet):
    m = re.search(r"[Rr]outer\.(?:get|post|put|patch|delete)\s*\(\s*[\"'`]([^\"'`]+)", snippet)
    return m.group(1) if m else None

inertia_routes = []
for ln in lines(in_f):
    g = parse_grep(ln)
    g["path"] = parse_inertia_path(g.get("snippet", ""))
    inertia_routes.append(g)

def parse_nano_path(snippet):
    # `name: "/path/:id"` (bare or quoted key) → "/path/:id"
    m = re.search(r":\s*[\"'`](/[^\"'`]*)", snippet)
    return m.group(1) if m else None

def parse_nano_name(snippet):
    # leading `name:` (bare or quoted key) → "name" — needed to resolve imperative
    # openPage($router, "name") edges back to their path.
    m = re.match(r"\s*[\"'`]?([A-Za-z0-9_-]+)[\"'`]?\s*:", snippet)
    return m.group(1) if m else None

nanostores_routes = []
nano_name_to_path = {}                      # route NAME → path, for edge resolution
for ln in lines(ns_f):
    g = parse_grep(ln)
    g["path"] = parse_nano_path(g.get("snippet", ""))
    g["name"] = parse_nano_name(g.get("snippet", ""))
    if g.get("path"):                      # keep only real route-map entries
        nanostores_routes.append(g)
        if g.get("name"):
            nano_name_to_path.setdefault(g["name"], g["path"])

def file_to_route(p, kind):
    # pages/foo/bar.tsx → /foo/bar; app/foo/page.tsx → /foo
    rel = p
    rel = re.sub(r'^(\./)?(src/)?', '', rel)
    rel = re.sub(r'^pages/', '/', rel)
    rel = re.sub(r'^app/', '/', rel)
    rel = re.sub(r'/page\.tsx$', '', rel)
    if kind == "nextjs-app":                # a route group (marketing) and a parallel slot @modal are not in the URL
        rel = re.sub(r'/(\([^)/]*\)|@[^/]+)(?=/|$)', '', rel) or '/'
        rel = re.sub(r'/(\(\.{1,3}\))+', '/', rel)   # an intercepting route (.)photo shows /photo
    rel = re.sub(r'\.(tsx|jsx|astro|mdx?)$', '', rel)
    if kind == "astro":
        rel = re.sub(r'\.(ts|js)$', '', rel)   # endpoint: rss.xml.ts → /rss.xml
    if kind == "tanstack":                  # routes/favicon[.]ico → /favicon.ico; posts/$id → /posts/:id
        rel = re.sub(r'^/?routes/', '/', rel)
        rel = re.sub(r'\[([^\]]+)\]', r'\1', rel)
        rel = re.sub(r'\$(\w+)', r':\1', rel)
    rel = re.sub(r'/index$', '/', rel)
    rel = re.sub(r'\[\[([^\]]+)\]\]', r':\1?', rel)  # an optional catch-all [[...slug]] → :...slug? (also serves /docs)
    rel = re.sub(r'\[([^\]]+)\]', r':\1', rel)  # [id] → :id
    return rel or "/"

next_pages = [{"file": f, "path": file_to_route(f, "nextjs-pages")} for f in lines(np_f)]
next_app   = [{"file": f, "path": file_to_route(f, "nextjs-app")} for f in lines(na_f)]
tanstack   = [{"file": f, "path": file_to_route(f, "tanstack")} for f in lines(ts_f)]
astro_pages = [{"file": f, "path": file_to_route(f, "astro")} for f in lines(os.environ.get("ASTRO_FILE", ""))]

def kit_route(f):
    """(O1936) SvelteKit: the folders under src/routes, a (group) folder left out; [x] is :x, [[x]] is :x?, and a
    matcher ([id=int]) is dropped from the name."""
    segs = [d for d in re.split(r"(?:^|/)src/routes/", os.path.normpath(f), 1)[-1].split("/")[:-1] if not re.fullmatch(r"\([^)]*\)", d)]
    url = re.sub(r"\[\[([^\]=]+)(=[^\]]*)?\]\]", r":\1?", "/" + "/".join(segs))
    return re.sub(r"\[([^\]=]+)(=[^\]]*)?\]", r":\1", url)

def nuxt_route(f):
    """(O1936) Nuxt: the path under pages/, an index segment and a (group) folder left out; [x] is :x, [[x]] is :x?."""
    rel = re.split(r"(?:^|/)pages/", os.path.normpath(f), 1)[-1]
    segs = [d for d in re.sub(r"\.(vue|tsx|jsx|ts|js|mjs)$", "", rel).split("/") if not re.fullmatch(r"\([^)]*\)", d)]
    segs = [d for d in segs if d != "index"]   # an index file or folder is its parent's path
    url = re.sub(r"\[\[([^\]]+)\]\]", r":\1?", "/" + "/".join(segs))
    return re.sub(r"\[([^\]]+)\]", r":\1", url)

_fr = [ln.split("\t", 1) for ln in lines(os.environ.get("FILEROUTES_FILE", "")) if "\t" in ln]
kit_pages = [{"file": f, "path": kit_route(f)} for r, f in _fr if r == "sveltekit"]
nuxt_pages = [{"file": f, "path": nuxt_route(f)} for r, f in _fr if r == "nuxt"]

def flat_route(f):
    """remix-flat-routes / React Router fs-routes: the URL of a file under app/routes/, or None for a file with no URL of its
    own (a layout) or no route at all (a colocated file in a folder with no `+`).
    `.` and a `+` folder are `/`; `$x` is `:x` and a bare `$` is `*`; a `_x` segment is pathless; `_index` is the index;
    `_layout` and `route` add nothing; a trailing `_` is dropped; `[...]` escapes."""
    parts = re.split(r"(?:^|/)app/routes/", f, 1)[-1].split("/")
    name = re.sub(r"\.(tsx|jsx|ts|js)$", "", parts[-1])
    if len(parts) > 1 and not parts[-2].endswith("+") and name not in ("route", "index", "_index", "_layout", "layout"):
        return None
    segs = re.findall(r"(?:\[[^\]]*\]|[^.])+", ".".join([d[:-1] if d.endswith("+") else d for d in parts[:-1]] + [name]))
    if segs[-1] == "_layout" or (segs[-1].startswith("_") and segs[-1] != "_index"):
        return None
    url = []
    for s in segs:
        if s in ("route", "index") or s.startswith("_"):
            continue
        s = re.sub(r"_$", "", s)
        s = "*" if s == "$" else re.sub(r"^\$", ":", s)
        url.append(re.sub(r"\[([^\]]*)\]", r"\1", s))
    return "/" + "/".join(url)

# a route file with no default export answers a request (api+/health.ts): an endpoint, not a page
remix_pages, remix_endpoints = [], []
for f in lines(os.environ.get("REMIX_FILE", "")):
    path = flat_route(f)
    if path is None:
        continue
    has_ui = re.search(r"^export\s+default\b", file_scope.read_safe(f, root="."), re.M) if file_scope.readable(f, ".") else True
    (remix_pages.append if has_ui else remix_endpoints.append)({"file": f, "path": path, **({} if has_ui else {"router": "remix"})})
def endpoint_path(f, router):
    """rss.xml.ts → /rss.xml (Astro keeps the inner extension); app/api/x/route.ts and pages/api/x.ts → /api/x."""
    if router != "astro":
        f = re.sub(r"\.(tsx?|jsx?)$", "", re.sub(r"(^|/)route\.(ts|js)$", r"\1", f))
    return file_to_route(f, router).rstrip("/") or "/"
endpoints = [{"file": f, "path": kit_route(f) if r == "sveltekit" else endpoint_path(f, r), "router": r}
             for r, _, f in (ln.partition("\t") for ln in lines(os.environ.get("ENDPOINT_FILE", "")))] + remix_endpoints
dynamic_hrefs = [parse_grep(ln) for ln in lines(os.environ.get("DYNHREF_FILE", ""))]
# The backend lister's routes (pass 0): page routes are routes; other routes are endpoints; a GET route whose page
# could not be read is in unresolvedRoutes with the reason, never a page and never an endpoint.
backend = json.load(open(os.environ["SB_FLOWS_BACKEND"])) if os.environ.get("SB_FLOWS_BACKEND") else None
BE_KEY = "rails" if (backend or {}).get("tool", "").startswith("bin/rails") else "adonis"
be_routes = backend["routes"] if backend and backend.get("measured") else []
if backend and backend.get("measured"):
    endpoints += backend["endpoints"]

# ad-hoc + wizards: file list (deduped)
adhoc_files = sorted(set(lines(ah_f)))
wizard_files = sorted(set(lines(wz_f)))

def parse_overlay(ln):
    g = parse_grep(ln)
    m = re.search(r'<(\w+)', g.get("snippet", ""))
    if m: g["component"] = m.group(1)
    return g

overlays = [parse_overlay(ln) for ln in lines(ov_f)]

# ── Edges: how you navigate between surfaces (link / visit / anchor) ──

# What a PERSON does to take an edge, so a flow can become a play step.
#
# An edge used to say only WHERE a link is written. A `play` needs the other half: an element and a
# gesture. Both are read from the one line grep captured, and the rule is the usual one — report, do
# not guess. A declarative link carries its own trigger (click it); an imperative call does not, since
# the gesture lives in whatever handler calls it, on a line this edge never saw. Those say what they
# need instead, and a generator skips them rather than inventing a click.
NAME_RE = re.compile(r'>\s*([^<>{}\n]{1,60}?)\s*<')          # <Link …>Schedule</Link>
ARIA_RE = re.compile(r'aria-label\s*=\s*["\'`]([^"\'`]{1,60})')
TITLE_RE = re.compile(r'title\s*=\s*["\'`]([^"\'`]{1,60})')

def edge_action(kind, snip):
    """Returns (action, needs). Exactly one of them is None."""
    if kind in ("visit", "openPage", "routerOpen", "navigate"):
        return None, f"{kind} is imperative: the gesture is in the handler that calls it, not on this line"
    role = "link" if kind in ("link", "anchor") else None
    if not role:
        return None, f"no gesture is known for a {kind} edge"
    for rx, how in ((NAME_RE, "text"), (ARIA_RE, "aria-label"), (TITLE_RE, "title")):
        m = rx.search(snip)
        if m and m.group(1).strip() and "=" not in m.group(1):
            return {"do": "click", "role": role, "name": m.group(1).strip(), "nameFrom": how}, None
    return None, "the link has no accessible name on this line — open the file to name it"

def parse_edge(ln):
    # lines are "<kind>:<file>:<line>:<content>" (kind prefixed by sed)
    kind, _, rest = ln.partition(":")
    g = parse_grep(rest)
    g["kind"] = kind  # link | visit | anchor | openpage | routeropen
    # Match the target on the FULL line: the stored snippet is cut at 160 chars, and an inline
    # `<a href>` in a long prose line (FAQ answers, copy) sits past the cut.
    _parts = rest.split(":", 2)
    snip = _parts[2] if len(_parts) == 3 else g.get("snippet", "")
    # nanostores imperative edges navigate by route NAME, not path — resolve via the map.
    if kind in ("openpage", "routeropen"):
        m = (re.search(r'(?:openPage|redirectPage|replacePage)\s*\(\s*\$?router\s*,\s*[\"\'`]([A-Za-z0-9_-]+)', snip)
             or re.search(r'\$?router\.(?:open|replace)\s*\(\s*[\"\'`]([A-Za-z0-9_-]+)', snip))
        if m:
            name = m.group(1)
            g["toName"] = name
            g["to"] = nano_name_to_path.get(name, name)  # path if known, else the name
        g["kind"] = "openPage" if kind == "openpage" else "routerOpen"
        _, g["actionNeeds"] = edge_action(g["kind"], snip)
        return [g]
    if kind == "visit":
        m = re.search(r'[Rr]outer\.\w+\s*\(\s*[\"\'`]([^\"\'`]+)', snip)
        if m: g["to"] = m.group(1)
        _, g["actionNeeds"] = edge_action(kind, snip)
        return [g]
    # link/anchor: every href on the line, so a mailto: before a real link does not hide it. Only an
    # in-app path ("/x", not "//host", mailto:, tel: or https:) is a nav edge.
    out = []
    for m in re.finditer(r'(?:href|to)\s*=\s*[\"\'`]([^\"\'`]+)', snip):
        to = m.group(1)
        if not to.startswith("/") or to.startswith("//"):
            continue
        at = snip.rfind("<", 0, m.start())
        e = {**g, "to": to}
        act, needs = edge_action(kind, snip[at:] if at >= 0 else snip)
        if act: e["action"] = act
        else: e["actionNeeds"] = needs
        out.append(e)
    return out

edges = [e for ln in lines(ed_f) for e in parse_edge(ln)]

# `router.get("/x", (ctx) => …)` DEFINES a route. It is not a way to reach one.
ROUTE_DEF_RE = re.compile(r'''[Rr]outer\.(?:get|post|put|patch|delete)\s*\(\s*["'`][^"'`]+["'`]\s*,\s*(?:async\s+)?(?:\(|function\b|\w+\s*=>)''')
captured = {f"{e.get('file')}:{e.get('line')}" for e in edges}
edges = [e for e in edges if not ROUTE_DEF_RE.search(e.get("snippet", ""))]

# Route helpers and multi-line JSX. grep sees one line, so it misses `href={root_path()}` and
# `<Link⏎ href="/x">`. This pass reads whole files. A helper resolves through its own definition:
# `export const skillset_path = (id) => \`/skillsets/${id}\`` → /skillsets/${id}.
SKIP_DIRS = {"node_modules", "dist", "build", "storybook-static", "_archive"}
OUT_OF_SCOPE = set(lines(os.environ["SB_FLOWS_SKIP"]))      # story, test, workbench, scaffold (file_scope.py)
def code_files():
    for root in os.environ.get("SB_FLOWS_SCAN", "").split("\n"):
        for d, dirs, names in os.walk(root):
            dirs[:] = [x for x in dirs if x not in SKIP_DIRS and not x.startswith(".")]
            for n in names:
                f = os.path.join(d, n)
                # a linked file (src/a.ts -> /dev/zero) or one over 4 MB is not read
                if (n.endswith((".ts", ".tsx", ".js", ".jsx")) and not n.endswith(".d.ts") and f not in OUT_OF_SCOPE
                        and not os.path.islink(f) and os.path.isfile(f) and os.path.getsize(f) <= 4 << 20):
                    yield f

sources = {}
for path in code_files():
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            sources[path] = fh.read()
    except OSError:
        pass

HELPER_RE = re.compile(r"^(?:const|function)\s+(\w*(?:_path|_url|Path|Url))\b")
JSR_RE = re.compile(r"__jsr\.r\((.*)\)\s*;?\s*$", re.M)

def jsr_path(node):
    """A js-routes spec tree → its path. GROUP is an optional part (`(.:format)`) and is left out.
    OR, or any node this does not know, → None: the path is not resolved, so it is not guessed."""
    t = node[0]
    if t == 1: return ""
    if t == 2:
        a, b = jsr_path(node[1]), jsr_path(node[2])
        return None if a is None or b is None else a + b
    if t == 3: return ":" + node[1]
    if t == 5: return jsr_path(node[1])
    if t in (6, 7, 8): return node[1]
    return None

helpers, helper_files = {}, set()
for path, text in sources.items():
    for chunk in re.split(r"^export\s+", text, flags=re.M)[1:]:
        m = HELPER_RE.match(chunk)
        jsr = JSR_RE.search(chunk) if m else None
        if jsr:
            # js-routes: `__jsr.r({...}, [2,[7,"/"],[2,[6,"dashboard"],…]])`. The first "/" literal is the
            # separator node, not the path, so the tree is read instead.
            try: helpers[m.group(1)] = jsr_path(json.loads(f"[{jsr.group(1)}]")[1]) or None
            except (ValueError, IndexError, TypeError): helpers[m.group(1)] = None
            helper_files.add(path)
            continue
        literals = re.findall(r"""["'`](/[^"'`]*)""", chunk) if m else []
        plain = [x for x in literals if "#" not in x]
        if plain:
            helpers[m.group(1)] = plain[0]
            helper_files.add(path)
unresolved_edges = []

def element_around(text, start):
    """The JSX element that holds this attribute, on one line, so edge_action can read its name."""
    open_at = text.rfind("<", 0, start)
    close = re.compile(r"</\w+\s*>|/>").search(text, start, start + 400)
    if open_at < 0 or start - open_at > 300 or not close:
        return None
    return re.sub(r"\s+", " ", text[open_at:close.end()]).strip()

targets_at = {(e.get("file"), str(e.get("line")), e.get("to")) for e in edges}
# The whole-file pass caps what it keeps, as the grep passes do (cut at 160 characters, head -300/-2000): one long line
# with thousands of calls gave thousands of edges, each holding the whole line.
SNIP, EDGES_PER_FILE, EDGES_WHOLE_FILE = 160, 300, 5000
added_per_file, capped_files = {}, set()

def add_edge(path, text, at, kind, to, jsx, literal=False):
    if added_per_file.get(path, 0) >= EDGES_PER_FILE or sum(added_per_file.values()) >= EDGES_WHOLE_FILE:
        capped_files.add(path)
        return
    line = text.count("\n", 0, at) + 1
    key = f"{path}:{line}"
    # the grep pass keeps one edge per line, so a second literal link on a line is a new edge, not a repeat
    seen = (path, str(line), to) in targets_at if literal else key in captured
    if seen:
        return
    targets_at.add((path, str(line), to))
    captured.add(key)
    line_text = text.split("\n")[line - 1].strip()[:SNIP]
    e = {"file": path, "line": line, "snippet": ((element_around(text, at) if jsx else None) or line_text)[:SNIP],
         "kind": kind, "to": to}
    nearby = "\n".join(text.split("\n")[max(0, line - 3):line + 2])
    label = None if jsx else re.search(r"""label:\s*["'`]([^"'`]{1,60})""", nearby)
    if label: e["label"] = label.group(1)
    act, needs = edge_action(kind, e["snippet"])
    if act: e["action"] = act
    else: e["actionNeeds"] = needs
    edges.append(e)
    added_per_file[path] = added_per_file.get(path, 0) + 1

names = "|".join(sorted(map(re.escape, helpers), key=len, reverse=True))
NAV_POSITION = r"""(?:\b(href|to|action|path)\s*[=:]\s*\{?\s*`?\$?\{?\s*|\b([Rr]outer)\.(?:visit|get|post|replace)\s*\(\s*`?\$?\{?\s*)"""
HELPER_CALL_RE = re.compile(NAV_POSITION + rf"\b({names})\s*\(") if names else None
ANY_HELPER_RE = re.compile(rf"\b({names})\s*\(") if names else None
MULTILINE_LINK_RE = re.compile(r"""<(?:Link|a)\b[^>]*?\b(href|to)\s*=\s*\{?\s*["'`](/[^/"'`][^"'`]*|/)["'`]""", re.S)
# TanStack Router: `navigate({ to: "/x" })` (from useNavigate), `router.navigate({ to })`, `throw redirect({ to })`.
# The object often spans lines, so this reads whole files. The edge's line is the call's line, which is
# the line the under-extraction sweep finds. A `to` with no leading slash (".", "..") is relative: no edge.
# limit: `to` must come before any nested call in the object ([^()]); a `to` after `params: f(x)` is missed.
NAVIGATE_TO_RE = re.compile(r"""\b(?:navigate|redirect)\s*\(\s*\{[^()]{0,400}?\bto\s*:\s*["'`](/[^"'`]*)["'`]""", re.S)
helper_calls_elsewhere = []
for path, text in sources.items():
    for m in MULTILINE_LINK_RE.finditer(text):
        add_edge(path, text, m.start(1), "link", m.group(2), True, literal=True)
    for m in NAVIGATE_TO_RE.finditer(text):
        add_edge(path, text, m.start(), "navigate", m.group(1), False, literal=True)
    if not HELPER_CALL_RE or path in helper_files:
        continue
    nav_at = set()
    for m in HELPER_CALL_RE.finditer(text):
        nav_at.add(m.start(3))
        kind = "visit" if m.group(2) else ("form" if m.group(1) == "action" else "link")
        if helpers[m.group(3)] is None:
            unresolved_edges.append({"file": path, "line": text.count("\n", 0, m.start(3)) + 1, "to": None,
                                     "helper": m.group(3), "reason": "the route helper's path could not be read"})
            continue
        add_edge(path, text, m.start(3), kind, helpers[m.group(3)], bool(m.group(1)) and "=" in m.group(0))
    for m in ANY_HELPER_RE.finditer(text):
        if m.start(1) not in nav_at and not re.match(r"\s*(import|\})", text[text.rfind("\n", 0, m.start()) + 1:m.start()]):
            helper_calls_elsewhere.append(f"{path}:{text.count(chr(10), 0, m.start()) + 1}")

# A computed href on a link (`/showcase?${q}`, `/items/${id}`) is a pattern, not a path. It stays a link only when
# the route table has a route that fits it; then `to` is that route and `computed` keeps the expression. Else it is
# an unresolved edge with the reason. A visit keeps its target as read (it is no href).
_route_paths = [r["path"] for r in astro_pages + kit_pages + nuxt_pages + remix_pages + react_routes + next_pages + next_app + tanstack + inertia_routes + nanostores_routes + be_routes if r.get("path")]
_bare = lambda p: re.sub(r"\$\{[^}]*\}", ":param", p).split("?")[0].split("#")[0].rstrip("/") or "/"
_param = lambda s: s.startswith(":") or ":param" in s
def route_for(target):
    segs = _bare(target).split("/")
    fits = [r for r in _route_paths if len(_bare(r).split("/")) == len(segs)
            and all(a == b or _param(a) or _param(b) for a, b in zip(_bare(r).split("/"), segs))]
    return max(fits, key=lambda r: sum(not _param(s) for s in _bare(r).split("/")), default=None)
_links = []
for e in edges:
    # TanStack writes a path param as `$id` (`to="/users/$id"`); its file routes read as `/users/:id`.
    if int(ts_n) and re.search(r"\$\w", e.get("to") or ""):
        e = {**e, "to": re.sub(r"\$(\w+)", r":\1", e["to"])}
    if e.get("kind") not in ("link", "anchor", "navigate") or "${" not in (e.get("to") or ""):
        _links.append(e); continue
    hit = route_for(e["to"]) if os.environ["SB_FLOWS_ROUTES_MEASURED"] == "1" else None
    if hit:
        _links.append({**e, "to": hit, "computed": e["to"]})
    else:
        unresolved_edges.append({"file": e["file"], "line": e["line"], "to": None, "computed": e["to"],
                                 "reason": "a computed href that no route fits" if os.environ["SB_FLOWS_ROUTES_MEASURED"] == "1"
                                           else "a computed href, and routes are not measured, so no route can be matched"})
edges = _links

with open(os.environ["SB_FLOWS_CAPTURED"], "w") as fh:
    fh.write("\n".join(sorted(captured)) + "\n")

# ── Nav sources: persistent chrome that links from every screen ──
def parse_nav(ln):
    signal, _, path = ln.partition(":")  # signal = file | landmark
    low = path.lower()
    if "sidebar" in low or "drawer" in low:        kind = "sidebar"
    elif "footer" in low:                          kind = "footer"
    elif "header" in low or "topbar" in low:       kind = "header"
    elif "layout" in low or "shell" in low:        kind = "layout"
    else:                                          kind = "nav"
    return {"file": path, "signal": signal, "kind": kind}

_seen_nav = set(); nav_sources = []
for ln in lines(nv_f):
    n = parse_nav(ln)
    if n["file"] in _seen_nav:
        continue
    _seen_nav.add(n["file"]); nav_sources.append(n)

# Flow-detection: a "flow" is a route surface OR an ad-hoc switcher OR a wizard
flow_count = (
    len(react_routes) + int(np_n) + int(na_n) + int(ts_n) + int(in_n) + len(nanostores_routes)
    + len(be_routes) + len(adhoc_files) + len(wizard_files)
)

# Per-screen story recommendations: a route should typically have ≥3 stories
# (default, loading, error) and forms/lists need empty + filled
def recommend_states(path):
    p = (path or "").lower()
    if any(k in p for k in ["login", "signin", "signup", "register", "auth"]):
        return ["empty", "filled", "submitting", "validation-error", "server-error", "success"]
    if any(k in p for k in ["list", "feed", "table", "index", "browse"]) or p in ("/",):
        return ["default", "loading", "empty", "error", "filtered", "many-items"]
    if any(k in p for k in ["detail", "show", "view", "[id]", ":id", "single"]):
        return ["default", "loading", "not-found", "error"]
    if any(k in p for k in ["settings", "profile", "edit", "form"]):
        return ["empty", "prefilled", "dirty", "submitting", "validation-error", "success"]
    if any(k in p for k in ["dashboard", "home", "overview"]):
        return ["first-visit", "returning", "empty", "loading", "partial"]
    return ["default", "loading", "error"]

# ── Roles / access: WHO can reach each screen (public / user / admin / …) ──
# Path heuristic for the lane; the role SIGNALS below carry provenance so the agent
# can verify and correct the mapping (the central router usually declares routes AND
# guards in one file, which a path heuristic alone can't resolve).
def parse_role_signal(ln):
    kind, _, rest = ln.partition(":")     # guard | decl | check
    g = parse_grep(rest)
    g["signal"] = kind
    return g
role_signals = [parse_role_signal(ln) for ln in lines(rl_f)]

PUBLIC_KW = ("login", "signin", "sign-in", "signup", "sign-up", "register", "forgot",
             "reset-password", "about", "pricing", "contact", "terms", "privacy",
             "landing", "marketing", "welcome", "faq")
def classify_access(path):
    p = (path or "").lower().strip()
    if re.match(r'^/?admin([/-]|$)', p) or "/admin" in p:
        return "admin"
    # Astro sites are static or SSR marketing/content sites: a page is public unless middleware
    # guards it (those guards land in roleSignals — check src/middleware.*).
    if dominant == "astro":
        return "public"
    if p in ("/", "") or any(k in p for k in PUBLIC_KW):
        return "public"
    return "user"

routes_with_recs = []
for r in astro_pages + kit_pages + nuxt_pages + remix_pages + react_routes + next_pages + next_app + tanstack + inertia_routes + nanostores_routes + be_routes:
    routes_with_recs.append({
        **r,
        "access": classify_access(r.get("path")),     # public | user | admin → AppFlowGraph role lane
        "recommendedStates": recommend_states(r.get("path"))
    })

access_summary = {}
for r in routes_with_recs:
    access_summary[r["access"]] = access_summary.get(r["access"], 0) + 1

# Router-ties signal: surface migration-in-progress when 2+ flavors have
# significant counts (>=2 each). Empty list = unambiguous dominantRouter.
router_counts = {
    "astro":        len(astro_pages),
    **({"sveltekit": len(kit_pages)} if kit_pages else {}),
    **({"nuxt": len(nuxt_pages)} if nuxt_pages else {}),
    "remix-flat":   len(remix_pages),
    "react-router": len(react_routes),
    "nextjs-pages": int(np_n),
    "nextjs-app":   int(na_n),
    "tanstack":     int(ts_n),
    "inertia":      int(in_n),
    "nanostores":   len(nanostores_routes),
    **({BE_KEY: len(be_routes)} if backend else {}),
}
# Report any non-dominant flavor with >=2 routes. The old absolute `dominant - v
# <= 2` gate silently dropped real migrations as the codebase grew (5-vs-2 went
# unreported while 3-vs-2 did) — a router tie is a migration signal at any scale.
router_ties = sorted(
    [k for k, v in router_counts.items() if v >= 2 and k != dominant],
    key=lambda k: -router_counts[k]
)

# Normalized flat envelope. Each category: list under `<name>`, count under
# `<name>Count`. Matches component-states.json + prop-shapes.json shape.
flows = {
    "generatedAt": now,
    "dominantRouter": dominant,
    "routerTies": router_ties,
    "routerCounts": router_counts,
    "routes": {                                # nested by flavor — utility for filtering
        "astro":        astro_pages,
        **({"sveltekit": kit_pages} if kit_pages else {}),
        **({"nuxt": nuxt_pages} if nuxt_pages else {}),
        "remix":        remix_pages,
        "reactRouter":  react_routes,
        "nextjsPages":  next_pages,
        "nextjsApp":    next_app,
        "tanstack":     tanstack,
        "inertia":      inertia_routes,
        "nanostores":   nanostores_routes,
        **({BE_KEY: be_routes} if backend else {}),
    },
    "routeCount": len(astro_pages) + len(kit_pages) + len(nuxt_pages) + len(remix_pages) + len(react_routes) + int(np_n) + int(na_n) + int(ts_n) + int(in_n) + len(nanostores_routes) + len(be_routes),
    "endpoints": endpoints,                    # request handlers (Astro .ts/.js under src/pages, Next route.ts, pages/api): not screens
    "endpointCount": len(endpoints),
    **({"unresolvedRoutes": backend.get("unresolved") if backend.get("measured") else None} if backend else {}),
    "edges": edges,
    "edgeCount": len(edges),
    "unresolvedEdges": unresolved_edges,
    "routeHelperCount": len(helpers),
    "helperCallsNotOnANavPosition": helper_calls_elsewhere,
    "helperCallsNote": "a route helper called where this script cannot tell it navigates (a comparison, a variable). Read them: some may be real edges",
    "edgeNote": "navigation connections — the EDGES between route nodes. kinds: link/visit/anchor (href-based) plus navigate (TanStack navigate/redirect({ to })) and openPage/routerOpen (nanostores imperative, navigate by route NAME → resolved to a path via `toName`). Build flow stories from these, not just the route list. Group by `kind`.",
    "dynamicHrefs": dynamic_hrefs,
    "dynamicHrefCount": len(dynamic_hrefs),
    "dynamicHrefNote": "Astro `href={expr}` call sites — the target is computed (locale helpers, data). Not edges until a repo-local resolver (extract-app-graph.mjs ADAPT-2) maps each helper to its route.",
    "navSources": nav_sources,
    "navSourceCount": len(nav_sources),
    "navSourceNote": "persistent nav chrome (sidebar/header/footer/layout). Links from EVERY screen, lives outside any page body — a page-body sweep misses it. Author one story per nav source AND fold its links into the flow graph. This is the #1 audit miss.",
    "adhocSwitchers": adhoc_files,
    "adhocSwitcherCount": len(adhoc_files),
    "adhocSwitcherNote": "useState page/view/tab switcher — treat each value as a page story (Pages/<value>)",
    "wizards": wizard_files,
    "wizardCount": len(wizard_files),
    "wizardNote": "step machine — one story per step (Pages/<flow>/NN-<step>) or one flow story with play() advancing state",
    "overlays": overlays,
    "overlayCount": len(overlays),
    "overlayNote": "Modal/Dialog/Sheet — story per open-state (closed/open/loading-inside/error-inside). `open` is an arg, NOT parameters.pseudo.",
    "flowCount": flow_count,
    "perScreenRecommendations": routes_with_recs,
    "accessSummary": access_summary,
    "roleSignals": role_signals,
    "roleNote": "WHO can reach each screen. Each route in perScreenRecommendations carries `access` (public|user|admin) — a PATH heuristic for the AppFlowGraph role lane. `roleSignals[]` are the real access guards found (signal: guard|decl|check, with file:line) — read them to VERIFY and correct the lane mapping, then audit per persona: can an anon reach a `user` route? can a plain `user` reach an `admin` route? The central router often declares routes AND guards together, so the heuristic is a draft — the signals are ground truth.",
}

# Fact contract: which code this measured, and what it did not.
# Same form as project-inventory.json: no git, or no commit yet → None; `dirty` leaves .storybook/ out.
commit, dirty, git_limits = file_scope.git_state(".")

def write_json(path, data):
    """Atomic write (temp → os.replace): an interrupted run never leaves half-written JSON, and a failed one no temp file."""
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(data, f, indent=2)
        os.replace(tmp, path)
    except BaseException:
        try: os.unlink(tmp)
        except OSError: pass
        raise
prof = json.load(open(os.environ["SB_FLOWS_PROFILE"]))
limits = list(prof["limits"]) + git_limits + rr_limits
if capped_files:
    limits.append(f"edges: the whole-file pass kept at most {EDGES_PER_FILE} per file and {EDGES_WHOLE_FILE} in all; "
                  f"{len(capped_files)} file(s) had more")
if backend and backend.get("measured"):
    limits[:0] = [f"routes: from `{backend['tool']}`, the project's own lister. A GET route is a page when its handler "
                  "names an Inertia page; any other route is an endpoint; a GET route whose page could not be read is in "
                  f"unresolvedRoutes ({len(backend['unresolved'])})."] + backend["limits"]
    # build-component-pages.py reads each page's route from rails-routes.json, rows {path, page, lane}. A file this
    # script did not write (a row with no `source` naming the lister) is kept, and the limits say so.
    rr_path = os.path.join(os.path.dirname(out) or ".", "rails-routes.json")
    try: old_rows = json.loads(file_scope.read_safe(rr_path) or "null")
    except ValueError: old_rows = None
    if old_rows is None or (isinstance(old_rows, list) and all(isinstance(x, dict) and x.get("source") == backend["tool"] for x in old_rows)):
        rows = [{"path": r["path"], "page": r["page"], "lane": classify_access(r["path"]), "verb": r["verb"], "source": backend["tool"]}
                for r in be_routes]
        write_json(rr_path, rows)
    else:
        limits.append(f"{rr_path} is kept as it is: it has a row this script did not write, so build-component-pages.py "
                      "reads its pages, not these routes")
elif backend:
    # routes not measured this time: a rails-routes.json this script wrote before is stale, so it goes
    rr_path = os.path.join(os.path.dirname(out) or ".", "rails-routes.json")
    try: old_rows = json.loads(file_scope.read_safe(rr_path) or "null")
    except ValueError: old_rows = None
    if isinstance(old_rows, list) and old_rows and all(isinstance(x, dict) and x.get("source") == backend["tool"] for x in old_rows):
        os.remove(rr_path)
if os.environ["SB_FLOWS_ROUTES_MEASURED"] != "1":
    router = prof["profile"].get("router")
    where = {"inertia-rails": "the routes live in config/routes.rb", "inertia-adonis": "the routes live in start/routes.ts"}
    cause = (f"profile.router is {router}: {where[router]}, and {backend['cause']}" if router in where and backend else
             f"profile.router is {router}: {where[router]}, which this layer does not read" if router in where else
             f"profile.router is {router!r}, which has no route rule here" if router else "profile.router is not measured")
    limits.insert(0, f"routes not measured: {cause}. dominantRouter, routerCounts, routes, routeCount, endpoints, "
                     "endpointCount, flowCount, perScreenRecommendations and accessSummary are null. Edges, nav sources, "
                     "overlays, wizards, page switchers and role signals are read from the code as usual.")
    for k in ("dominantRouter", "routerCounts", "routes", "routeCount", "endpoints", "endpointCount", "flowCount", "perScreenRecommendations", "accessSummary"):
        flows[k] = None
    flows["routerTies"] = []
flows = {"generatedAt": now, "commit": commit, "dirty": dirty, "limits": limits,
         **{k: v for k, v in flows.items() if k != "generatedAt"}}

write_json(out, flows)

print(f"✓ Wrote {out}")
if router_ties:
    print(f"  ⚠  Router tie detected: dominantRouter={dominant} but {','.join(router_ties)} also significant — migration in progress?")
PYEOF

# The JSON step dropped route definitions and added helper and multi-line edges, so count from it.
EDGE_COUNT=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["edgeCount"])' "$OUT_PATH")
UNMATCHED=$(comm -23 \
  <(cut -d: -f1,2 "$TMP_NAVCAND" 2>/dev/null | sed '/^$/d' | sort -u) \
  <(sed '/^$/d' "$TMP_CAPTURED" | sort -u))
UNMATCHED_COUNT=$(printf '%s\n' "$UNMATCHED" | sed '/^$/d' | awk 'NF{n++} END{print n+0}')
rm -f "$TMP_CAPTURED"
# The alarm below, in flows.json too: the edge count is then a lower bound, not a measurement, and the audit
# (export-run.mjs) must not show it as one. Same condition as the loud warning.
UNDER=0
[[ $UNMATCHED_COUNT -gt 0 && $TOTAL_ROUTES -gt 0 && ( $((EDGE_COUNT * 4)) -lt $TOTAL_ROUTES || $UNMATCHED_COUNT -gt $EDGE_COUNT ) ]] && UNDER=1
printf '%s\n' "$UNMATCHED" | python3 -I -c '
import json, os, sys, tempfile
out, under, routes, edges = sys.argv[1], sys.argv[2] == "1", int(sys.argv[3]), int(sys.argv[4])
sites = [l for l in sys.stdin.read().split("\n") if l]
d = json.load(open(out))
d["underExtraction"] = {"uncaptured": len(sites), "routes": routes, "edges": edges, "sites": sites[:50]} if under else None
d["underExtractionNote"] = "navigation-shaped call sites (navigate/redirect/router.push/...) that no edge pass captured, while routes exist and edges are thin. edgeCount is then a lower bound, not a count. null: no such alarm."
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(out) or ".", suffix=".tmp")
try:
    with os.fdopen(fd, "w") as f: json.dump(d, f, indent=2)
    os.replace(tmp, out)
except BaseException:
    os.unlink(tmp); raise
' "$OUT_PATH" "$UNDER" "$TOTAL_ROUTES" "$EDGE_COUNT"

# ─── Human summary ───────────────────────────────────────────────────────────
echo ""
echo "━━ Flow inventory summary ━━"
printf "  Profile:     router=%s · scan %s\n" "$ROUTER" "${SCAN_PATHS[*]}"
if [[ $ROUTES_MEASURED -eq 1 ]]; then
  printf "  Router:      dominant=%s\n" "$DOMINANT_ROUTER"
  [[ $BACKEND -eq 1 ]] && python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print("  Backend:     %d page route(s), %d endpoint(s), %d GET route(s) with no page read (unresolvedRoutes), from `%s`" % (len(d["routes"]), len(d["endpoints"]), len(d["unresolved"]), d["tool"]))' "$TMP_BACKEND"
  [[ $IS_ASTRO -eq 1 ]] && printf "  Astro:       %d file route(s) under src/pages · %d computed href={…} call site(s) (see dynamicHrefs)\n" "$ASTRO_COUNT" "$DYNHREF_COUNT"
  [[ $IS_REMIX -eq 1 ]] && printf "  Remix:       %d file(s) under app/routes (layouts and endpoints too)\n" "$REMIX_COUNT"
  printf "  Routes:      react-router=%d  next-pages=%d  next-app=%d  tanstack=%d  inertia=%d  nanostores=%d\n" \
    "$REACT_ROUTE_COUNT" "$NEXT_PAGES_COUNT" "$NEXT_APP_COUNT" "$TANSTACK_COUNT" "$INERTIA_COUNT" "$NANOSTORES_COUNT"
  printf "  Endpoints:   %d request handler(s), not screens (see endpoints)\n" "$(awk 'NF{n++} END{print n+0}' "$TMP_ENDPOINTS")"
else
  python3 -I -c 'import json,sys; print("  Routes:      " + json.load(open(sys.argv[1]))["limits"][0])' "$OUT_PATH"
fi
printf "  Edges:       %d navigation connection(s) (link/visit/anchor)\n" "$EDGE_COUNT"
printf "  Nav sources: %d persistent-chrome file(s) (sidebar/header/footer/layout)\n" "$NAV_COUNT"
printf "  Ad-hoc:      %d page-switcher file(s)\n" "$ADHOC_COUNT"
printf "  Wizards:     %d step-machine file(s)\n" "$WIZARD_COUNT"
printf "  Overlays:    %d Dialog/Modal/Sheet call site(s)\n" "$OVERLAY_COUNT"
ROLE_COUNT=$(awk 'NF{n++} END{print n+0}' "$TMP_ROLES" 2>/dev/null)
printf "  Roles:       %d access-guard signal(s) (guard/decl/check) → see flows.json accessSummary + roleSignals[]\n" "$ROLE_COUNT"
echo ""
if [[ "${ROLE_COUNT:-0}" -gt 0 ]]; then
  echo "  → Per-route 'access' (public/user/admin) is a PATH heuristic — VERIFY it against the $ROLE_COUNT role guard(s) in roleSignals[], then audit per persona: can an anon reach a user route? a user reach an admin route? (flow-capture.md → 'Step — explore roles')."
  echo ""
fi
if [[ $NAV_COUNT -gt 0 ]]; then
  echo "  → Sweep the $NAV_COUNT nav source(s) for links BEFORE declaring the flow graph complete — this chrome is invisible to a page-body-only sweep."
  echo ""
fi

# ─── L1: under-extraction alarm ──────────────────────────────────────────────
# Surface navigation-shaped call sites NOT captured as edges. Escalate to a loud
# warning when routes exist but edges are thin relative to them (edges < routes/4)
# OR there are more unmatched candidates than captured edges — both mean a navigation
# idiom is probably going uncaptured. Stays quiet when nothing is unmatched (an
# edge-sparse static site is not under-extraction).
if [[ $UNMATCHED_COUNT -gt 0 ]]; then
  if [[ $UNDER -eq 1 ]]; then
    echo "  ⚠ LIKELY UNDER-EXTRACTION: $TOTAL_ROUTES route(s) but only $EDGE_COUNT edge(s), with $UNMATCHED_COUNT navigation-shaped call site(s) the known passes did NOT capture." >&2
    echo "    The app probably navigates via an idiom extract-flows.sh doesn't parse yet (the nanostores-class miss). DO NOT trust the edge count — read these call sites, identify the idiom, and extend extraction (references/flow-capture.md → 'When extraction under-reports'):" >&2
  else
    echo "  ℹ $UNMATCHED_COUNT navigation-shaped call site(s) not captured as edges — verify they're non-navigational before trusting the edge list:" >&2
  fi
  printf '%s\n' "$UNMATCHED" | sed '/^$/d' | head -8 | sed 's/^/      /' >&2
  echo "" >&2
fi

# Exit 1 only if nothing flow-shaped found anywhere (routes, switchers, wizards,
# OR navigation edges). Edges-without-routes still means there's a flow to map
# (e.g. a router convention we don't yet parse, but the <Link>s are real).
# Routes that were not measured are not "no routes", so they never read as a static site.
if [[ $ROUTES_MEASURED -eq 1 && $TOTAL_ROUTES -eq 0 && $ADHOC_COUNT -eq 0 && $WIZARD_COUNT -eq 0 && $EDGE_COUNT -eq 0 ]]; then
  echo "WARN: no routes, ad-hoc switchers, wizards, or navigation edges detected — likely a static site or component library." >&2
  exit 1
fi
exit 0
