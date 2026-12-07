#!/usr/bin/env bash
# inventory-project.sh — Setup-phase ground-truth discovery.
#
# The first script the agent runs when meeting a new project. Replaces trusting
# CLAUDE.md / AGENTS.md (those drift, lie, or don't exist). Writes a structured
# JSON the agent reads instead.
#
# What it discovers:
#   1. Design system source — which of 4 is dominant (tailwind-v4 / shadcn /
#      dtcg / css-vars). Returns single recommendation + flags mixed setups.
#   2. Real components — exports under src/components/ imported FROM OUTSIDE
#      src/components/ and src/stories/ (i.e., actually used in app code).
#   3. Dead components — defined but never imported outside their own dir or
#      stories. Likely AI slop.
#   4. Token usage map — which declared --foo tokens are referenced in
#      production code vs orphaned.
#   5. Orphan stories — stories importing components that no longer exist or
#      have been deleted from src/components/.
#   6. Library detection — framework (React + Vite), CSS framework (Tailwind v3
#      vs v4 vs none), UI lib (shadcn / Radix / Base UI / none), router,
#      query client.
#
# Output: writes .storybook/project-inventory.json + prints human summary.
#
# Usage:
#   inventory-project.sh                     # scan ./src and ./app/frontend
#   inventory-project.sh path/to/src         # custom scan path
#   inventory-project.sh --quick             # skip dead-code analysis (faster)
#   inventory-project.sh --out custom.json   # custom output path
#
# Exit codes:
#   0   inventory written
#   1   significant slop detected (>10 dead own parts that are 20%+ of own parts, OR mixed DS sources)
#   2   bad invocation
#   3   scan guard tripped — a counted path lies under node_modules/dist/build (a bug
#       in this script, not a project problem; nothing is written)

set -uo pipefail

QUICK=false
# SBW_REPORTS: the folder for the stage reports (default .storybook). The audit points it at its run folder, so it writes
# nothing into the client's .storybook/.
OUT_PATH="${SBW_REPORTS:-.storybook}/project-inventory.json"
SCAN_PATHS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --quick) QUICK=true; shift ;;
    --out)   OUT_PATH="$2"; shift 2 ;;
    -h|--help) awk 'NR == 1 { next } /^#/ { print; next } { exit }' "$0"; exit 0 ;;
    *)       SCAN_PATHS+=("$1"); shift ;;
  esac
done

# The stack profile (scan roots, router, token source, kit, story globs) and every file's scope come from ONE shared
# module, file_scope.py, that the other layers read too.
_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FILE_SCOPE="$_here/file_scope.py"; [[ -f "$FILE_SCOPE" ]] || FILE_SCOPE="$_here/../../../shared/scripts/file_scope.py"   # an export, or the source tree
TMP_PROFILE=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
trap 'rm -f "$TMP_PROFILE"' EXIT
python3 -I "$FILE_SCOPE" profile . ${SCAN_PATHS[@]+"${SCAN_PATHS[@]}"} > "$TMP_PROFILE" || { echo "ERROR: file_scope.py could not read the stack profile." >&2; exit 2; }
# (O1981) a scan root from the profile is the scanned repo's data: keep it only when it is a folder inside the project that
# cannot read as a flag (no leading -, no .. segment, no whitespace or control character). Roots arrive NUL-separated.
_root_ok() {
  local r="$1" real top
  [[ -n "$r" && "$r" != -* && "$r" != /* && "/$r/" != */../* && "$r" != *[[:space:][:cntrl:]]* && -d "$r" ]] || { echo "WARN: scan root ignored (not a folder inside the project): $(printf %q "$r")" >&2; return 1; }
  real="$(cd -- "$r" && pwd -P)" && top="$(pwd -P)" && [[ "$real" == "$top" || "$real" == "$top"/* ]] || { echo "WARN: scan root ignored (outside the project): $(printf %q "$r")" >&2; return 1; }
}
if [[ ${#SCAN_PATHS[@]} -eq 0 ]]; then
  while IFS= read -r -d '' cand; do _root_ok "$cand" && SCAN_PATHS+=("$cand"); done < <(python3 -I -c 'import json,sys; sys.stdout.write("".join(r + "\0" for r in json.load(open(sys.argv[1]))["profile"]["scanRoots"] or []))' "$TMP_PROFILE")
fi
if [[ ${#SCAN_PATHS[@]} -eq 0 ]]; then
  echo "ERROR: no scan path found. Run from project root." >&2
  exit 2
fi

# Directories that are never app source. The DEFAULT paths (src, app/frontend) don't contain them,
# but `inventory-project.sh .` is an obvious thing to type and it is what wrecks a report: measured on
# design-harness-app (7 hand-written components), `.` read 28 real / 19 dead / 47 app code, because
# 42 node_modules *.ts files carry a top-level `export const|function|class` and so matched the
# component probe. 22 of the 28 "real" were @jridgewell/@babel sources, and the >10-dead exit tripped
# the "Significant slop detected" warning on the script's own noise.
#
# Belt AND braces, same list as sb-health/validate-design-system.sh. The reason it used to give —
# "under ugrep `--exclude-dir` is ignored" — is wrong: measured under ugrep 7.8.4 and BSD grep 2.6.0
# the flag works in every placement except after a bare `--`, which POSIX makes an operand (LOG O603).
# Both layers stay: the flag does the work, the path filter catches that ordering mistake coming back.
# `find` gets a real -prune.
# sb-shared is the plugin's own source, rsynced into a project by shared/addons/sb-tokens/scripts/
# test-stories.sh so vitest can reach the addon's stories. It is vendored TOOLING sitting inside the
# project, the same shape as node_modules, and counting it hands back the plugin as the project:
# measured on the clean harness app, 32 of the 35 components in project-inventory.json were under
# `.storybook/sb-shared/` and THREE were the app's. sb-health excluded it first.
EXCLUDE_DIRS=(node_modules dist build storybook-static .next coverage .git .turbo sb-shared)
# dots escaped: unescaped, `.next` in an alternation matches any character before "next", so a
# directory honestly named `xnext` would be dropped too
EXCLUDE_RE="/($(IFS='|'; echo "${EXCLUDE_DIRS[*]}" | sed 's/\./\\./g'))/"
GREP_EXCLUDES=()
for _d in "${EXCLUDE_DIRS[@]}"; do GREP_EXCLUDES+=("--exclude-dir=$_d"); done
# for `find`: ( -name node_modules -o -name dist … -false ) -prune -o
FIND_PRUNE=()
for _d in "${EXCLUDE_DIRS[@]}"; do FIND_PRUNE+=(-name "$_d" -o); done
unset _d

GREEN=$'\033[32m'; YELLOW=$'\033[33m'; RED=$'\033[31m'; CYAN=$'\033[36m'; DIM=$'\033[2m'; BOLD=$'\033[1m'; RESET=$'\033[0m'
if [[ ! -t 1 ]]; then GREEN=""; YELLOW=""; RED=""; CYAN=""; DIM=""; BOLD=""; RESET=""; fi

echo "${BOLD}━━ Project inventory ━━${RESET}"
echo "${DIM}Scanning: ${SCAN_PATHS[*]}${RESET}"
echo

# ─── 1. Library detection ─────────────────────────────────────────────────────
echo "${DIM}[1/6] Detecting libraries…${RESET}"
HAS_TAILWIND_V4=false
HAS_TAILWIND_V3=false
HAS_SHADCN=false
HAS_RADIX=false
HAS_BASEUI=false
HAS_REACT=false
HAS_VITE=false
HAS_R3F=false
HAS_INERTIA=false

# each scan root's nearest <file> below the project root, the walk of file_scope.py _nearest_pkg: a monorepo app
# keeps its deps in apps/web/package.json and its shadcn config in apps/web/components.json (linkwarden)
nearest() { for _p in "${SCAN_PATHS[@]}"; do _d="${_p#./}"; while [[ -n "$_d" && "$_d" != "." && "$_d" != "/" ]]; do [[ -f "$_d/$1" ]] && { echo "$_d/$1"; break; }; _d="$(dirname "$_d")"; done; done | sort -u; }
PKG_TEXT=""
for _pj in package.json $(nearest package.json); do
  [[ -f "$_pj" ]] && PKG_TEXT+="$(cat "$_pj")"$'\n'
done
if [[ -n "$PKG_TEXT" ]]; then
  grep -qE '"react":' <<<"$PKG_TEXT" && HAS_REACT=true
  grep -qE '"vite":' <<<"$PKG_TEXT" && HAS_VITE=true
  grep -q '"@inertiajs/' <<<"$PKG_TEXT" && HAS_INERTIA=true
  grep -qE '"tailwindcss":[[:space:]]*"\^?4' <<<"$PKG_TEXT" && HAS_TAILWIND_V4=true
  grep -qE '"tailwindcss":[[:space:]]*"\^?3' <<<"$PKG_TEXT" && HAS_TAILWIND_V3=true
  # @radix-ui/react-icons is an icon set, not a Radix primitive (next16: its only @radix-ui package)
  grep -E '"@radix-ui/' <<<"$PKG_TEXT" | grep -qv '"@radix-ui/react-icons"' && HAS_RADIX=true
  # radix-ui is Radix as one package (excalidraw packages/excalidraw/package.json: "radix-ui": "1.4.3")
  grep -qE '"radix-ui":' <<<"$PKG_TEXT" && HAS_RADIX=true
  # Base UI's package was @base-ui-components/react, and is @base-ui/react from 1.0 (rails, next16)
  grep -qE '"@base-ui(-components)?/' <<<"$PKG_TEXT" && HAS_BASEUI=true
  grep -qE '"@react-three/fiber"' <<<"$PKG_TEXT" && HAS_R3F=true
fi
[[ -f components.json || -n "$(nearest components.json)" ]] && HAS_SHADCN=true

# ─── 2. Design system source detection ────────────────────────────────────────
echo "${DIM}[2/6] Detecting design system source…${RESET}"
SOURCE_TW4_COUNT=0
SOURCE_SHADCN_COUNT=0
SOURCE_DTCG_COUNT=0
SOURCE_CSSVARS_COUNT=0
# The scan roots outside a docs site (file_scope.py app_scan_roots): a Docusaurus or VitePress theme is the docs site's,
# not the app's design system. All roots when every one is in a docs site. token-usage.py drops them per file.
# limit: a docs site inside a scan root (a run on `.`) still counts here; token-usage.py leaves it out.
TOKEN_PATHS=()
while IFS= read -r -d '' cand; do [[ -n "$cand" ]] && TOKEN_PATHS+=("$cand"); done < <(python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import file_scope; sys.stdout.write("".join(r + "\0" for r in file_scope.app_scan_roots(".", sys.argv[2:])))' "$(dirname "$FILE_SCOPE")" "${SCAN_PATHS[@]}")
[[ ${#TOKEN_PATHS[@]} -eq 0 ]] && TOKEN_PATHS=("${SCAN_PATHS[@]}")

for path in "${TOKEN_PATHS[@]}"; do
  # Tailwind v4: @theme blocks
  while IFS= read -r f; do
    [[ -z "$f" ]] && continue
    count=$(grep -cE -- '--[a-z0-9-]+[[:space:]]*:' "$f" 2>/dev/null)
    SOURCE_TW4_COUNT=$((SOURCE_TW4_COUNT + count))
  done < <(grep -D skip -rlE '@theme([[:space:]]|\{)' "$path" "${GREP_EXCLUDES[@]}" --include="*.css" 2>/dev/null \
    | grep -vE "$EXCLUDE_RE" || true)

  # shadcn: :root + hsl-channel pattern
  if $HAS_SHADCN; then
    while IFS= read -r f; do
      [[ -z "$f" ]] && continue
      count=$(awk '/:root[[:space:]]*\{/,/\}/' "$f" 2>/dev/null \
        | grep -cE -- '--[a-z0-9-]+[[:space:]]*:[[:space:]]*[0-9.]+[[:space:]]+[0-9.]+%[[:space:]]+[0-9.]+%')
      SOURCE_SHADCN_COUNT=$((SOURCE_SHADCN_COUNT + count))
    done < <(find "$path" \( "${FIND_PRUNE[@]}" -false \) -prune -o -name "*.css" -type f -print 2>/dev/null)
  fi

done

# Plain CSS vars: the DISTINCT custom properties declared in the .css and .scss files of the scan roots, under any
# selector. The old count was lines up to the first `}` of a :root block, lowercase names, .css only: it read 0 on
# actual (camelCase --color-sidebarRedesign*) and mastodon (SCSS, no :root), and 1 on umami (12 declared).
# A file with an @theme block is counted as tailwind-v4 above, not here, so a Tailwind v4 theme is not also "mixed".
# The name must start a declaration (line start, space, { or ;): `.btn--primary:hover` is a selector, not a token.
# limit: a `--x:` inside a comment counts; upgrade: strip comments first, as token-usage.py does.
SOURCE_CSSVARS_COUNT=$(for path in "${TOKEN_PATHS[@]}"; do
    find "$path" \( "${FIND_PRUNE[@]}" -false \) -prune -o \( -name "*.css" -o -name "*.scss" \) -type f -print 2>/dev/null
  done | sort -u | while IFS= read -r f; do
    grep -qE '@theme([[:space:]]|\{)' "$f" 2>/dev/null && continue
    grep -ohE -- '(^|[[:space:]{;])--[A-Za-z0-9_-]+[[:space:]]*:' "$f" 2>/dev/null
  done | sed -E 's/^[[:space:]{;]*//; s/[[:space:]]*:$//' | sort -u | wc -l | tr -d ' ')

# DTCG: count tokens.json files. One walk over every root: inside the scan-path loop, .storybook and docs
# were counted once per scan path (3 x 56 on a three-path app). sort -u drops a file two roots both reach.
# A token file outside the scan roots (.storybook, docs) counts only when app code names it: next16's
# docs/captype/captype.tokens.json is a doc the app never imports, and it made the design system "mixed".
# The same rule as file_scope.py _token_source.
while IFS= read -r f; do
  [[ -z "$f" ]] && continue
  _in_root=false; for _p in "${SCAN_PATHS[@]}"; do [[ "$f" == "${_p#./}"/* || "${_p#./}" == . ]] && _in_root=true; done
  # (F9) the name is repo text: -e and -- keep a name that starts with '-' a pattern, never grep options
  $_in_root || grep -D skip -rqF "${GREP_EXCLUDES[@]}" --include='*.ts' --include='*.tsx' --include='*.js' --include='*.jsx' --include='*.mjs' --include='*.css' -e "$(basename "$f")" -- "${SCAN_PATHS[@]}" 2>/dev/null || continue
  count=$(grep -cE -- '"\$value":' "$f" 2>/dev/null)
  SOURCE_DTCG_COUNT=$((SOURCE_DTCG_COUNT + count))
done < <(find "${TOKEN_PATHS[@]}" .storybook docs \( "${FIND_PRUNE[@]}" -false \) -prune -o \
  \( -name "tokens.json" -o -name "*.tokens.json" \) -type f -print 2>/dev/null | sed 's#^\./##' | sort -u)

# Pick dominant
DOMINANT="none"
MAX_COUNT=0
for name in tailwind-v4 shadcn dtcg css-vars; do
  case "$name" in
    tailwind-v4) c=$SOURCE_TW4_COUNT ;;
    shadcn)      c=$SOURCE_SHADCN_COUNT ;;
    dtcg)        c=$SOURCE_DTCG_COUNT ;;
    css-vars)    c=$SOURCE_CSSVARS_COUNT ;;
  esac
  if [[ $c -gt $MAX_COUNT ]]; then
    MAX_COUNT=$c
    DOMINANT=$name
  fi
done

# Detect mixed (>1 source with significant count)
MIXED=false
MIXED_REASON=""
SIGNIFICANT_COUNT=5
significant_sources=0
[[ $SOURCE_TW4_COUNT     -gt $SIGNIFICANT_COUNT ]] && significant_sources=$((significant_sources + 1))
[[ $SOURCE_SHADCN_COUNT  -gt $SIGNIFICANT_COUNT ]] && significant_sources=$((significant_sources + 1))
[[ $SOURCE_DTCG_COUNT    -gt $SIGNIFICANT_COUNT ]] && significant_sources=$((significant_sources + 1))
# Note: don't double-count css-vars if shadcn detected (they overlap)
if ! $HAS_SHADCN && [[ $SOURCE_CSSVARS_COUNT -gt $SIGNIFICANT_COUNT ]]; then
  significant_sources=$((significant_sources + 1))
fi
if [[ $significant_sources -gt 1 ]]; then
  MIXED=true
  MIXED_REASON="$significant_sources sources have >$SIGNIFICANT_COUNT tokens each"
fi

# ─── 3. Component usage map (real vs dead) ────────────────────────────────────
echo "${DIM}[3/6] Mapping component usage…${RESET}"
TMP_COMPONENTS=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_USAGE=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
TMP_CATALOG=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
trap 'rm -f "$TMP_PROFILE" "$TMP_COMPONENTS" "$TMP_USAGE" "$TMP_CATALOG"' EXIT

# Astro mounts src/pages/** (routes and endpoints) and middleware itself; nothing imports
# them, so on an Astro project they are never component candidates.
IS_ASTRO=false
# a regular file only, and its first 4 MiB: a committed link to /dev/zero reads without end
[[ -f package.json && ! -L package.json ]] && grep -qE '"astro"[[:space:]]*:' < <(head -c 4194304 package.json) && IS_ASTRO=true
ASTRO_EXCLUDE=()
$IS_ASTRO && ASTRO_EXCLUDE=(-not -path "*/pages/*" -not -name "middleware.*")
# An Astro page or an .mdx file imports components. A React project keeps its old importer set.
ASTRO_IMPORTERS=()
$IS_ASTRO && ASTRO_IMPORTERS=(--include="*.astro" --include="*.mdx")

# Find all component definition files (NUL-separated, then `--`: a file named "a -r .. .tsx" is a name, not grep options). `export default App` after the declaration and an `export { X }`
# list export a component too: the old `export (default )?(function|const|class)` probe gave src/App.tsx 0.
for path in "${SCAN_PATHS[@]}"; do
  find "$path" \( "${FIND_PRUNE[@]}" -false \) -prune -o -type f \( -name "*.tsx" -o -name "*.ts" \) ${ASTRO_EXCLUDE[@]+"${ASTRO_EXCLUDE[@]}"} \
    -not -name "*.stories.*" -not -name "*.test.*" -not -name "*.spec.*" -not -name "*_spec.*" -not -name "*_test.*" -print0 2>/dev/null \
    | xargs -0 grep -lE -- '^export[[:space:]]+(default[[:space:]]|\{[[:space:]]*([A-Za-z_]|$)|function|const|class)' 2>/dev/null \
    | sort -u >> "$TMP_COMPONENTS"
  # Astro: every .astro file is a component (its default export is implicit). Files under
  # pages/ are routes the router mounts, never imported, so they are importers, not components.
  find "$path" \( "${FIND_PRUNE[@]}" -false \) -prune -o -type f -name "*.astro" -not -path "*/pages/*" -print 2>/dev/null >> "$TMP_COMPONENTS"
  #  Svelte and Vue: every .svelte or .vue file is a component, as an .astro file is. A SvelteKit route file
  # (+page.svelte) or a Nuxt page is mounted, which file_scope.py scope_of says below, so it is never dead.
  find "$path" \( "${FIND_PRUNE[@]}" -false \) -prune -o -type f \( -name "*.svelte" -o -name "*.vue" \) \
    -not -name "*.stories.*" -not -name "*.test.*" -not -name "*.spec.*" -not -name "*_spec.*" -not -name "*_test.*" -print 2>/dev/null >> "$TMP_COMPONENTS"
done
# Svelte or Vue files import components too, in their <script> blocks
SFC_IMPORTERS=()
grep -qE '\.(svelte|vue)$' "$TMP_COMPONENTS" && SFC_IMPORTERS=(--include="*.svelte" --include="*.vue")
sort -u "$TMP_COMPONENTS" -o "$TMP_COMPONENTS"
TOTAL_COMPONENT_FILES=$(wc -l < "$TMP_COMPONENTS" | tr -d ' ')

# For each component file, count how many OTHER files import it
DEAD_COUNT=0
REAL_COUNT=0
# Importers from a syntax tree when the project has `typescript` (I1, I28). With none, the grep below runs.
AST_IMPORTERS=""
_ast_out=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
_parse="$_here/parse.mjs"; [[ -f "$_parse" ]] || _parse="$_here/../../../shared/scripts/parse.mjs"   # an export, or the source tree
if cut -f1 "$TMP_COMPONENTS" | node "$_parse" importers . "${SCAN_PATHS[@]}" > "$_ast_out" 2>/dev/null; then
  AST_IMPORTERS="$_ast_out"
  echo "${DIM}      importers: resolved from a syntax tree${RESET}"
else
  echo "${DIM}      importers: text match, because this project is not trusted or has no typescript (design-check.sh --trust)${RESET}"
  # A story or a test that imports a part does not make it live. The text match reads the same scope rule
  # (file_scope.py: *.stories.*, *.story.*, a main.* glob, *.test.*, *.spec.*, support), listed once per run.
  find "${SCAN_PATHS[@]}" \( "${FIND_PRUNE[@]}" -false \) -prune -o -type f \( -name "*.ts" -o -name "*.tsx" -o -name "*.astro" -o -name "*.mdx" -o -name "*.svelte" -o -name "*.vue" \) -print 2>/dev/null \
    | python3 -I "$FILE_SCOPE" scope . | awk -F'\t' '$2 == "story" || $2 == "test" { print $1 }' > "$TMP_CATALOG"
  # One grep lists every import path in the scan roots; the counts per component come from that list. A grep -r per
  # component file read the whole tree once for each of thousands of files: appsmith, sentry and twenty passed the
  # 900 s stage limit (O1971). The rules match the old per-file grep: a .svelte or .vue file is imported by its file
  # name (with or without its extension) after a / or a quote; any other file by an import path that ends with its
  # name (an optional .js/.jsx/.ts/.tsx/.astro after it). A story, a test, an excluded folder and the file itself are
  # not importers.
  TMP_SPECS=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX"); TEXT_IMPORTERS=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
  grep -D skip -a --null -rHoE "(from[[:space:]]+|import[[:space:]]*\(?[[:space:]]*)['\"][^'\"]*['\"]" \
    "${SCAN_PATHS[@]}" "${GREP_EXCLUDES[@]}" --include="*.ts" --include="*.tsx" --include="*.js" --include="*.jsx" ${SFC_IMPORTERS[@]+"${SFC_IMPORTERS[@]}"} ${ASTRO_IMPORTERS[@]+"${ASTRO_IMPORTERS[@]}"} 2>/dev/null > "$TMP_SPECS" || true
  SB_EXCLUDE_RE="$EXCLUDE_RE" python3 -I - "$TMP_COMPONENTS" "$TMP_SPECS" "$TMP_CATALOG" > "$TEXT_IMPORTERS" <<'TEXTPY' || true
import os, re, sys
comps = [l.rstrip("\n") for l in open(sys.argv[1], encoding="utf-8", errors="surrogateescape") if l.strip()]
catalog = {l.rstrip("\n") for l in open(sys.argv[3], encoding="utf-8", errors="surrogateescape")}
excl = re.compile(os.environ["SB_EXCLUDE_RE"])
by_inner = {}                                   # import path -> files that import it
for line in open(sys.argv[2], "rb"):
    f, sep, m = line.rstrip(b"\n").partition(b"\0")
    if not sep: continue
    q = re.search(rb"['\"]([^'\"]*)['\"]$", m)
    if not q: continue
    by_inner.setdefault(q.group(1).decode("utf-8", "surrogateescape"), set()).add(f.decode("utf-8", "surrogateescape"))
EXT = re.compile(r"\.(?:[jt]sx?|astro)$")
META = set("[](){}.*+?^$|\\")
name_of = lambda c: re.sub(r"\.(tsx?|astro|svelte|vue)$", "", os.path.basename(c))
# (O1982) an import matches a plain name when its last segment (or that segment without .ts/.tsx/.js/.jsx/.astro) ends
# with it. Only the suffixes as long as some component name are looked up: every suffix of every segment was kept
# before, O(L^2) memory, and one 200k-character import specifier took ~22 GB.
plain = {n for c in comps if not c.endswith((".svelte", ".vue")) for n in [name_of(c)] if n and not META & set(n)}
lens = sorted({len(n) for n in plain})
suffix, seg_exact = {}, {}                      # component name -> paths whose last segment ends with it; last segment -> paths
for inner in by_inner:
    seg = inner.rsplit("/", 1)[-1]
    seg_exact.setdefault(seg, set()).add(inner)
    forms = {seg}
    e = EXT.search(seg)
    if e: forms.add(seg[:e.start()])
    for form in forms:
        for l in lens:
            if l > len(form): break
            if form[-l:] in plain: suffix.setdefault(form[-l:], set()).add(inner)
for c in comps:
    name = name_of(c)
    sfc = c.endswith((".svelte", ".vue"))
    if sfc:
        ext = c.rsplit(".", 1)[-1]
        inners = seg_exact.get(name, set()) | seg_exact.get(f"{name}.{ext}", set())
    elif META & set(name):
        # (O1982) a name with a pattern character (a file name in the scanned repo) is read literally: compiled as a
        # pattern, `(a+)+b` against an import of 'aaaa…!' backtracked for hours
        rx = re.compile(r"[^'\"]*" + re.escape(name) + r"(\.[jt]sx?|\.astro)?")
        inners = {i for i in by_inner if rx.fullmatch(i)}
    else:
        inners = suffix.get(name, set())
    files = set()
    for i in inners: files |= by_inner[i]
    n = sum(1 for f in files if not excl.search(f) and f not in catalog and (f != c if sfc else c not in f))
    print(f"{c}\t{n}")
TEXTPY
fi
# import.meta.glob targets (Vite): string or array patterns, relative to the calling file or to the project root ("/src/…")
TMP_GLOBBED=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
SB_FILE_SCOPE="$FILE_SCOPE" python3 -I - "$TMP_COMPONENTS" "${SCAN_PATHS[@]}" > "$TMP_GLOBBED" <<'GLOBPY' || true
import os, re, sys
sys.path.insert(0, os.path.dirname(os.environ["SB_FILE_SCOPE"]))
import file_scope
comps = [l.split("\t")[0].strip() for l in open(sys.argv[1]) if l.strip()]   # a line is "file<TAB>kind"
def rx(g):
    out, i = "", 0
    while i < len(g):
        c = g[i]
        if g.startswith("**/", i): out += "(?:.*/)?"; i += 3; continue
        if g.startswith("**", i): out += ".*"; i += 2; continue
        if c == "*": out += "[^/]*"
        elif c == "?": out += "[^/]"
        elif c == "{":
            j = g.index("}", i); out += "(?:" + "|".join(re.escape(x) for x in g[i + 1:j].split(",")) + ")"; i = j + 1; continue
        else: out += re.escape(c)
        i += 1
    return re.compile(out + "$")
pats = []
for top in sys.argv[2:]:
    for d, dirs, files in os.walk(top):
        dirs[:] = [x for x in dirs if x not in ("node_modules", "dist", "build", ".storybook") and not x.startswith(".")]
        for f in files:
            if not f.endswith((".ts", ".tsx", ".js", ".jsx", ".astro", ".svelte", ".vue")): continue
            p = os.path.join(d, f)
            t = file_scope.read_safe(p, ".")   # a linked file (to /dev/zero) is not read
            for m in re.finditer(r"import\.meta\.glob(?:<[^>]*>)?\(\s*(\[[^\]]*\]|['\"][^'\"]+['\"])", t):
                for g in re.findall(r"['\"]([^'\"]+)['\"]", m.group(1)):
                    if g.startswith("!"): continue
                    base = "" if g.startswith("/") else os.path.dirname(p)
                    pats.append(rx(os.path.normpath(os.path.join(base, g.lstrip("/"))).replace(os.sep, "/")))
for c in comps:
    n = os.path.normpath(c).replace(os.sep, "/")
    if any(r.match(n) for r in pats): print(c)
GLOBPY

while IFS= read -r file; do
  [[ -z "$file" ]] && continue
  # Component name from basename (without extension)
  name=$(basename "$file" | sed -E 's/\.(tsx?|astro|svelte|vue)$//')
  # Skip entry points + config: they're mounted (by index.html / the bundler),
  # never imported by other modules, so they'd always read as "dead" though they
  # aren't components. index = re-export/entry; main = Vite/CRA entry; vite-env /
  # setupTests = config. (Caught by both Codex validation runs flagging main.tsx.)
  case "$name" in index|main|ssr|vite-env|setupTests|setup|entry-server|entry-client) continue ;; esac   # ssr: an Inertia or Vite SSR entry
  # A file an `import.meta.glob("./platform/**/*.tsx")` in app code matches is imported by that call (a client test app
  # main.tsx loads every page under platform/ and design-experiments/ this way)
  if grep -qxF -- "$file" "$TMP_GLOBBED" 2>/dev/null; then
    printf '%s\treal\t1\n' "$file" >> "$TMP_USAGE"
    REAL_COUNT=$((REAL_COUNT + 1))
    continue
  fi
  # An Inertia page is mounted by name from the server, so nothing imports it.
  # limit: file_scope.py marks these `mounted` only when profile.router names the backend (Rails, AdonisJS); this
  # dependency rule stays for an Inertia app whose backend it cannot name. Drop it once the profile names every backend.
  if $HAS_INERTIA && [[ "$file" == */pages/* ]]; then
    printf '%s\treal\t0\n' "$file" >> "$TMP_USAGE"
    REAL_COUNT=$((REAL_COUNT + 1))
    continue
  fi

  # With a syntax tree the count comes from a resolved import (parse.mjs); without one, from the text match above
  # (one grep for the whole tree). Sibling files in the same folder count as importers.
  importers=$(awk -F'\t' -v f="$file" '$1 == f { print $2; exit }' "${AST_IMPORTERS:-$TEXT_IMPORTERS}")
  importers=${importers:-0}
  if [[ "$importers" -eq 0 ]]; then
    printf '%s\tdead\t0\n' "$file" >> "$TMP_USAGE"
    DEAD_COUNT=$((DEAD_COUNT + 1))
  else
    printf '%s\treal\t%s\n' "$file" "$importers" >> "$TMP_USAGE"
    REAL_COUNT=$((REAL_COUNT + 1))
  fi
done < "$TMP_COMPONENTS"
rm -f "${TMP_SPECS:-}" "${TEXT_IMPORTERS:-}"

# A dead file may still be imported in a way neither count above reads (O1840 (3), O1892): through a package.json
# `exports` subpath or `imports` alias (`@actual-app/components/aligned-text` is src/AlignedText.tsx), by an import()
# with a comment before its path (`import(/* webpackChunkName: 'reports' */ './ReportRouter')`), or from a .md or .mdx
# page that imports it (a Docusaurus page is MDX). Each import in the app files, .md and .mdx pages of the scan roots is
# resolved: a relative path by its file, a package path through the package.json maps. A story, a test and a .md/.mdx
# that imports from @storybook/ (a Storybook doc) are not uses. limit: an `exports` target with more than one `*`, and
# a bare package name with no `exports` (its main field), are not read.
SB_FILE_SCOPE="$FILE_SCOPE" python3 -I - "$TMP_USAGE" "$TMP_PROFILE" "${SCAN_PATHS[@]}" <<'RESCUEPY' || true
import json, os, re, sys
sys.path.insert(0, os.path.dirname(os.environ["SB_FILE_SCOPE"]))
import file_scope
usage_path, profile = sys.argv[1], json.load(open(sys.argv[2]))["profile"]
rows = [l.rstrip("\n").split("\t") for l in open(usage_path) if l.strip()]
dead = {os.path.normpath(r[0]): r for r in rows if len(r) == 3 and r[1] == "dead"}
if not dead: sys.exit(0)
SKIP = {"node_modules", "dist", "build", "storybook-static", ".next", "coverage", ".git", ".turbo", "sb-shared"}
EXT = re.compile(r"\.(?:[cm]?[jt]sx?|astro|svelte|vue)$")
stem = lambda p: re.sub(r"/index$", "", EXT.sub("", os.path.normpath(p)))
dead_by_stem = {}
for f in dead: dead_by_stem.setdefault(stem(f), []).append(f)
# package path -> file: `exports` (any importer) and `imports` (`#x`, only from inside that package)
exact, wild = {}, []   # wild: (regex, target template with *, package dir or None)
for d, subs, fs in os.walk("."):
    subs[:] = [s for s in subs if s not in SKIP and not s.startswith(".")]
    if "package.json" not in fs: continue
    pj = file_scope._json(os.path.join(d, "package.json"), ".")
    if not isinstance(pj, dict): continue
    name = pj.get("name") if isinstance(pj.get("name"), str) else None
    def leaves(v):
        if isinstance(v, str): return [v]
        if isinstance(v, dict): return [x for k in v for x in leaves(v[k])]
        return []
    for field, owner in (("exports", None), ("imports", os.path.normpath(d))):
        m = pj.get(field)
        if field == "exports" and (isinstance(m, str) or (isinstance(m, dict) and m and not any(k.startswith(".") for k in m))): m = {".": m}
        if not isinstance(m, dict) or (field == "exports" and not name): continue
        for key, val in m.items():
            if not isinstance(key, str): continue
            spec = key if field == "imports" else name + key[1:] if key.startswith(".") else None
            if not spec: continue
            for t in leaves(val):
                if t.endswith(".d.ts") or not t.startswith("./"): continue
                tgt = os.path.normpath(os.path.join(d, t))
                if spec.count("*") == 1 and t.count("*") == 1:
                    wild.append((re.compile(re.escape(spec).replace(r"\*", "(.+)") + "$"), tgt, owner))
                elif "*" not in spec: exact.setdefault(spec, []).append((tgt, owner))
def target(importer, spec):
    if spec.startswith("."): return dead_by_stem.get(stem(os.path.join(os.path.dirname(importer), spec)), [])
    inside = lambda owner: owner is None or importer == owner or importer.startswith(owner + os.sep)
    hits = [t for t, o in exact.get(spec, []) if inside(o)]
    for rx, tgt, o in wild:
        m = rx.match(spec)
        if m and inside(o): hits.append(tgt.replace("*", m.group(1)))
    return [f for t in hits for f in dead_by_stem.get(stem(t), [])]
SPECS = re.compile(r"""\b(?:import|export)\s+(?!type\b)[^'";]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*(?:/\*(?:[^*]|\*(?!/))*\*/\s*)*['"]([^'"]+)['"]|^[ \t]*import\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]""", re.M)
found = []
for root in sys.argv[3:]:
    for d, subs, fs in os.walk(root):
        subs[:] = [s for s in subs if s not in SKIP and not s.startswith(".")]
        for n in fs:
            if re.search(r"\.(?:[cm]?[jt]sx?|astro|svelte|vue|mdx?)$", n): found.append(os.path.normpath(os.path.join(d, n)))
scopes = {}
try:
    import subprocess
    run = subprocess.run([sys.executable, "-I", os.environ["SB_FILE_SCOPE"], "scope", "."], input="\n".join(found), capture_output=True, text=True)
    scopes = dict(l.split("\t")[:2] for l in run.stdout.splitlines() if "\t" in l)
except Exception:
    pass
users = {}
for f in found:
    if scopes.get(f) in ("story", "test", "workbench") or not file_scope.readable(f, "."): continue
    txt = file_scope.read_safe(f, ".")
    if f.endswith((".md", ".mdx")):
        if re.search(r"""from\s*['"]@storybook/""", txt): continue   # a Storybook doc page, not the app
        txt = "\n".join(re.findall(r"^import\s[^\n]*$", txt, re.M))   # an .md page's code is its import lines
    else:
        txt = re.sub(r"^[ \t]*//[^\n]*", "", txt, flags=re.M)   # a commented-out import is no import
    for m in SPECS.finditer(txt):
        spec = next(g for g in m.groups() if g)
        for t in target(f, spec):
            if t != f: users.setdefault(t, set()).add(f)
n_imported = len(users)
# (O1935) Nuxt imports every file under a components/ folder by its name, with no import line: components/account/
# AccountAvatar.vue is <AccountAvatar>, <account-avatar>, <LazyAccountAvatar> or resolveComponent('AccountAvatar').
# The name is Nuxt's: the folder words, then the file words, with the folder words the file name repeats dropped
# (nuxt/src/components resolveComponentNameSegments). The components folders are <d>/components and <d>/app/components
# of each folder d with a nuxt.config. With `pathPrefix: false` in a nuxt.config the bare file name counts too.
# limit: a components dir a nuxt.config adds under another name, a custom prefix, and a Nuxt layer are not read.
if "nuxt" in (profile.get("stack") or []):
    words = lambda s: [w for part in re.split(r"[-_./\s]+", s) for w in re.findall(r"[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+|[A-Z]+", part)]
    upper = lambda w: w[:1].upper() + w[1:]
    def nuxt_names(rel):
        """The Nuxt names of a file, rel to its components folder: (PascalCase, kebab) pairs."""
        dirs, base = os.path.dirname(rel), re.sub(r"\.(client|server|global)$", "", EXT.sub("", os.path.basename(rel)))
        pre = [p for p in dirs.split("/") if p]
        if base.lower() == "index": base = ""
        file_w = words(base)
        content = "/".join(w.lower() for w in file_w)
        name_w = [w for p in pre for w in words(p)]
        i, suffix = len(pre) - 1, []
        while i >= 0:
            suffix[:0] = [w.lower() for w in words(pre[i])]
            sc = "/".join(suffix)
            if content == sc or content.startswith(sc + "/"):
                name_w = [w for p in pre[:i] for w in words(p)]
            i -= 1
        out = [name_w + file_w]
        if bare and base: out.append(file_w)
        return [("".join(upper(w) for w in ws), "-".join(w.lower() for w in ws)) for ws in out if ws]
    cfgs, bare = [], False
    for d, subs, fs in os.walk("."):
        subs[:] = [s for s in subs if s not in SKIP and not s.startswith(".")] if d.count(os.sep) < 3 else []
        for n in fs:
            if re.match(r"nuxt\.config\.(ts|js|mjs)$", n):
                cfgs.append(os.path.normpath(d))
                bare = bare or bool(re.search(r"\bpathPrefix\s*:\s*false\b", file_scope.read_safe(os.path.join(d, n), ".")))
    comp_dirs = sorted({os.path.normpath(os.path.join(c, sub)) for c in cfgs for sub in ("components", "app/components")})
    tags = {}
    for f in dead:
        cd = next((c for c in comp_dirs if f.startswith(c + os.sep)), None)
        if not cd: continue
        for pascal, kebab in nuxt_names(os.path.relpath(f, cd)):
            # a one-word kebab name is an HTML tag (<button>), never a component
            tags[f] = tags.get(f, []) + [pascal] + ([kebab] if "-" in kebab else [])
    if tags:
        texts = {}
        for f in found:
            if scopes.get(f) in ("story", "test", "workbench") or f.endswith((".md", ".mdx")) or not file_scope.readable(f, "."): continue
            texts[f] = file_scope.read_safe(f, ".")
        # `import { NavButtonHome } from '#components'` names one by its Nuxt name too
        named = {f: " ".join(re.findall(r"import\s*\{([^}]*)\}\s*from\s*['\"]#components['\"]", txt)) for f, txt in texts.items()}
        before = set(users)
        for t, names in tags.items():
            alt = "|".join(re.escape(n) for n in names)
            rx = re.compile(r"<(?:Lazy|lazy-)?(?:%s)(?=[\s/>])|\bresolveComponent\(\s*['\"](?:Lazy)?(?:%s)['\"]" % (alt, alt))
            imp = re.compile(r"\b(?:Lazy)?%s\b" % re.escape(names[0]))
            for f, txt in texts.items():
                if f != t and (rx.search(txt) or imp.search(named[f])): users.setdefault(t, set()).add(f)
        print("      Nuxt: %d components/ file(s) are named as a tag or a #components import in another file: not dead" % len(set(users) - before))
if not users: sys.exit(0)
with open(usage_path, "w") as out:
    for r in rows:
        k = os.path.normpath(r[0]) if r else ""
        out.write("\t".join([r[0], "real", str(len(users[k]))] if k in users and r[1] == "dead" else r) + "\n")
if n_imported: print("      %d part file(s) are imported through a package export, an import() with a comment, or an .md/.mdx page: not dead" % n_imported)
RESCUEPY

# ─── 4. Token usage map (single source: token-usage.py) ───────────────────────
# Token usage is computed by ONE scanner — token-usage.py — so sb-inventory, sb-health,
# and the demo's token views can't drift apart. It classifies every DECLARED custom
# property as used/orphan with an accurate reference count and the files where it's used,
# recognising all three Tailwind-v4 consumption signals: var(), generated color/scale
# utilities, and custom @utility classes. (The old inline grep used a loose `-<suffix>`
# substring match that conflated namespaces and matched data strings → wrong orphan counts.)
echo "${DIM}[4/6] Mapping token usage…${RESET}"
TMP_TOKENS_JSON=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
trap 'rm -f "$TMP_PROFILE" "$TMP_COMPONENTS" "$TMP_USAGE" "$TMP_TOKENS_JSON"' EXIT
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if python3 "$SCRIPT_DIR/token-usage.py" "${SCAN_PATHS[@]}" > "$TMP_TOKENS_JSON" 2>/dev/null \
   && [[ -s "$TMP_TOKENS_JSON" ]]; then
  read -r TOTAL_TOKENS USED_TOKENS ORPHAN_TOKENS < <(python3 -I -c '
import json, sys
s = json.load(open(sys.argv[1]))["summary"]
print(s["totalDeclared"], s["usedCount"], s["orphanCount"])' "$TMP_TOKENS_JSON")
else
  # not measured is null, never a zero
  printf '{"tokens":[]}' > "$TMP_TOKENS_JSON"
  TOTAL_TOKENS=null; USED_TOKENS=null; ORPHAN_TOKENS=null
fi

# ─── 5. Orphan stories ────────────────────────────────────────────────────────
echo "${DIM}[5/6] Detecting orphan stories…${RESET}"
TMP_ORPHAN_STORIES=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
trap 'rm -f "$TMP_PROFILE" "$TMP_COMPONENTS" "$TMP_USAGE" "$TMP_TOKENS_JSON" "$TMP_ORPHAN_STORIES"' EXIT

ORPHAN_STORIES=0
for path in "${SCAN_PATHS[@]}" stories; do
  [[ ! -d "$path" ]] && continue
  while IFS= read -r story; do
    # Get all relative imports in the story. POSIX [[:space:]], not \s — BSD sed
    # (macOS) treats \s as a literal 's', so `s/from\s+.../` silently fails to strip
    # the `from '` prefix, leaving paths like `from '../X` that resolve to nothing →
    # every story falsely flagged orphan (seen in two Codex runs).
    imports=$(grep -oE "from[[:space:]]+['\"]\.[^'\"]+['\"]" "$story" 2>/dev/null \
      | sed -E "s/from[[:space:]]+['\"]//;s/['\"]\$//")
    while IFS= read -r imp; do
      [[ -z "$imp" ]] && continue
      # Resolve relative to story location
      story_dir=$(dirname "$story")
      resolved="$story_dir/${imp}"
      # Try with various extensions
      if [[ ! -f "$resolved" ]] \
        && [[ ! -f "$resolved.tsx" ]] \
        && [[ ! -f "$resolved.ts" ]] \
        && [[ ! -f "$resolved/index.tsx" ]] \
        && [[ ! -f "$resolved/index.ts" ]]; then
        printf '%s\t%s\n' "$story" "$imp" >> "$TMP_ORPHAN_STORIES"
        ORPHAN_STORIES=$((ORPHAN_STORIES + 1))
        break
      fi
    done <<< "$imports"
  done < <(find "$path" \( "${FIND_PRUNE[@]}" -false \) -prune -o \
    \( -name "*.stories.tsx" -o -name "*.stories.ts" \) -type f -print 2>/dev/null)
done

# ─── Write JSON output ────────────────────────────────────────────────────────
mkdir -p "$(dirname "$OUT_PATH")"

# Authoritative stories index — Storybook's OWN report. `storybook index` materializes index.json
# (id/title/importPath/tags) with NO dev server, NO full build, so the coverage reconcile in the
# python step below counts the stories Storybook ACTUALLY registers (respecting .storybook/main.ts
# globs; excluding broken / non-indexed *.stories.* the filesystem glob would wrongly count) instead
# of a basename guess. Best-effort: needs Storybook installed; the python step falls back to the
# source-scan heuristic when index.json is absent. Plain CLI → runs the same on Claude/Codex/Cursor.
# `storybook index` runs project code (the repo's own binary, .storybook/main.* and its presets), so it runs only on a
# project the person trusted (design-check.sh --trust) and never with SB_STATIC_ONLY=1.
_trusted=0
if [[ "${SB_STATIC_ONLY:-}" != 1 ]] && command -v node >/dev/null 2>&1; then
  for _p in "$SCRIPT_DIR/parse.mjs" "$SCRIPT_DIR/../../../shared/scripts/parse.mjs"; do
    [[ -f "$_p" ]] || continue
    node --input-type=module -e 'const { isTrusted } = await import(process.argv[1]); process.exit(isTrusted(".") ? 0 : 1)' "$(cd "$(dirname "$_p")" && pwd)/parse.mjs" >/dev/null 2>&1 && _trusted=1
    break
  done
fi
_sb_real=""; [[ -x node_modules/.bin/storybook ]] && _sb_real=$(realpath node_modules/.bin/storybook 2>/dev/null || true)
if [[ $_trusted == 1 && -f package.json ]] && grep -q '"storybook"' package.json 2>/dev/null \
   && [[ "$_sb_real" == "$(pwd -P)/node_modules/storybook/"* || "$_sb_real" == "$(pwd -P)/node_modules/.pnpm/storybook@"* ]]; then
  node_modules/.bin/storybook index -o "$(dirname "$OUT_PATH")/index.json" >/dev/null 2>&1 || true
fi

# Story coverage has ONE source: story-coverage.mjs writes .storybook/coverage.json, and storyCoverage
# below is read from it, never computed a second way. Vendored beside this script, shared/scripts in
# the repo. Without node (or with SB_STORY_COVERAGE=off, which the fallback's own tests use) the
# python step keeps its source-scan estimate and says so in `source`. Every scan path is an app root, so a
# root-layout app (I29: next16's app, components, lib) gets its rows.
if [[ "${SB_STORY_COVERAGE:-on}" != off ]] && command -v node >/dev/null 2>&1; then
  _apps=(); for _p in "${SCAN_PATHS[@]}"; do _apps+=(--app "$_p"); done
  for _cov in "$SCRIPT_DIR/story-coverage.mjs" "$SCRIPT_DIR/../../../shared/scripts/story-coverage.mjs"; do
    if [[ -f "$_cov" ]]; then node "$_cov" "${_apps[@]}" . >/dev/null 2>&1 || true; break; fi
  done
fi

NOW=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
USER_NAME=$(whoami)

# The icon layer: one shared scan, written once here, read by
# sb-health's icon-consistency step, the usage graph and the Design Panel. Vendored beside this script
# in an export, shared/scripts in the repo. No node or no icon package: an empty block, not an error.
ICON_USAGE=""
for cand in "$SCRIPT_DIR/icon-usage.mjs" "$SCRIPT_DIR/../../../shared/scripts/icon-usage.mjs"; do
  [[ -f "$cand" ]] && { ICON_USAGE="$cand"; break; }
done
# A file, not the environment: 6000 sites (1.6 MB) gave "Argument list too long" and no inventory.
TMP_ICONS=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
trap 'rm -f "$TMP_PROFILE" "$TMP_COMPONENTS" "$TMP_USAGE" "$TMP_TOKENS_JSON" "$TMP_ORPHAN_STORIES" "$TMP_ICONS"' EXIT
if [[ -n "$ICON_USAGE" ]] && command -v node >/dev/null 2>&1; then
  node "$ICON_USAGE" . --json > "$TMP_ICONS" 2>/dev/null || true
fi
export SBW_ICONS_FILE="$TMP_ICONS"

# Unused exports, types and packages come from the project's own Knip (unused-code.mjs).
# It runs only for a trusted project that has Knip; any other run writes tool: null with the reason. --quick skips it.
# SBW_WITH_KNIP=1 (sbw-audit --with-knip) lets it run a pinned Knip through npx when the project has none.
TMP_UNUSED=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
trap 'rm -f "$TMP_PROFILE" "$TMP_COMPONENTS" "$TMP_USAGE" "$TMP_TOKENS_JSON" "$TMP_ORPHAN_STORIES" "$TMP_ICONS" "$TMP_UNUSED"' EXIT
_unused="$_here/unused-code.mjs"; [[ -f "$_unused" ]] || _unused="$_here/../../../shared/scripts/unused-code.mjs"
if $QUICK; then echo '{"tool": null, "reason": "skipped by --quick"}' > "$TMP_UNUSED"
else
  # (O1904) on a crash the reason keeps node's error line (else stderr's last line), one line, 300 chars, home as ~
  _unused_err=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
  if ! node "$_unused" . ${SBW_WITH_KNIP:+--with-knip} > "$TMP_UNUSED" 2> "$_unused_err"; then
    _why=$(grep -m1 -E '^[A-Za-z]*Error' "$_unused_err" || grep -vE '^(Node\.js v[0-9]|[[:space:]]*$)' "$_unused_err" | tail -1)
    python3 -I -c 'import json, sys; w, h = sys.argv[1], sys.argv[2]; w = w.replace(h, "~") if len(h) > 1 else w; print(json.dumps({"tool": None, "reason": "unused-code.mjs failed: " + (w.strip()[:300] or "it printed no error")}))' "$_why" "${HOME:-}" > "$TMP_UNUSED"
  fi
  rm -f "${_unused_err:?}"
fi
# Contrast pairs from token-usage.py, scored by contrast-run.mjs: WCAG 2 and
# APCA run only with SBW_WITH_CONTRAST=1 (sbw-audit --with-contrast, a pinned colorjs.io through npx); else tool: null.
TMP_CONTRAST=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
trap 'rm -f "$TMP_PROFILE" "$TMP_COMPONENTS" "$TMP_USAGE" "$TMP_TOKENS_JSON" "$TMP_ORPHAN_STORIES" "$TMP_ICONS" "$TMP_UNUSED" "$TMP_CONTRAST"' EXIT
_contrast="$_here/contrast-run.mjs"; [[ -f "$_contrast" ]] || _contrast="$_here/../../../shared/scripts/contrast-run.mjs"
if $QUICK; then echo '{"tool": null, "reason": "skipped by --quick", "records": []}' > "$TMP_CONTRAST"
else node "$_contrast" "$TMP_TOKENS_JSON" ${SBW_WITH_CONTRAST:+--with-contrast} > "$TMP_CONTRAST" 2>/dev/null || echo '{"tool": null, "reason": "contrast-run.mjs did not run", "records": []}' > "$TMP_CONTRAST"; fi
SB_IMPORTERS="$([[ -n "$AST_IMPORTERS" ]] && echo ast || echo text)" SB_CONTRAST_JSON="$TMP_CONTRAST" SB_UNUSED_JSON="$TMP_UNUSED" SB_PROFILE_JSON="$TMP_PROFILE" SB_FILE_SCOPE="$FILE_SCOPE" python3 -I - "$OUT_PATH" "$NOW" "$USER_NAME" "$DOMINANT" "$MIXED" "$MIXED_REASON" \
  "$HAS_REACT" "$HAS_VITE" "$HAS_TAILWIND_V4" "$HAS_TAILWIND_V3" "$HAS_SHADCN" \
  "$HAS_RADIX" "$HAS_BASEUI" "$HAS_R3F" \
  "$SOURCE_TW4_COUNT" "$SOURCE_SHADCN_COUNT" "$SOURCE_DTCG_COUNT" "$SOURCE_CSSVARS_COUNT" \
  "$TOTAL_COMPONENT_FILES" "$REAL_COUNT" "$DEAD_COUNT" \
  "$TOTAL_TOKENS" "$USED_TOKENS" "$ORPHAN_TOKENS" "$ORPHAN_STORIES" \
  "$TMP_USAGE" "$TMP_TOKENS_JSON" "$TMP_ORPHAN_STORIES" <<'PYEOF'
import json, sys, os, re, glob, subprocess, tempfile

(out_path, now, user, dominant, mixed_str, mixed_reason,
 has_react, has_vite, has_tw4, has_tw3, has_shadcn, has_radix, has_baseui, has_r3f,
 tw4_n, shadcn_n, dtcg_n, cssvars_n,
 total_comp, real_n, dead_n,
 total_tok, used_tok, orphan_tok, orphan_stories,
 usage_path, tokens_json_path, orphan_stories_path) = sys.argv[1:]

def b(s):
    return s == "true"

# kind_of (which bucket) and scope_of (may a layer judge it as app code) live in file_scope.py, shared by every layer.
sys.path.insert(0, os.path.dirname(os.environ["SB_FILE_SCOPE"]))
from file_scope import kind_of, scope_of, git_state
import file_scope
has_pkg = os.path.exists("package.json")
has_astro = has_pkg and bool(re.search(r'"astro"\s*:', file_scope.read_safe("package.json", ".")))
_prof = json.load(open(os.environ["SB_PROFILE_JSON"]))
profile, profile_limits = _prof["profile"], _prof["limits"]

# scaffold/support = not app code; vendor = installed library primitives (shadcn ui/);
# module = non-component source (types/helpers/hooks/utils/api). All are excluded from the
# real/dead *domain-component* headline + the real[] "most imported" list so that view is the
# user's OWN components used in prod — not shadcn primitives, the SB starter, test helpers,
# or types/helpers. Each is still reported in its own byKind bucket.
SUPPORTY = {"scaffold", "support"}
NON_DOMAIN = {"scaffold", "support", "vendor", "module"}

# Read dead/real component map
dead, real, runner_dead = [], [], []
try:
    with open(usage_path) as f:
        for line in f:
            parts = line.rstrip().split('\t')
            if len(parts) < 3: continue
            file, status, importers = parts
            scope = scope_of(file, profile)
            # a story (*.story.*, a main.* glob, a __stories__/ file) or a workbench file is not a part of the app at all;
            # the dead ones are listed apart (runnerDead), so the unused fact can count what it leaves out
            if scope in ("story", "workbench"):
                if status == "dead": runner_dead.append({"file": file, "scope": scope})
                continue
            entry = {"file": file, "kind": kind_of(file), "scope": scope,
                     "importers": int(importers) if importers.isdigit() else 0}
            # the framework loads a mounted file with no import (Next page/layout, an Inertia page or SSR entry): never dead
            if status == "dead" and scope != "mounted":
                dead.append(entry)
            else:
                real.append(entry)
except FileNotFoundError:
    pass

# ─── Scan guard ───────────────────────────────────────────────────────────────
# The component scan must never count installed packages or build output. The find/grep prunes in the
# bash half are the fix for that; this is the tripwire that stops the fix regressing silently. A path
# under one of these segments means the walk escaped its scope, so every count below it is wrong —
# abort instead of writing a file that reads authoritative. Checked against path SEGMENTS, not
# substrings, so a legitimate `src/distribution/` or `src/rebuild/` is not caught.
EXCLUDED_SEGMENTS = {"node_modules", "dist", "build", "storybook-static",
                     ".next", "coverage", ".git", ".turbo", "sb-shared"}
_leaked = [e["file"] for e in real + dead
           if EXCLUDED_SEGMENTS.intersection(e["file"].split("/"))]
if _leaked:
    print("ERROR: the component scan counted %d path(s) under %s."
          % (len(_leaked), "/".join(sorted(EXCLUDED_SEGMENTS))), file=sys.stderr)
    for _p in _leaked[:5]:
        print("         %s" % _p, file=sys.stderr)
    if len(_leaked) > 5:
        print("         … and %d more" % (len(_leaked) - 5), file=sys.stderr)
    print("       Installed packages and build output are not app code, so the real/dead counts,"
          "\n       the slop warning and the story coverage would all be wrong. %s NOT written."
          "\n       This is a bug in inventory-project.sh — the scan escaped its prune list."
          % out_path, file=sys.stderr)
    sys.exit(3)


def by_kind(entries):
    out = {"component": 0, "page": 0, "app": 0, "scaffold": 0, "support": 0, "vendor": 0, "module": 0}
    for e in entries:
        out[e["kind"]] = out.get(e["kind"], 0) + 1
    return out
real_by_kind = by_kind(real)
dead_by_kind = by_kind(dead)

# Story coverage — which real OWN components (kind 'component') already have a story vs. need one.
# Covered = a co-located <name>.stories.* exists, OR some *.stories.* imports the component file.
# (Own components only — vendored ui/ primitives + dead/slop are excluded, per the audit's real-vs-slop split.)
# A story file is a file of scope `story` (file_scope.py: *.stories.*, *.story.*, a main.* glob), so grafana's
# *.story.tsx files count; a `*.stories.*` glob alone gave storyFiles 0 there while 109 parts were covered.
# Stories under .storybook/ (.storybook/stories, where next16 and astro6 keep all of theirs) are scope `story` when
# the project's main.* globs name them (file_scope.py); the rest of .storybook/ is `workbench`.
def _is_story_file(f):
    return scope_of(f, profile) == "story"
def _story_walk(top):
    """Files under top as glob's ** listed them (no dot names), with no folder link followed and no link, device or
    oversized file kept: a link loop or a link to / or /dev/zero hung the stage."""
    if not file_scope._dir_in(".", top): return
    for d, dirs, names in os.walk(top):
        dirs[:] = [x for x in dirs if not x.startswith(".")]
        for n in names:
            if n.endswith((".tsx", ".jsx", ".mjs", ".js", ".ts")) and not n.startswith(".") and file_scope.readable(os.path.join(d, n), "."):
                yield os.path.join(d, n)
_story_files = sorted({os.path.normpath(f) for _rd in {"src", "stories", ".storybook/stories", "app", "components", *profile["scanRoots"]}
                       for f in _story_walk(_rd)
                       if not EXCLUDED_SEGMENTS.intersection(f.split("/")) and _is_story_file(f)})
# A story counts as coverage only when it is LIVE (I38). An archived story (`Archive/…` title, an
# `archive` folder, tag `archived` or `deprecated`) documents a component the catalog has retired, and an
# Explore story (`Explore/…` title, tag `explore`) is a sandbox for a design that has not shipped. On
# a Rails + Inertia app all 223 own components were "covered" while only 195 had a live story, and withStory (222) read
# above real (216). Both kinds still count in storyFiles; neither is coverage.
_NON_LIVE_TAGS = {"explore", "archived", "deprecated"}
_NON_LIVE_ROOTS = {"archive", "explore"}
_TITLE_RE = re.compile(r"""\btitle\s*:\s*['"`]([^'"`]+)['"`]""")
_TAGS_RE = re.compile(r"\btags\s*:\s*\[([^\]]*)\]")
def _live_title(title):
    return (title or "").split("/", 1)[0].strip().lower() not in _NON_LIVE_ROOTS
def _live_tags(tags):
    return not _NON_LIVE_TAGS.intersection(t.lower() for t in (tags or []))
def _in_archive_dir(path):
    return "archive" in (seg.lower() for seg in os.path.normpath(path).split(os.sep)[:-1])
def _live_story_file(path):
    if _in_archive_dir(path): return False
    text = file_scope.read_safe(path, ".")
    # The meta comes first in a CSF file, so the first title and the first tags list are the meta's.
    m = _TITLE_RE.search(text)
    if m and not _live_title(m.group(1)): return False
    t = _TAGS_RE.search(text)
    return not (t and not _live_tags(re.findall(r"""['"]([^'"]+)['"]""", t.group(1))))
_all_story_files = _story_files
_story_files = [f for f in _all_story_files if _live_story_file(f)]
def _slug(s):
    return "".join(ch for ch in s.lower() if ch.isalnum())
def _stem(f):
    return os.path.splitext(os.path.normpath(f))[0]

# A story belongs to the component it SITS BESIDE or the one it IMPORTS — never to one that merely
# shares a basename. Matching by basename alone credited a story to a different component, and it
# fired on exactly the clean-app case: every `storybook init` ships src/stories/Button.tsx plus
# Button.stories.ts, so writing the most likely first component, src/components/Button.tsx, read as
# "1/1 own components have a story Storybook registers" while that component had no story at all
# . The counts could even come out right while the identities were wrong: in the fixture
# the honest pair is Card + Badge and the old code answered Card + Button.
#
# Co-location is (directory, slug) — same folder, same name. The slug squashes case and hyphens,
# because component files are kebab-case (context-selector.tsx) and story files PascalCase.
_colocated_keys = {(os.path.dirname(os.path.normpath(_sf)), _slug(re.split(r"\.(?:stories|story)\.", os.path.basename(_sf))[0]))
                   for _sf in _story_files}

# What a story REFERS TO, resolved rather than guessed. A relative specifier resolves against the
# story's own directory, so `./Button` in src/stories cannot reach src/components. A specifier that
# goes through an alias (`@/components/Button`) cannot be resolved without the project's tsconfig, so
# its path after the alias root is kept as a TAIL and matched against the end of a component's path —
# precise enough to tell two Buttons in different folders apart, which is the whole defect. A bare
# package specifier (`react`) is neither and is dropped.
_EXTS = (".tsx", ".ts", ".jsx", ".js", ".mjs")
_SPEC_RE = re.compile(r"""(?:from|import|require\()\s*['"]([^'"]+)['"]""")
def _refs_of(story_path):
    # an index.json importPath is the repo's own string: a path outside the project or to a device is not read
    text = file_scope.read_safe(story_path, ".")
    exact, tails = set(), set()
    for _spec in _SPEC_RE.findall(text):
        if _spec.startswith("."):
            exact.add(_stem(os.path.join(os.path.dirname(story_path), _spec)))
        elif "/" in _spec:
            tails.add(_stem(_spec.split("/", 1)[1]))
    return exact, tails
def _refs_over(story_paths):
    exact, tails = set(), set()
    for _sf in story_paths:
        e, t = _refs_of(_sf)
        exact |= e; tails |= t
    return exact, tails
_ref_exact, _ref_tails = _refs_over(_story_files)

def _colocated(entry):
    f = os.path.normpath(entry["file"])
    return (os.path.dirname(f), _slug(os.path.splitext(os.path.basename(f))[0])) in _colocated_keys
def _referenced(entry, exact, tails):
    stem = _stem(entry["file"])
    return stem in exact or any(stem == t or stem.endswith("/" + t) for t in tails)
# Two signals, kept separate. Co-located (a <name>.stories.* beside the component) is the HARD count.
# Import-reference is a LOOSE upper bound: it counts a component as "covered" whenever ANY story
# imports it — including imports purely to mock or compose it (e.g. MemberDialog.stories.tsx
# importing member-form), which gives the component no story of its own. Surface both so a consumer
# can tell the spread instead of trusting an inflated single number.
def _has_story(entry):
    return _colocated(entry) or _referenced(entry, _ref_exact, _ref_tails)
# Story coverage is a DIFFERENT axis from app usage, and conflating them made "100%" unreachable.
# A story is not a use: a component imported only by its own story stays in dead[] for the slop
# view, exactly as before. But the catalogue exists to give a person and an agent context on every
# component this project owns, so the DENOMINATOR is real + dead — otherwise authoring a component
# with a story could never move coverage, because writing the story took it out of the count (I18).
# Vendor and support are still excluded: nobody owes a story to someone else's package.
_own = [e for e in (real + dead) if e["kind"] == "component"]
_own_real = [e for e in real if e["kind"] == "component"]
# The worklist order: base UI first, because every other part is built from it, then the most imported.
# One entry per file name, as before. The order comes before the cap, so a cap cannot drop the base UI.
def _worklist(entries):
    ordered = sorted(entries, key=lambda e: ("/ui/" not in e["file"], -e.get("importers", 0), e["file"]))
    seen, out = set(), []
    for e in ordered:
        name = os.path.splitext(os.path.basename(e["file"]))[0]
        if name not in seen:
            seen.add(name)
            out.append({"name": name, "file": e["file"], "importers": e.get("importers", 0)})
    return out
_needs_list = _worklist([e for e in _own if not _has_story(e)])
_needs = [w["name"] for w in _needs_list]
story_coverage = {
    "components": len(_own),          # THE DENOMINATOR: every component this project owns
    "real": len(_own_real),           # of those, imported by app code (unchanged meaning)
    "dead": len(_own) - len(_own_real),  # of those, imported by nothing but perhaps a story
    "storyFiles": len(set(os.path.normpath(_sf) for _sf in _all_story_files)),  # distinct files of scope story that exist
    "liveStoryFiles": len(set(os.path.normpath(_sf) for _sf in _story_files)),  # of those, not archived/deprecated/explore (I38)
    "withColocatedStory": sum(1 for e in _own if _colocated(e)),  # own components with their OWN story (hard count)
    "withStory": len(_own) - len(_needs),                      # loose upper bound: co-located OR mentioned by any LIVE story
    "realWithStory": sum(1 for e in _own_real if _has_story(e)),  # of `real`, with a live story: the share against real, never above it
    "needsCount": len(_needs),
    "needsStory": _needs[:50],
    "needsStoryFiles": _needs_list[:50],
    "source": "heuristic",                                     # upgraded to "storybook-index" below when index.json exists
}

# Reconcile against Storybook's OWN index (.storybook/index.json from `storybook index`) — the
# AUTHORITATIVE set of stories Storybook actually registers. index.json entries' importPath points at
# the STORY file, whose basename (Foo.stories.tsx → foo) maps to a component. When present this is the
# truth (respects main.ts globs, drops broken/un-indexed stories); needsStory recomputes against it.
# Heuristic fields stay for comparison. Absent (Storybook not installed / CLI didn't run) → heuristic.
_idx_path = os.path.join(os.path.dirname(out_path) or ".", "index.json")
try:
    _entries = file_scope._json(_idx_path, None, 1 << 28).get("entries") or {}   # a link to a device is not read
    _idx_list = _entries.values() if isinstance(_entries, dict) else _entries
    # The same two tests as the heuristic — beside it, or imported by it — restricted to the story
    # files Storybook actually indexed. Basename alone was what let src/stories/Button.stories.ts
    # claim src/components/Button.tsx on the AUTHORITATIVE field.
    _idx_list = list(_idx_list)
    # Live entries only (I38): Storybook carries the meta's title and tags on every story entry.
    _indexed_files = sorted({os.path.normpath(_e["importPath"])
                             for _e in _idx_list if _e.get("type") == "story" and _e.get("importPath")
                             and _live_title(_e.get("title")) and _live_tags(_e.get("tags"))
                             and not _in_archive_dir(_e["importPath"])})
    _indexed_keys = {(os.path.dirname(_f), _slug(re.split(r"\.(?:stories|story)\.", os.path.basename(_f))[0])) for _f in _indexed_files}
    _idx_exact, _idx_tails = _refs_over(_indexed_files)
    def _registered(entry):
        f = os.path.normpath(entry["file"])
        return ((os.path.dirname(f), _slug(os.path.splitext(os.path.basename(f))[0])) in _indexed_keys
                or _referenced(entry, _idx_exact, _idx_tails))
    _reg_list = _worklist([e for e in _own if not _registered(e)])
    _reg_needs = [w["name"] for w in _reg_list]
    story_coverage.update({
        "source": "storybook-index",
        "registeredStories": sum(1 for _e in _idx_list if _e.get("type") == "story"),
        "withRegisteredStory": sum(1 for e in _own if _registered(e)),  # AUTHORITATIVE coverage (live stories only)
        "realWithRegisteredStory": sum(1 for e in _own_real if _registered(e)),  # ≤ real by construction
        "needsCount": len(_reg_needs),
        "needsStory": _reg_needs[:50],
        "needsStoryFiles": _reg_list[:50],
    })
except Exception:
    pass  # no/invalid index.json → keep the source-scan heuristic above

# The one source (coverage.json, story-coverage.mjs) replaces both estimates above when it exists. Every
# field a consumer reads comes from its `components` kind, so the inventory, the panel and the wrappers
# print the same N of M; the other kinds (pages, layouts) stay in `summary`. The estimate's file counts
# are kept for reference only.
_cov_path = os.path.join(os.path.dirname(out_path) or ".", "coverage.json")
if os.environ.get("SB_STORY_COVERAGE", "on") != "off" and os.path.isfile(_cov_path):
    try:
        _cov = json.load(open(_cov_path))
        _s = _cov.get("summary", {}).get("components", {"files": 0, "covered": 0, "missing": 0, "allowlisted": 0, "exploration": 0, "unused": 0})
        _req = _s["files"] - _s["exploration"] - _s["unused"] - _s["allowlisted"]
        _missing = sorted(f for f, e in _cov.get("files", {}).items() if e.get("kind") == "components" and e.get("status") == "missing")
        # the same worklist order as the estimate (base UI first, then most imported), in the inventory's
        # own path spelling, so sb-stories' scaffolder reads one shape whichever source wrote it
        _by_path = {os.path.normpath(e["file"]): e for e in real + dead}
        _miss_list = _worklist([_by_path.get(os.path.normpath(f), {"file": f, "importers": 0}) for f in _missing])
        story_coverage = {
            "source": "coverage.json",
            "rule": _cov.get("rule"),
            "summary": _cov.get("summary", {}),
            "required": _req, "covered": _s["covered"], "missing": _s["missing"],
            "allowlisted": _s["allowlisted"], "exploration": _s["exploration"], "unused": _s["unused"],
            # the names older consumers read: the same two numbers, never a second count
            "components": _req, "real": _req,
            "withStory": _s["covered"], "withRegisteredStory": _s["covered"],
            "realWithStory": _s["covered"], "realWithRegisteredStory": _s["covered"],
            "needsCount": _s["missing"], "needsStory": [m["name"] for m in _miss_list][:50], "needsStoryFiles": _miss_list[:50],
            # coverage.json counts the story files of the whole project (adonis keeps its 125 in storybook/, outside
            # the scan root); the estimate walks the scan roots and the usual story folders only
            "storyFiles": _cov.get("storyFiles", story_coverage.get("storyFiles")), "liveStoryFiles": story_coverage.get("liveStoryFiles"),
            **({"registeredStories": story_coverage["registeredStories"]} if "registeredStories" in story_coverage else {}),
        }
    except (OSError, ValueError, KeyError, TypeError):
        pass  # unreadable coverage.json → the estimate above, labelled by its own `source`

# Domain components only — drop SB scaffold + test/factory support + vendor (shadcn ui/)
# from the headline real/dead counts and from the dead listing, so neither job.ts /
# src/stories/Page.tsx NOR src/components/ui/button.tsx read as the user's "real" or
# "dead app code". Recompute here rather than trust the raw bash tallies.
real_app  = [e for e in real if e["kind"] not in NON_DOMAIN]
dead_app  = [e for e in dead if e["kind"] not in NON_DOMAIN]
real_n    = str(len(real_app))
dead_n    = str(len(dead_app))
total_comp = str(len(real_app) + len(dead_app))
support_count = sum(real_by_kind[k] + dead_by_kind[k] for k in ("scaffold", "support"))
vendor_count  = real_by_kind["vendor"] + dead_by_kind["vendor"]
module_count  = real_by_kind["module"] + dead_by_kind["module"]

# Token usage map from the single-source scanner (token-usage.py): every declared `--*` token in `map`,
# and every used Tailwind-default type utility in `utilities` (not a token); each row has its category, used/orphan status, reference count, files consumed, and
# (for utilities) source:'tailwind-default'. Powers the Foundation "real usage" tables (Colors / Typography
# / Scales), the UsageExplorer typography lane, AND sb-health's unused-token findings (declared only —
# tailwind-default rows are never orphans, so they don't reach the health view).
orphan_token_list = []
token_map = []
utility_map = []  # used Tailwind default utilities: real usage, not tokens
unknown_utilities = []  # color classes whose token is not declared (they paint nothing) → sb-health
tailwind_read = None  # what token-usage.py read of the installed tailwindcss
primitive_reads = None  # palette-named tokens read outside the token files; None when the scanner gave none
token_files = None
try:
    tdata = json.load(open(tokens_json_path))
    unknown_utilities = tdata.get("unknownUtilities", [])
    tailwind_read = tdata.get("tailwind")
    primitive_reads = tdata.get("primitiveReads")
    token_files = tdata.get("summary", {}).get("tokenFiles")
    for r in tdata.get("tokens", []):
        row = {"token": r["token"], "category": r["category"],
               "status": r["status"], "count": r["count"], "files": r.get("files", []),
               "declaredIn": r.get("declaredIn")}
        if r.get("notJudged"): row["notJudged"] = r["notJudged"]   # why token-usage.py could not judge it
        # value + declarations (every light/dark declaration with file:line) feed the token editor;
        # mapsTo/usedBy carry the raw ↔ semantic link, declared or value-matched (mapsToInferred).
        for k in ("source", "aliasOf", "value", "mapsTo", "mapsToInferred", "usedBy", "declarations", "keys", "readBy"):
            if r.get(k):
                row[k] = r[k]
        if "paletteNamed" in r: row["paletteNamed"] = r["paletteNamed"]   # a colour token's name is a palette name; False is kept
        # Only a declared custom property is a token: a used Tailwind default (`font-bold`,
        # `leading-5`) has no `--` declaration, so it goes to `tokens.utilities`, never into the map.
        if r.get("source") == "tailwind-default" or not r["token"].startswith("--"):
            utility_map.append(row)
            continue
        token_map.append(row)
        if r["status"] == "orphan":
            orphan_token_list.append(r["token"])
except (FileNotFoundError, ValueError):
    pass
token_map.sort(key=lambda r: (r["category"], r["status"] == "used", r["token"]))
# A kit's theme declares its tokens in a package no rule reads (same rule as sb-health Q9). With kit-theme in
# tokenSource, a class may name a kit token: unknownUtilities is not measured. On kit-theme alone, "declared" is
# unknown too: orphanCount and orphan are not measured. In a list the project's own tokens are real: orphans stay.
_src = profile.get("tokenSource")
kit_alone = _src == "kit-theme"
kit_any = kit_alone or (isinstance(_src, list) and "kit-theme" in _src)
token_limits = []
try: _tsum = json.load(open(tokens_json_path)).get("summary", {})
except (OSError, ValueError): _tsum = {}
_not_tokens, _resets = _tsum.get("notTokenCount"), _tsum.get("notTokenResets") or 0
if _not_tokens:
    token_limits.append(f"tokens: {_not_tokens} custom properties are not counted as declared or used, so none is a design token: {_resets} are resets (initial, inherit, unset, revert, with or without !important) and {_not_tokens - _resets} are run-time names (a component sets the value from a variable).")
_scss = _tsum.get("scssDeclarationsNotRead")
if _scss:
    token_limits.append(f"tokens declared in .scss are measured in part: at least {_scss['tokens']} custom properties in {_scss['files']} .scss file(s) are not read, since token-usage.py reads .scss as text with no Sass run and leaves out a value with a $variable or #{{}}, a declaration in @each, @for, @if or a mixin with parameters, and a mixin no read sheet includes; declared, used and orphan leave them out.")
if kit_any:
    token_limits.append("tokens.unknownUtilities is not measured: profile.tokenSource includes kit-theme, and the kit package that declares its tokens is not read, so a class may name a token the kit declares.")
if kit_alone:
    token_limits.append("tokens.orphanCount and tokens.orphan are not measured: profile.tokenSource is kit-theme, and the kit package that declares the tokens is not read.")
utility_map.sort(key=lambda r: (r["category"], r["token"]))

# Read orphan stories
orphan_story_list = []
try:
    with open(orphan_stories_path) as f:
        for line in f:
            parts = line.rstrip().split('\t')
            if len(parts) < 2: continue
            orphan_story_list.append({"story": parts[0], "missing_import": parts[1]})
except FileNotFoundError:
    pass

# Which code this report measured. No git, or no commit yet: None.
# `dirty` leaves .storybook/ out, because the reports themselves are written there.
commit, dirty, git_limits = git_state(".")
# A dead component that a story still imports is a different case from one nothing imports.
for _e in dead:
    if _has_story(_e): _e["usedBy"] = "stories"
try: unused = json.load(open(os.environ["SB_UNUSED_JSON"]))
except (KeyError, OSError, ValueError): unused = {"tool": None, "reason": "unused-code.mjs gave no report"}
try: contrast = json.load(open(os.environ["SB_CONTRAST_JSON"]))
except (KeyError, OSError, ValueError): contrast = {"tool": None, "reason": "contrast-run.mjs gave no report", "records": []}
inventory = {
    "generatedAt":  now,
    "ranBy":        user,
    "commit":       commit,
    "dirty":        dirty,
    "limits": [
        "A component that only a story imports counts as dead; its entry says usedBy: stories.",
    ] + ([] if unused.get("tool") else ["Unused exports, types and packages are not measured, only files that nothing imports: " + unused.get("reason", "no reason given") + "."])
      + unused.get("limits", []) + profile_limits + git_limits
      + ([] if has_pkg else ["libraries are not measured: there is no package.json."])
      + ([] if total_tok != "null" else ["tokens are not measured: token-usage.py gave no report."]) + token_limits,
    "profile": profile,
    # no package.json: a library flag is not measured (null), not "absent" (shadcn reads components.json, so it stays)
    "libraries": {k: (v if has_pkg or k == "shadcn" else None) for k, v in {
        "astro":      has_astro,
        "react":      b(has_react),
        "vite":       b(has_vite),
        "tailwindV4": b(has_tw4),
        "tailwindV3": b(has_tw3),
        "shadcn":     b(has_shadcn),
        "radix":      b(has_radix),
        "baseui":     b(has_baseui),
        "r3f":        b(has_r3f),
    }.items()},
    "designSystem": {
        "dominant": dominant,
        "mixed":    b(mixed_str),
        "mixedReason": mixed_reason if mixed_str == "true" else None,
        "tokenCounts": {
            "tailwind-v4": int(tw4_n),
            "shadcn":      int(shadcn_n),
            "dtcg":        int(dtcg_n),
            "css-vars":    int(cssvars_n),
        },
    },
    "components": {
        "totalFiles": int(total_comp),
        "realCount":  int(real_n),
        "deadCount":  int(dead_n),
        "supportCount": support_count,
        "vendorCount":  vendor_count,
        "moduleCount":  module_count,
        "byKind": {
            "components": {"real": real_by_kind["component"], "dead": dead_by_kind["component"]},
            "pages":      {"real": real_by_kind["page"],      "dead": dead_by_kind["page"]},
            "app":        {"real": real_by_kind["app"],       "dead": dead_by_kind["app"]},
            "scaffold":   {"real": real_by_kind["scaffold"],  "dead": dead_by_kind["scaffold"]},
            "support":    {"real": real_by_kind["support"],   "dead": dead_by_kind["support"]},
            "vendor":     {"real": real_by_kind["vendor"],    "dead": dead_by_kind["vendor"]},
            "module":     {"real": real_by_kind["module"],    "dead": dead_by_kind["module"]},
        },
        "real":       sorted(real_app, key=lambda e: -e["importers"])[:30],
        # every dead file: grades.mjs gives each one `unused` or `story-only`, and a list cut at 30 made it skip both
        # rules for the whole project (a client test app 175, documenso 106, mastodon 53 dead)
        "dead":       dead_app,
        # a dead file of kind module (src/utils/storybook/DashboardStoryCanvas.tsx on grafana-ui): out of the headline,
        # listed whole so a grade can still say "only a story imports it" (sb-health grades.mjs story-only, unused)
        "deadModules": [{"file": e["file"], **({"usedBy": e["usedBy"]} if e.get("usedBy") else {})} for e in dead if e["kind"] == "module"],
        "runnerDead": runner_dead,
        # how the importer counts behind dead were made: "ast" (parse.mjs resolved each import) or "text" (a name match)
        "importers": os.environ.get("SB_IMPORTERS") or None,
        "storyCoverage": story_coverage,
    },
    "unused": unused,
    "contrast": contrast,
    "tokens": {
        "totalDeclared": json.loads(total_tok),
        "usedCount":     json.loads(used_tok),
        "orphanCount":   None if kit_alone else json.loads(orphan_tok),
        "orphan":        None if kit_alone else orphan_token_list[:30],
        "map":           token_map,
        "utilities":     utility_map,
        "unknownUtilities": None if kit_any else unknown_utilities,
        # the installed tailwindcss theme token-usage.py read as text: file, version, key count, limits
        "tailwind":      tailwind_read,
        "primitiveReads": None if kit_any else primitive_reads,
        "tokenFiles":    None if kit_any else token_files,
    },
    # the icon layer, summarised: the sites themselves are the Design Panel's to read live
    # local: the app's own icon components (icon-usage.mjs scanLocalIcons); kept with no package, so {} means the scan did not run
    # others: each further icon package the app depends on
    "icons": (lambda d: {k: d.get(k) for k in ("package", "version", "files", "namespaces", "icons", "sizes", "strokes", "finding", "local", "others", "all_files")} if d.get("package") or d.get("local") else {})(
        (lambda t: json.loads(t) if t.strip().startswith("{") else {})(open(os.environ["SBW_ICONS_FILE"]).read())),
    # same file name in two places: a person decides which one is the part
    "sameName": sorted(
        [{"name": n, "files": sorted(fs)} for n, fs in
         {
             k: [e["file"] for e in real + dead if os.path.basename(e["file"]) == k and e["kind"] in ("component", "vendor")]
             for k in {os.path.basename(e["file"]) for e in real + dead if e["kind"] in ("component", "vendor")}
         }.items() if len(fs) > 1 and n not in ("index.tsx", "index.ts", "types.ts")],
        key=lambda d: d["name"]),
    "orphanStories": {
        "count": int(orphan_stories),
        "items": orphan_story_list[:30],
    },
}
# (O1933) with no UI stack the audit reads (profile.unreadStack: an Angular or lit app), a .ts file with an export is no
# part it can judge, and an import graph is no proof of use (a template names a part by its selector): the counts and the
# dead list are not measured, so no part is listed as unused
if profile.get("unreadStack"):
    _c = inventory["components"]
    _c.update({"totalFiles": None, "realCount": None, "deadCount": None, "real": [], "dead": None, "deadModules": [], "runnerDead": []})
    inventory["limits"].append("A component count is not measured: the project depends on %s and on no UI stack the audit reads, so "
                               "components.totalFiles, realCount and deadCount are null and no part is listed as dead." % " and ".join(profile["unreadStack"]))

# Atomic write: temp file in the same dir → os.replace, so an interrupted run never leaves
# a half-written JSON (the resume protocol depends on "a file that exists is complete").
_d = os.path.dirname(out_path) or '.'
_fd, _tmp = tempfile.mkstemp(dir=_d, suffix='.tmp')
with os.fdopen(_fd, 'w') as o:
    json.dump(inventory, o, indent=2)
os.replace(_tmp, out_path)

print()
print(f"✓ Wrote {out_path}")
print()
print(f"━━ Project inventory summary ━━")
print(f"  Stack:       {'Astro=✓  ' if has_astro else ''}React={'✓' if b(has_react) else '✗'}  Vite={'✓' if b(has_vite) else '✗'}  Tailwind v4={'✓' if b(has_tw4) else '✗'}  shadcn={'✓' if b(has_shadcn) else '✗'}  Radix={'✓' if b(has_radix) else '✗'}  R3F={'✓' if b(has_r3f) else '✗'}")
print(f"  Design sys:  dominant={dominant}   (TW4:{tw4_n} shadcn:{shadcn_n} DTCG:{dtcg_n} CSS-vars:{cssvars_n})")
if b(mixed_str):
    print(f"               ⚠ MIXED: {mixed_reason}")
print(f"  Components:  {real_n} real / {dead_n} dead (slop) / {total_comp} app code")
print(f"               └─ components/: {real_by_kind['component']} real, {dead_by_kind['component']} dead"
      f"   ·  pages/: {real_by_kind['page']} real"
      f"   ·  app: {real_by_kind['app']} real")
if support_count:
    print(f"               └─ excluded (not app code): {real_by_kind['scaffold']+dead_by_kind['scaffold']} SB-scaffold"
          f"   ·  {real_by_kind['support']+dead_by_kind['support']} test/factory support")
print(f"  Tokens:      {used_tok} used / {'not measured (kit-theme)' if kit_alone else orphan_tok} orphan / {total_tok} declared")
print(f"  Stories:     {orphan_stories} orphan stories (import missing components)")
if story_coverage.get("source") == "coverage.json":
    _sum = story_coverage["summary"]
    print("  Coverage:    " + ", ".join(f"{k} {v['covered']}/{v['files'] - v['exploration'] - v['unused'] - v['allowlisted']}" for k, v in sorted(_sum.items()))
          + f" have a production story · {story_coverage['needsCount']} components need one   [coverage.json — the one source]")
elif story_coverage.get("source") == "storybook-index":
    print(f"  Coverage:    {story_coverage['withRegisteredStory']}/{story_coverage['components']} own components have a story"
          f" Storybook registers ({story_coverage['registeredStories']} stories in index.json) · {story_coverage['realWithRegisteredStory']}/{story_coverage['real']} used ones"
          f" · {story_coverage['needsCount']} need one (archived/explore stories do not count)"
          f"   [authoritative — reconciled against storybook index]")
else:
    print(f"  Coverage:    {story_coverage['withColocatedStory']}/{story_coverage['components']} own components have their own story"
          f" ({story_coverage['liveStoryFiles']} of {story_coverage['storyFiles']} story files live) · ≤{story_coverage['withStory']} incl. import-mentions"
          f" · {story_coverage['realWithStory']}/{story_coverage['real']} used ones · {story_coverage['needsCount']} need one"
          f"   [heuristic — Storybook not indexed]")
PYEOF
PY_RC=$?
if [[ $PY_RC -ne 0 ]]; then
  echo "${RED}✗ inventory NOT written — the JSON step exited $PY_RC (see the error above).${RESET}" >&2
  exit "$PY_RC"
fi

# Exit codes
# The printed own-part counts, not the raw tally that also holds modules and vendor files. A share as well as a
# count: 13 dead of 303 is 4% and is not slop, and 19 of 47 is. limit: 20% is a judgement; move it if a real app disagrees.
DEAD_HEAVY=false
read -r OWN_DEAD OWN_TOTAL < <(python3 -I -c 'import json,sys; c=json.load(open(sys.argv[1]))["components"]; print(c["deadCount"] or 0, (c["realCount"] or 0)+(c["deadCount"] or 0))' "$OUT_PATH")
[[ "${OWN_DEAD:-0}" -gt 10 && $(( ${OWN_DEAD:-0} * 5 )) -ge "${OWN_TOTAL:-0}" ]] && DEAD_HEAVY=true
if $MIXED || $DEAD_HEAVY; then
  echo
  echo "${YELLOW}⚠ Significant slop detected. Review .storybook/project-inventory.json before authoring stories.${RESET}"
  exit 1
fi
exit 0
