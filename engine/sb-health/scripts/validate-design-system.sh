#!/usr/bin/env bash
# validate-design-system.sh — comprehensive design-system health check.
#
# Pairs with the DesignSystemHealth wrapper. Writes findings to
# .storybook/design-system-health.json. The wrapper reads + renders it.
#
# Checks (deterministic by default; stylelint + LLM sub-agent are optional):
#   1. raw-color       — hex/rgba/hsl literals in component source (should use tokens)
#      palette-class   — Tailwind palette steps such as bg-red-500 (warning, built-in rules only)
#   2. raw-spacing     — numeric spacing/radius literals in component source (marginTop: 13) — the
#                        number half of sb-explore's criterion 4; warning only
#   3. undefined-token — components reference var(--foo) where --foo isn't declared, or use a color
#                        utility (text-foo) whose --color-foo isn't declared [reads inventory JSON]
#   4. scale-gap       — spacing scale has unexpected jumps (sorts numeric values, flags >2x gaps)
#   5. unused-token    — declared in :root or @theme but never referenced
#   6. design-md       — DESIGN.md colors cross-checked against code tokens (the brief can drift/lie)
#   7. property-token  — (opt-in) valid token used on the WRONG property family, per a designer-owned
#                        design-system/lint/colors.json — e.g. a container token used as text color
#   8. stylelint       — runs stylelint if config + binary present
#   9. semantic        — emits a sub-agent prompt for LLM to check naming drift / inconsistency
#  10. icon-consistency — the icon package's size and stroke drift, with no declared wrapper as
#                        context (warning at 10+ files and drift; info otherwise) [shared icon-usage.mjs]
#
# Usage:
#   validate-design-system.sh                  # all checks, write JSON
#   validate-design-system.sh --no-stylelint   # skip stylelint
#   validate-design-system.sh --quick          # only checks 1-4 (no stylelint, no sub-agent prompt)
#   validate-design-system.sh --emit-prompt    # ALSO print the sub-agent prompt for the agent to dispatch
#   validate-design-system.sh --files a.tsx b.css --out x.json
#                                              # only the source rules, on these files. What is declared
#                                              # still comes from the whole project.
#
# Exit codes:
#   0   findings written; severity-mixed
#   1   one or more `error` findings present (useful for CI gating)
#   2   bad invocation

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

QUICK=false
NO_STYLELINT=false
EMIT_PROMPT=false
FILES_MODE=false
# SBW_REPORTS: the folder for the stage reports (default .storybook). The audit points it at its run folder, so it writes
# nothing into the client's .storybook/.
OUT_PATH="${SBW_REPORTS:-.storybook}/design-system-health.json"
SCAN_PATHS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --quick)         QUICK=true; shift ;;
    --no-stylelint)  NO_STYLELINT=true; shift ;;
    --emit-prompt)   EMIT_PROMPT=true; shift ;;
    --files)         FILES_MODE=true; shift ;;
    --out)           OUT_PATH="$2"; shift 2 ;;
    -h|--help)       sed -n '2,25p' "$0"; exit 0 ;;
    # a flag taken as a scan path scans nothing and reads as clean (S10)
    -*)              echo "validate-design-system: unknown flag $1" >&2; exit 2 ;;
    *)               SCAN_PATHS+=("$1"); shift ;;
  esac
done

# What a file is (app, mounted, story, test, scaffold, workbench) and the default roots: the one rule every layer
# reads. Beside this script in an export, shared/scripts in the tree.
FILE_SCOPE=""
for cand in "$SCRIPT_DIR/file_scope.py" "$SCRIPT_DIR/../../../shared/scripts/file_scope.py"; do [[ -f "$cand" ]] && { FILE_SCOPE="$cand"; break; }; done
# Tailwind 4's default keys and colour families, read as text from the installed tailwindcss.
TW_DEFAULTS=""
for cand in "$SCRIPT_DIR/tailwind_defaults.py" "$SCRIPT_DIR/../../../shared/scripts/tailwind_defaults.py"; do [[ -f "$cand" ]] && { TW_DEFAULTS="$cand"; break; }; done
# The project's roots are the profile's scanRoots: the inventory's when it wrote one, else detected the same way.
# (O1981) a scan root from the profile is the scanned repo's data: keep it only when it is a folder inside the project that
# cannot read as a flag (no leading -, no .. segment, no whitespace or control character). Roots arrive NUL-separated.
_root_ok() {
  local r="$1" real top
  [[ -n "$r" && "$r" != -* && "$r" != /* && "/$r/" != */../* && "$r" != *[[:space:][:cntrl:]]* && -d "$r" ]] || { echo "WARN: scan root ignored (not a folder inside the project): $(printf %q "$r")" >&2; return 1; }
  real="$(cd -- "$r" && pwd -P)" && top="$(pwd -P)" && [[ "$real" == "$top" || "$real" == "$top"/* ]] || { echo "WARN: scan root ignored (outside the project): $(printf %q "$r")" >&2; return 1; }
}
PROJECT_PATHS=()
if [[ -n "$FILE_SCOPE" ]]; then
  while IFS= read -r -d '' _r; do _root_ok "$_r" && PROJECT_PATHS+=("$_r"); done < <(python3 -I -c \
    'import sys; sys.path.insert(0, sys.argv[1]); import file_scope; sys.stdout.write("".join(r + "\0" for r in file_scope.stored_profile(".")[0]["scanRoots"]))' \
    "$(dirname "$FILE_SCOPE")")
fi
if [[ ${#SCAN_PATHS[@]} -eq 0 ]]; then
  SCAN_PATHS=(${PROJECT_PATHS[@]+"${PROJECT_PATHS[@]}"})
fi
# (O1949) no scan root: every rule below reads "${SCAN_PATHS[@]}", which bash 3.2 with `set -u` calls unbound, and a
# grep -r with no path reads stdin. Stop here and say so, the way the inventory and usage stages do.
if [[ ${#SCAN_PATHS[@]} -eq 0 ]]; then
  echo "ERROR: no scan root: profile.scanRoots is empty (file_scope.py), so no design-system rule is measured. Pass the scan paths." >&2
  exit 2
fi
# Where the tokens are declared: the whole project in --files mode, or a check of one file would call
# every token undeclared.
if $FILES_MODE && [[ ${#PROJECT_PATHS[@]} -gt 0 ]]; then
  DECLARE_PATHS=("${PROJECT_PATHS[@]}")
else
  DECLARE_PATHS=(${SCAN_PATHS[@]+"${SCAN_PATHS[@]}"})
fi
# a CSS file imports tailwindcss: only then does a missing install change what a rule reads
TW_IMPORTED=false
grep -D skip -rqsE --exclude-dir={node_modules,dist,build,.git} --include="*.css" "@import[[:space:]]+(url\()?[\"']tailwindcss" ${DECLARE_PATHS[@]+"${DECLARE_PATHS[@]}"} 2>/dev/null && TW_IMPORTED=true

# Directories that are never design-system source. The DEFAULT paths (src, app/frontend) never contain
# them, but `validate-design-system.sh .` is an obvious thing to type and it is what inflates a report:
# measured on the demo, `.` gave 24955 findings where the default gave 423 — 48% of them from
# node_modules, dist/, storybook-static/ and build/, and storybook-static/ is in that repo's .gitignore.
#
# Belt AND braces. The reason USED to be stated as "under ugrep these flags are ignored", and that is
# wrong — measured under ugrep 7.8.4 and BSD grep 2.6.0, `--exclude-dir` and `--include` both work in
# every placement EXCEPT after a bare `--`, where POSIX end-of-options makes them operands rather than
# flags (LOG O603). So the flag is reliable and the path filter is not redundant for the reason given:
# it is defence against that one ordering mistake coming back, which happened once in this bundle and
# is now caught statically by `evals/scripts/test-all-scripts.sh`. Keep both. `find` gets a real -prune.
# sb-shared is the plugin's own source, rsynced into a project by shared/addons/sb-tokens/scripts/
# test-stories.sh so vitest can reach the addon's stories. It is vendored TOOLING sitting inside the
# project, the same shape as node_modules, and scanning it drowns the report in the plugin's own
# code: measured on the clean harness app, 927 of 934 findings came from it and SEVEN from the app
# (the run recorded in 4b564593, whose subject reads "934 to 7"; the comment first said SIX, which
# does not add up, and the pair is not re-derivable now because this count also reads
# project-inventory.json, whose numbers have moved since — O880).
# `coverage/` is a test report only at the top, as in file_scope.py: astro6 src/pages/admin/coverage/ is a page.
EXCLUDE_DIRS=(node_modules dist build storybook-static .next .git .turbo sb-shared)
# the dots are escaped: unescaped, `.next` in an alternation matches any character before "next", so a
# directory honestly named `xnext` would be dropped too
EXCLUDE_RE="/($(IFS='|'; echo "${EXCLUDE_DIRS[*]}" | sed 's/\./\\./g'))/|^(\./)?coverage/"
# Storybook's init tutorial (src/stories/Button.tsx, Header.tsx, Page.tsx) is not app code: straight
# after `storybook init` its demo components carry 4 raw hex literals, which exited 1 on a clean
# install over code the user never wrote. Same rule `inventory-project.sh` kind_of() uses to bucket
# these as "scaffold", so the two skills agree on what app code is. Folded into the story filters below.
SCAFFOLD_RE="/stories/"
# A filter flag placed AFTER a bare `--` is an operand, not a flag: POSIX end-of-options, and not a
# ugrep quirk — measured identically under ugrep 7.8.4 and BSD grep 2.6.0 (LOG O603). With placement
# the only variable: `grep -rl --include='*.tsx' -- '#ff0000' .` returns the .tsx alone, rc=0, while
# `grep -rl -- '#ff0000' . --include='*.tsx'` warns `--include=*.tsx: No such file or directory`,
# returns BOTH files and exits 2 — a warning these scripts send to /dev/null and an rc `|| true`
# swallows. Step 3 below was the one line in this bundle that had it. The extension filter on the
# RESULT stays as the second layer. Without it a source rule reads whatever holds a match — including the JSONs this
# bundle writes itself, which carry `var(--color-name)` in their own fix text and came back as
# undefined-token ERRORS against `.storybook/design-system-health.json` on the second `.` run (LOG O601).
# One regex per rule, naming the extensions that rule claims to read. The field is `file:line:content`,
# which is what `IFS=: read` already assumes, so a path holding a colon is out of scope here as well.
#  .svelte and .vue are read as .astro is: a <style> block plus a template, as text
SRC_RE_CODE='^[^:]*\.(tsx|ts|jsx|js|mjs|cjs|astro|svelte|vue):'
SRC_RE_CODE_CSS='^[^:]*\.(css|tsx|ts|jsx|js|mjs|cjs|astro|svelte|vue):'
GREP_EXCLUDES=()
for _d in "${EXCLUDE_DIRS[@]}"; do GREP_EXCLUDES+=("--exclude-dir=$_d"); done
# for `find`: ( -name node_modules -o -name dist … ) -prune -o
FIND_PRUNE=()
for _d in "${EXCLUDE_DIRS[@]}"; do FIND_PRUNE+=(-name "$_d" -o); done
FIND_PRUNE+=(-path ./coverage -o -path coverage -o)
unset _d

GREEN=$'\033[32m'; YELLOW=$'\033[33m'; RED=$'\033[31m'; CYAN=$'\033[36m'; DIM=$'\033[2m'; BOLD=$'\033[1m'; RESET=$'\033[0m'
if [[ ! -t 1 ]]; then GREEN=""; YELLOW=""; RED=""; CYAN=""; DIM=""; BOLD=""; RESET=""; fi

# A file that declares tokens keeps its literals: any path with "tokens" in it, and a plain module whose name
# ends in the word, in any case (designTokens.ts, S12). A .tsx with a capital is a component, and it is still read,
# as is TokensPanel or TokenSection, which is why this is not simply a match without case.
is_token_file() {
  local stem="${1##*/}"; stem="${stem%%.*}"
  [[ "$1" == *tokens* ]] && return 0
  case "$1" in *.tsx|*.jsx|*.astro|*.svelte|*.vue) return 1 ;; esac
  [[ "$stem" =~ (^|[a-z0-9_-])[Tt][Oo][Kk][Ee][Nn][Ss]$ ]]
}

# ─── findings accumulator (newline-separated JSON-friendly fields) ───────────────
TMP_FINDINGS=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
trap 'rm -f "$TMP_FINDINGS"' EXIT

# Emit a finding: kind | severity | file | line | message | fix | value and property, for a rule whose message
# does not hold them
emit() {
  local kind="$1" sev="$2" file="$3" line="$4" message="$5" fix="${6:-}" value="${7:-}" prop="${8:-}"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$kind" "$sev" "$file" "$line" "$message" "$fix" "$value" "$prop" >> "$TMP_FINDINGS"
}

# no_comments <ERE>: reads `file:line:content` rows, blanks the comment text of each line (a /* */ block over
# several lines, // to the end of a line, <!-- --> in .astro, .svelte and .vue), and keeps the rows that still match. A comment is
# prose, not a value: `/* top:12 + min-height:52 */` in a <style> or a TSX block comment wrote three findings.
# A quote opens a string to the end of its line, so `'src/**/*.ts'` opens no comment; a template literal is CSS in
# JS, so a /* */ in it is still a comment. limit: a regex literal holding `/*` opens one; a JS parser is the upgrade.
MASK_PY='
import re, sys
cache = {}
def masked(path):
    if path in cache: return cache[path]
    try: text = open(path, encoding="utf-8", errors="replace").read()
    except OSError: cache[path] = None; return None
    out, i, n, q = list(text), 0, len(text), None
    astro = path.endswith((".astro", ".svelte", ".vue"))
    def blank(a, b):
        for k in range(a, b):
            if out[k] != "\n": out[k] = " "
    while i < n:
        c, two = text[i], text[i:i + 2]
        if q in ("\x27", "\"") and (c == q or c == "\n"): q = None; i += 1; continue
        if q in ("\x27", "\""):
            i += 2 if c == "\\" else 1; continue
        if two == "/*" or (astro and text.startswith("<!--", i)):
            end = text.find("*/" if two == "/*" else "-->", i + 2)
            end = n if end < 0 else end + (2 if two == "/*" else 3)
            blank(i, end); i = end; continue
        if q == "`":
            if c == "`": q = None
            i += 2 if c == "\\" else 1; continue
        if not astro and two == "//" and (i == 0 or text[i - 1] != ":"):
            end = text.find("\n", i); end = n if end < 0 else end
            blank(i, end); i = end; continue
        if not astro and c in "\x27\"`": q = c
        i += 1
    cache[path] = "".join(out).split("\n")
    return cache[path]
for row in sys.stdin:
    f, ln, _ = row.rstrip("\n").split(":", 2)
    lines = masked(f)
    if lines is not None and ln.isdigit() and 0 < int(ln) <= len(lines): print("%s:%s:%s" % (f, ln, lines[int(ln) - 1]))
'
no_comments() { python3 -I -c "$MASK_PY" | grep -E -- "$1" || true; }

# ─── 0. source rules: @evilmartians/design-lint when the project has it ─────────
# Eleven AST rules for Tailwind v4, five of which have no equivalent here at all. Our own steps 1-3
# are regex over text: they cannot see a colour in a `style` prop, a named colour like `red`, an
# opacity modifier or a `dark:` branch. So when the project is wired for design-lint we run THAT and
# skip ours. Never both: two implementations of one rule is exactly the drift this stack keeps finding
# in other people's code. A project without it keeps the regex fallback, which says so in its findings.
# The oxlint → findings mapping lives in one module (shared/addons/sb-tokens/lint-source.mjs), which
# the dev server imports for its watch and this script shells out to. A second copy here would be the
# same drift this stack keeps finding in other people's code.
# Beside this script in an export, shared/addons in the repo (S9).
ADDON_DIR="$SCRIPT_DIR"
[[ -f "$SCRIPT_DIR/lint-source.mjs" ]] || ADDON_DIR="$(cd "$SCRIPT_DIR/../../../shared/addons/sb-tokens" 2>/dev/null && pwd)"
# an sb-setup export (R5): scripts/ beside addons/sb-tokens/
[[ -f "$ADDON_DIR/lint-source.mjs" ]] || { [[ -f "$SCRIPT_DIR/../addons/sb-tokens/lint-source.mjs" ]] && ADDON_DIR="$(cd "$SCRIPT_DIR/../addons/sb-tokens" && pwd)"; }
MAPPER="${SB_LINT_MAPPER:-$ADDON_DIR/lint-source.mjs}"
DESIGN_LINT=false
# grep only a config that is a regular file and no link: the repo can commit the other name as a link to /dev/zero,
# which grep reads forever
OX_CONFIGS=()
for _f in oxlint.config.ts oxlint.config.mts; do [[ -f "$_f" && ! -L "$_f" ]] && OX_CONFIGS+=("$_f"); done
if [[ ${#OX_CONFIGS[@]} -gt 0 ]] && grep -qs '@evilmartians/design-lint' "${OX_CONFIGS[@]}" 2>/dev/null; then
  DESIGN_LINT=true
fi

# design-check.sh sets this for a project nobody has trusted: oxlint would run the project's own config.
if $DESIGN_LINT && [[ "${SB_STATIC_ONLY:-}" == "1" ]]; then
  DESIGN_LINT=false
  emit "design-lint-skipped" "info" "" "" \
    "design-lint did not run: this check does not run a project's own config until the project is trusted. The built-in rules ran." \
    "Ask a person to run design-check.sh --trust in a terminal"
fi

if $DESIGN_LINT; then
  echo "${DIM}[1/9] source rules via @evilmartians/design-lint (oxlint)…${RESET}"
  DL_JSON=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
  # oxlint exits non-zero when it reports anything, which is not a failure of this step
  DL_ERR=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
  # oxlint reads no CSS, and handed only CSS it writes no report, which reads as a failed run
  DL_PATHS=()
  for _p in "${SCAN_PATHS[@]}"; do
    if ! $FILES_MODE || [[ "$_p" == *.tsx || "$_p" == *.ts || "$_p" == *.jsx || "$_p" == *.js ]]; then DL_PATHS+=("$_p"); fi
  done
  if [[ ${#DL_PATHS[@]} -gt 0 ]]; then
    # (rc scan) the project's own oxlint only: `npx --no-install` would also take one from a parent folder's
    # node_modules/.bin (another local user's /tmp/node_modules). Its real path must sit in this project's node_modules.
    _ox="" _nm="$(cd node_modules 2>/dev/null && pwd -P)"
    if [[ -n "$_nm" && -x node_modules/.bin/oxlint ]]; then
      _oxr="$(realpath node_modules/.bin/oxlint 2>/dev/null || true)"
      [[ -n "$_oxr" && "$_oxr" == "$_nm"/* ]] && _ox="$_oxr"
    fi
    if [[ -n "$_ox" ]]; then "$_ox" --format=json "${DL_PATHS[@]}" > "$DL_JSON" 2>"$DL_ERR" || true
    else echo "oxlint not found in this project's node_modules" > "$DL_ERR"; : > "$DL_JSON"; fi
  else
    echo '{"diagnostics":[]}' > "$DL_JSON"
  fi
  DL_COUNT=0
  # What does fail it: oxlint writes no JSON when its config will not load (a text error on stdout) or
  # when it is not installed (npx, on stderr). Before this the step reported 0 findings and exit 0, and
  # the regex steps stayed off, so a broken config removed the checks that worked.
  if ! python3 -I -c 'import json,sys; sys.exit(0 if "diagnostics" in json.load(open(sys.argv[1])) else 1)' "$DL_JSON" 2>/dev/null; then
    DL_WHY=$(cat "$DL_JSON" "$DL_ERR" | grep -m1 -E 'Error: |npm error|not found' | sed -E 's/^[[:space:]|]*//' | tr '\t' ' ')
    [[ -z "$DL_WHY" ]] && DL_WHY=$(cat "$DL_JSON" "$DL_ERR" | grep -m1 . | tr '\t' ' ')
    emit "design-lint-failed" "error" "" "" \
      "oxlint could not run, so design-lint checked nothing: ${DL_WHY:-no output}" \
      "Run npx --no-install oxlint src and fix what it prints. The built-in regex rules ran instead."
    DESIGN_LINT=false
    : > "$DL_JSON"
  fi
  rm -f "$DL_ERR"
  if [[ ! -f "$MAPPER" ]] || ! command -v node >/dev/null 2>&1; then
    emit "design-lint-missing" "warning" "" "" \
      "design-lint is configured but its findings could not be read: ${MAPPER##*/} or node is missing" \
      "Install node, or set SB_LINT_MAPPER to shared/addons/sb-tokens/lint-source.mjs"
  fi
  if [[ -s "$DL_JSON" ]]; then
    # \x1f, not a tab, for the reason spelled out in the contracts loop below: bash collapses a run
    # of tabs, and an oxlint diagnostic with no span writes an empty file AND an empty line
    while IFS=$'\x1f' read -r kind sev file line message; do
      [[ -z "$kind" ]] && continue
      [[ "/$file" =~ $SCAFFOLD_RE ]] && continue   # the same rule as the built-in checks, for a config with no ignore
      emit "$kind" "$sev" "$file" "$line" "$message" "See the design-lint rule guide"
      DL_COUNT=$((DL_COUNT + 1))
    done < <(node "$MAPPER" "$DL_JSON" 2>/dev/null)
  fi
  rm -f "$DL_JSON"
  $DESIGN_LINT && echo "${DIM}  ${DL_COUNT} findings from design-lint${RESET}" || echo "${YELLOW}  oxlint could not run: ${DL_WHY:-no output}${RESET}"
elif ! $FILES_MODE; then
  DL_MISSING=true
fi

# --with-design-lint (sbw-audit): the pinned design-lint, only when the client's
# own did not run (not wired, not installed, not trusted, or broken). design-lint-run.mjs refuses an untrusted project
# and a stack design-lint cannot read; its reason or what it did not measure goes to the report's limits (DL_META).
DL_TOOL=""; DL_META=""
if ! $DESIGN_LINT && ! $FILES_MODE && [[ -n "${SBW_WITH_DESIGN_LINT:-}" ]] && command -v node >/dev/null 2>&1; then
  DL_RUN="$SCRIPT_DIR/design-lint-run.mjs"; [[ -f "$DL_RUN" ]] || DL_RUN="$SCRIPT_DIR/../../../shared/scripts/design-lint-run.mjs"
  DL_META=$(mktemp "${TMPDIR:-/tmp}/sbw.XXXXXX")
  trap 'rm -f "$TMP_FINDINGS" "$DL_META"' EXIT
  echo "${DIM}[1/9] source rules via the pinned design-lint (--with-design-lint)…${RESET}"
  DL_COUNT=0
  while IFS=$'\x1f' read -r kind sev file line message; do
    [[ -z "$kind" ]] && continue
    [[ "/$file" =~ $SCAFFOLD_RE ]] && continue
    emit "$kind" "$sev" "$file" "$line" "$message" "See the design-lint rule guide"
    DL_COUNT=$((DL_COUNT + 1))
  done < <(node "$DL_RUN" . --with-design-lint --meta "$DL_META" -- ${SCAN_PATHS[@]+"${SCAN_PATHS[@]}"} 2>/dev/null)
  DL_TOOL=$(head -n1 "$DL_META" 2>/dev/null | cut -d$'\x1f' -f1); DL_CONFIG=$(head -n1 "$DL_META" 2>/dev/null | cut -d$'\x1f' -f2)
  if [[ -n "$DL_TOOL" ]]; then DESIGN_LINT=true; echo "${DIM}  ${DL_COUNT} findings from ${DL_TOOL}${RESET}"; else echo "${YELLOW}  $(sed -n 2p "$DL_META")${RESET}"; fi
fi
if ${DL_MISSING:-false} && [[ -z "$DL_TOOL" ]]; then
  emit "design-lint-missing" "info" "" "" \
    "source rules are running on the built-in regex fallback, which cannot see a colour in a style prop, a named colour, an opacity modifier or a dark: branch" \
    "npm i -D @evilmartians/design-lint oxlint @tailwindcss/node, run the Design Panel wire-lint.mjs (it needs a Tailwind v4 @theme sheet), then re-run"
fi

# ─── 1b. contracts: drift and coverage, when the project has any ───────────────
# A contract is the only artifact that says what a part is FOR, so these two checks are the only ones
# here that can catch an intent going stale. Skipped entirely when the project has no contracts, which
# is most of them. sb-contracts reads the frontmatter only; the body is theirs.
CONTRACTS_RAN=false
CONTRACTS="${SB_CONTRACTS_READER:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../sb-contracts/scripts" 2>/dev/null && pwd)/read-contracts.mjs}"
# an export vendors the readers beside this script (sb-setup, R5)
[[ -f "$CONTRACTS" || -n "${SB_CONTRACTS_READER:-}" ]] || CONTRACTS="$SCRIPT_DIR/read-contracts.mjs"
if ! $FILES_MODE && [[ -d design-system/components ]] && [[ -f "$CONTRACTS" ]] && command -v node >/dev/null 2>&1; then
  echo "${DIM}[1b/9] contracts: drift and coverage…${RESET}"
  C_COUNT=0
  # \x1f, not a tab: bash counts a tab as IFS whitespace and collapses two in a row, so a finding
  # with no line number would shift every later field left
  while IFS=$'\x1f' read -r kind sev file line message fix; do
    [[ -z "$kind" ]] && continue
    emit "$kind" "$sev" "$file" "$line" "$message" "$fix"
    C_COUNT=$((C_COUNT + 1))
  done < <(node "$CONTRACTS" . 2>/dev/null)
  echo "${DIM}  ${C_COUNT} contract findings${RESET}"
  CONTRACTS_RAN=true
fi

# The gap journal and escape hatches. Read-only for the project, and it runs without contracts too:
# a muted design rule does not need a contract to be a muted design rule.
GAPS_READER="$(dirname "$CONTRACTS")/read-gaps.mjs"
if [[ -f "$GAPS_READER" ]] && command -v node >/dev/null 2>&1; then
  G_COUNT=0
  while IFS=$'\x1f' read -r kind sev file line message fix; do
    [[ -z "$kind" ]] && continue
    emit "$kind" "$sev" "$file" "$line" "$message" "$fix"
    G_COUNT=$((G_COUNT + 1))
  done < <(node "$GAPS_READER" . 2>/dev/null)
  echo "${DIM}  ${G_COUNT} exceptions with no gap entry${RESET}"
fi

# Step 1 is the regex fallback for the rule design-lint owns, so it runs only without design-lint: both
# would file one raw colour twice under two names. Steps 2 and 3 stay on either way, because design-lint
# has no rule for raw spacing or for a var() nothing declares, and wiring it used to remove them (S8).
# .astro mixes CSS, markup and prose, so `see #235` and `&#039;` are not colours. A hex counts in a value
# position only: a declaration, a var() fallback, a list item or an attribute.
# limit: a prose line shaped like a declaration ("note: see #235") still counts. It is a warning, and a
# parser for .astro is the upgrade.
astro_has_colour() {
  local hex="#$HEX_DIGITS([^0-9a-zA-Z_]|\$)" text
  text=$(sed -E 's/&#[0-9a-zA-Z]+;//g' <<<"$1")
  grep -qE "(^[[:space:]]*|[;{][[:space:]]*)[a-zA-Z-]+:[^;]*$hex|var\([^)]*,[[:space:]]*$hex|,[[:space:]]*$hex|=[\"'][[:space:]]*$hex|(rgba?|hsla?)\([[:space:]]*[0-9.]" <<<"$text"
}
# A hex literal, or rgb()/rgba()/hsl()/hsla() whose first argument is a NUMBER. The number matters:
# `rgb(var(--brand-rgb) / .5)` is the token-based form and must not be flagged.
# Both branches below read it: with design-lint wired, the .astro scan still runs.
# A hex is a whole token: no letter, digit or `&` before it, and no letter, digit or `-` after it. mastodon
# admin.tsx `querySelector('a#add-instance-button')` read `#add` as a colour: `\b` holds between `d` and `-`. A `_` on
# either side stays a colour: it is Tailwind's space (`shadow-[inset_0_0_0_1px_#fffaed2d]`, react-starter-kit).
# limit: a selector `a_#abc` or `#abc_x` still reads as a colour.
# A hex colour has 3, 4, 6 or 8 digits: next16-tw4 `Mozilla Bug #1003763` (7) is none. A 3- or 4-digit one of digits
# only (`#1169`) is an issue number unless a value position comes before it: issue_number() below.
HEX_DIGITS='([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})'
HEX_ERE='(^|[^0-9a-zA-Z&])#'"$HEX_DIGITS"'([^0-9a-zA-Z-]|$)'
RAW_COLOR_RE="$HEX_ERE"'|(rgba?|hsla?)\([[:space:]]*[0-9.]'

if ! $DESIGN_LINT; then
  # ─── 1. raw-color literals in component source ───────────────────────────────────
  echo "${DIM}[1/9] scanning for raw color literals…${RESET}"
  RAW_COUNT=0
  for path in "${SCAN_PATHS[@]}"; do
    [[ ! -e "$path" ]] && continue
    # Find raw colors NOT inside CSS files (those are usually intentional in token files)
    while IFS=: read -r file line content; do
      # Skip files that are themselves token declarations
      if [[ "$file" == *.css ]] || is_token_file "$file"; then continue; fi
      # Skip comments
      if grep -qE '^\s*(//|\*|/\*)' <<<"$content"; then continue; fi
      # an .astro, .svelte or .vue hex is a warning, like any CSS
      sev="error"
      if [[ "$file" == *.astro || "$file" == *.svelte || "$file" == *.vue ]]; then
        sev="warning"
        astro_has_colour "$content" || continue
      fi
      # text attributes a person reads (placeholder="#555" on a colour input, a title or an alt) hold text, not a colour:
      # their values are left out before the colours are read (eval O1894)
      content=$(sed -E "s/(placeholder|title|alt|aria-[a-z]+)=(\"[^\"]*\"|'[^']*')//g" <<<"$content")
      # each `#…` token with the character before it, kept when it is a whole hex (HEX_ERE), then the numeric colour functions
      colours=$( { echo "$content" | grep -oE '[0-9a-zA-Z&]?#[0-9a-zA-Z-]*' | grep -xE "#$HEX_DIGITS"; echo "$content" | grep -oE '(rgba?|hsla?)\([[:space:]]*[0-9.][^)]*\)'; } )
      prop="$(echo "$content" | grep -oE "[a-zA-Z-]+[\"']?[[:space:]]*:[[:space:]]*[\"'\`]?(#|rgb|hsl)" | head -1 | cut -d: -f1 | tr -d "\"' ")"
      # One record per colour, as for a class or a number (g6 linkwarden PublicCollections: 2 lines held 4 colours, and the
      # values fact and the grade counted 2). limit: each colour of a line gets the line's first colour property.
      grep -qE "$RAW_COLOR_RE" <<<"$content" || continue
      while IFS= read -r value; do
        if [[ "$value" == \#* ]] || { [[ -z "$value" ]] && grep -qE "$HEX_ERE" <<<"$content"; }; then what="hex literal"; else what="color function"; fi
        emit "raw-color" "$sev" "$file" "$line" "Raw $what — should use design token" "Replace with var(--color-name) or token reference" "$value" "$prop"
        RAW_COUNT=$((RAW_COUNT + 1))
      done <<<"$colours"
    done < <(grep -D skip -rHnE "$RAW_COLOR_RE" "$path" "${GREP_EXCLUDES[@]}" --include="*.tsx" --include="*.ts" --include="*.jsx" --include="*.js" --include="*.astro" --include="*.svelte" --include="*.vue" 2>/dev/null | grep -E "$SRC_RE_CODE" | grep -vE "$EXCLUDE_RE" | grep -vE "$SCAFFOLD_RE|\.stories\.|//.*($RAW_COLOR_RE)" | no_comments "$RAW_COLOR_RE")
  done
  echo "${DIM}  found ${RAW_COUNT} raw color literals${RESET}"
  # A Tailwind palette step such as `bg-red-500` paints a raw colour with no literal to find. WARNING: a
  # project can mean it, and design-lint's no-spectral-color owns this when it is wired.
  # The families are the installed tailwindcss's own (4.2+ adds mauve, mist, olive, taupe); with no install read,
  # Tailwind 4.1's 22, and the report's limits say so. limit: an install read with no colour family (`--color-*: initial`)
  # also falls back to the 22; upgrade: no palette-class rule then, as token-usage.py does.
  TW_FAMILIES="$( [[ -n "$TW_DEFAULTS" ]] && python3 -I "$TW_DEFAULTS" families ${DECLARE_PATHS[@]+"${DECLARE_PATHS[@]}"} 2>/dev/null | paste -sd'|' - )"
  [[ -n "$TW_FAMILIES" ]] || { TW_FAMILIES='red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone'; $TW_IMPORTED && TW_NOTE="palette-class reads Tailwind 4.1's 22 colour families: no installed tailwindcss theme was read (tailwind_defaults.py), so a family a newer Tailwind adds (mauve, mist, olive, taupe) is not seen."; }
  PALETTE_RE="\b(bg|text|border|ring|fill|stroke|outline|divide|from|via|to|decoration|placeholder|accent|caret|shadow)-(${TW_FAMILIES})-[0-9]{2,3}\b"
  PALETTE_COUNT=0
  for path in "${SCAN_PATHS[@]}"; do
    [[ ! -e "$path" ]] && continue
    while IFS=: read -r file line content; do
      [[ "$file" == *.css || "$file" == *tokens* || "$file" == *.stories.* ]] && continue
      grep -qE '^\s*(//|\*|/\*)' <<<"$content" && continue
      # the classes go in `value`, so grades.mjs can leave out a family the project declares itself
      emit "palette-class" "warning" "$file" "$line" "Tailwind palette class — should use a semantic token" "Use a role token. If the role is missing, add it to the theme next to its family" \
        "$(echo "$content" | grep -oE "$PALETTE_RE" | sort -u | tr '\n' ' ')"
      PALETTE_COUNT=$((PALETTE_COUNT + 1))
    done < <(grep -D skip -rHnE "$PALETTE_RE" "$path" "${GREP_EXCLUDES[@]}" --include="*.tsx" --include="*.jsx" --include="*.astro" --include="*.svelte" --include="*.vue" 2>/dev/null | no_comments "$PALETTE_RE")
  done
  echo "${DIM}  found ${PALETTE_COUNT} palette classes${RESET}"
else
  # oxlint reads no .astro, .svelte or .vue template or <style>, so this one scan stays on (S8).
  for path in "${SCAN_PATHS[@]}"; do
    [[ ! -e "$path" ]] && continue
    while IFS=: read -r file line content; do
      grep -qE '^\s*(//|\*|/\*)' <<<"$content" && continue
      astro_has_colour "$content" || continue
      emit "raw-color" "warning" "$file" "$line" "Raw colour in .${file##*.} — should use design token" "Replace with var(--color-name) or token reference" "" ""
      RAW_COUNT=$((RAW_COUNT + 1))
    done < <(grep -D skip -rHnE "$RAW_COLOR_RE" "$path" "${GREP_EXCLUDES[@]}" --include="*.astro" --include="*.svelte" --include="*.vue" 2>/dev/null | grep -E '\.(astro|svelte|vue):' | grep -vE "$EXCLUDE_RE" | no_comments "$RAW_COLOR_RE")
  done
fi

  # ─── 2. raw-spacing literals in component source ─────────────────────────────────
  # The other half of the sb-explore graduation gate's criterion 4 ("Tokens, not magic numbers.
  # Color, spacing, radius all reference design tokens — no inline #ababab or marginTop: 13").
  # raw-color answers the colour half; this answers the number half. WARNING, not error: a broad new
  # rule must not turn every existing project's build red (the same doctrine as property-token-family).
  # The gate reads the finding kind, not the exit code.
  echo "${DIM}[2/9] scanning for raw spacing, size, type, offset and radius literals…${RESET}"
  # Each family is its own kind: raw-spacing, raw-size, raw-type, raw-offset, raw-radius. A border-radius
  # is a corner, not spacing. The left edge `(^|[^A-Za-z0-9_-])` keeps `marginLeft` from reading as `left` and
  # `line-height` as `height`; a spacing name keeps its suffix (`marginTop`, `padding-left`).
  SPACING_PROP='margin|padding|gap|rowGap|columnGap|row-gap|column-gap'
  OTHER_PROP='width|height|min-?[wW]idth|max-?[wW]idth|min-?[hH]eight|max-?[hH]eight|flexBasis|flex-basis|backgroundSize|background-size|fontSize|font-size|letterSpacing|letter-spacing|lineHeight|line-height|top|right|bottom|left|inset|outlineOffset|outline-offset|border[A-Za-z-]*[Rr]adius'
  # the value: a quoted number (`'12px'`) or a quoted string holding calc() (`'auto calc(100% - 8px)'`), or a bare
  # number that ends the value (`13,`, `13 }`, `6px 0 12px;`, `[background-size:12px_12px]`), or a bare calc(). A bare number with an operator after it is code, not a
  # value: `width: 1 / devicePixelRatio`, `cell.width : 24) - pad`. The left edge leaves out a member (`x.width`).
  # A quoted shorthand is one value (`padding: "0 0.625rem"`, g6 excalidraw DefaultItems): before, it was read as its first
  # number, a zero, and left out. limit: an unquoted one (`padding: 0 8px;` in a template) is still read as its first number.
  INLINE_VALUE="([\"'\`](-?[0-9.]+[a-z%]*([[:space:]]+-?[0-9.]+[a-z%]*)*|[^\"'\`,;}]*calc\([^\"'\`;}]*)[\"'\`]?|calc\([^\"'\`;}]*|-?[0-9.]+[a-z%]*([[:space:]]*([],;}\"'\`]|\$)|[[:space:]_]+(-?[0-9.]|[a-z!])))"
  # the `font` shorthand holds a type size after its keywords: `font: 500 11px/16px var(--mono)`, `font: 18px/1.2 x`
  FONT_RE="(^|[^A-Za-z0-9_.\$-])font[\"']?[[:space:]]*:[[:space:]]*[\"'\`]?([A-Za-z0-9-]+[[:space:]]+)*-?[0-9.]+(px|rem|em)"
  RAW_SPACING_RE="(^|[^A-Za-z0-9_.\$-])((${SPACING_PROP})[A-Za-z-]*|${OTHER_PROP})[\"']?[[:space:]]*:[[:space:]]*${INLINE_VALUE}|${FONT_RE}"
  # a value picked by a ternary on a name: `borderRadius: embedded ? 4 : 0` (g7 actual FilterList:44) was no value, as a
  # name starts it. The line is rewritten to `borderRadius: 4, borderRadius: 0` before its values are read, so each
  # branch is one value. limit: only a plain name or member as the condition (`a === b ? 4 : 0` is still no value).
  TERNARY_PROP="((${SPACING_PROP})[A-Za-z-]*|${OTHER_PROP})([\"']?[[:space:]]*:[[:space:]]*)"
  TERNARY_COND="!?[A-Za-z_\$][A-Za-z0-9_.\$]*[[:space:]]*[?][[:space:]]*"
  TERNARY_RE="(^|[^A-Za-z0-9_.\$-])${TERNARY_PROP}${TERNARY_COND}[^?:,;}]+:"
  split_ternary() { sed -E "s/${TERNARY_PROP}${TERNARY_COND}([^?:,;}]*[^?:,;}[:space:]])[[:space:]]*:[[:space:]]*/\\1\\3\\4, \\1\\3/g"; }
  # an object passed to a method call (`u.setCursor({ left: -5 })`) is an API argument, not a style: the report
  # step below leaves it out (call_argument), also when the call opens on a line above.
  SPACING_COUNT=0
  # a Tailwind arbitrary value: `p-[13px]`, `md:gap-x-[7px]`, `mt-[-4px]`, `!p-[13px]`, `p-[calc(1px+2px)]`, `w-[50px]`,
  # `text-[10px]`, `tracking-[-0.02em]`, `rounded-[2px]`, `bottom-[-5px]`, `translate-[-50%]` (both axes), `ring-[3px]`, `rounded-[min(var(--r),12px)]`. A var() value, and
  # `text-[#fff]` (a colour), do not match; a calc(), min(), max() or clamp() counts only when it holds a length (below)
  # limit: a prefix not in this list (`border-[2px]`, `outline-[3px]`, `rotate-[17deg]`) is no record; a list of every
  # Tailwind utility that takes a length is the upgrade.
  RAW_SPACING_CLASS_RE="(^|[[:space:]\"'\`:!])-?(p[xytblrse]?|m[xytblrse]?|gap(-[xy])?|space-[xy]|(min-|max-)?[wh]|size|basis|text|leading|tracking|top|right|bottom|left|start|end|inset(-[xy])?|translate(-[xy])?|ring(-offset)?|rounded(-[trblse]{1,2})?)-\[(-?[0-9.]|(calc|min|max|clamp)\()[^]]*\]"
  # kind_of <class or property>: the family a value belongs to
  kind_of() {
    case "${1#-}" in
      rounded*|border*[Rr]adius*) echo raw-radius ;;
      text-*|leading-*|tracking-*|font*|letter*|line*) echo raw-type ;;
      top*|right*|bottom*|left*|start-*|end-*|inset*|translate-*|outline*) echo raw-offset ;;
      [wh]-*|min*|max*|size-*|basis-*|width*|height*|flex*|background*|ring-*) echo raw-size ;;
      *) echo raw-spacing ;;
    esac
  }
  for path in "${SCAN_PATHS[@]}"; do
    [[ ! -e "$path" ]] && continue
    while IFS=: read -r file line content; do
      if is_token_file "$file"; then continue; fi
      if grep -qE '^\s*(//|\*|/\*)' <<<"$content"; then continue; fi
      while read -r value; do
        [[ -z "$value" ]] && continue
        # `w-[calc(var(--side)+(--spacing(4)))]` is built from tokens only, so it holds no hard-coded number
        nofb=$(sed -E 's/var\((--[A-Za-z0-9_-]+)[[:space:]]*,[^()]*\)/var(\1)/g' <<<"$value")
        [[ "$value" == *\(* && ! "$nofb" =~ [0-9](px|rem|em) ]] && continue
        kind=$(kind_of "${value#!}")
        emit "$kind" "warning" "$file" "$line" "Raw ${kind#raw-} class (${value}) — should use a step on the scale" "Replace with a class on the scale, such as gap-3 or text-sm"
        SPACING_COUNT=$((SPACING_COUNT + 1))
      done < <(echo "$content" | grep -oE "$RAW_SPACING_CLASS_RE" | sed -E "s/^[[:space:]\"'\`:]//")
    # a .ts module holds class strings too (`export const CTA = "min-h-[52px] …"`)
    done < <(grep -D skip -rHnE "$RAW_SPACING_CLASS_RE" "$path" "${GREP_EXCLUDES[@]}" --include="*.tsx" --include="*.ts" --include="*.jsx" --include="*.astro" --include="*.svelte" --include="*.vue" 2>/dev/null | grep -vE "$EXCLUDE_RE" | grep -vE "$SCAFFOLD_RE|\.stories\." | no_comments "$RAW_SPACING_CLASS_RE")
    while IFS=: read -r file line content; do
      if [[ "$file" == *.css ]] || is_token_file "$file"; then continue; fi
      if grep -qE '^\s*(//|\*|/\*)' <<<"$content"; then continue; fi
      # One finding per match, not per line: `{ marginTop: 'var(--space-2)', padding: 13 }` must still
      # report the 13. The pattern only matches a NUMERIC or calc() value, so a var() value never reaches here.
      while read -r value; do
        [[ -z "$value" ]] && continue
        value=$(sed -E 's/^[^A-Za-z]+//' <<<"$value")         # the left edge the pattern matched
        # and the right edge a bare number matched: `13,` `13 }` `6px 0`
        [[ "$value" =~ :[[:space:]]*-?[0-9.] ]] && value=$(sed -E "s/([[:space:]]*[],;}\"'\\\`]|[[:space:]_]+-?[^[:space:]_])\$//" <<<"$value")
        bare=${value%\'}; bare=${bare%\"}; bare=${bare%\`}    # the message keeps the quote; the tests don't
        # a var() fallback is not the value: the token is (`calc(var(--ds-space-600,4rem) * 1.5)` holds no literal)
        nofb=$(sed -E 's/var\((--[A-Za-z0-9_-]+)[[:space:]]*,[^()]*\)/var(\1)/g' <<<"$bare")
        case "$bare" in
          *calc\(*) [[ "$nofb" =~ [0-9](px|rem|em) ]] || continue ;;   # calc(100% - var(--gap)) holds no literal
          # 0%, 50%, 100% are layout words (none, half, all); `width:22%` is a picked proportion, as `left-[27%]` is
          *[:[:space:]\"\'\`]0%|*[:[:space:]\"\'\`]50%|*[:[:space:]\"\'\`]100%) continue ;;
        esac
        if grep -qE ":[[:space:]]*[\"'\`]?(-?0(px|rem|em)?[[:space:]]*)+$" <<<"$bare"; then continue; fi   # zero is never magic, nor "0 0"
        kind=$(kind_of "$value")
        emit "$kind" "warning" "$file" "$line" "Raw ${kind#raw-} literal (${value}) — should use a design token" "Replace with var(--space-… ), var(--radius-… ) or a type token"
        SPACING_COUNT=$((SPACING_COUNT + 1))
      # a space after each `;`: in `height:4px;border-radius:2px` the right edge of one value is the left edge of the next
      done < <(echo "$content" | sed 's/;/; /g' | split_ternary | grep -oE "$RAW_SPACING_RE")
    done < <(grep -D skip -rHnE -e "$RAW_SPACING_RE" -e "$TERNARY_RE" "$path" "${GREP_EXCLUDES[@]}" --include="*.tsx" --include="*.ts" --include="*.jsx" --include="*.js" --include="*.astro" --include="*.svelte" --include="*.vue" 2>/dev/null | grep -E "$SRC_RE_CODE" | grep -vE "$EXCLUDE_RE" | grep -vE "$SCAFFOLD_RE|\.stories\.|//.*(${SPACING_PROP}|${OTHER_PROP})[\"']?[[:space:]]*:" | no_comments "$RAW_SPACING_RE|$TERNARY_RE")
  done
  echo "${DIM}  found ${SPACING_COUNT} raw spacing, size, type, offset and radius literals${RESET}"

  # ─── 3. undefined-token references (var(--foo) where --foo isn't declared) ───────
  echo "${DIM}[3/9] scanning for undefined token references…${RESET}"

  # Build the set of declared tokens — CSS files ONLY, enumerated with find rather than `grep -r
  # --include="*.css"`. The old reason given here was "under ugrep --include is ignored"; that is
  # wrong and it misled two sessions (LOG O603). `--include` works; what breaks it is being placed
  # after a bare `--`, on ANY grep. `find` is still the right tool here for a different reason: this
  # step needs the LIST of css files, one grep per file, not a recursive match.
  DECLARED_TOKENS=""
  while IFS= read -r _cssf; do
    [[ -z "$_cssf" ]] && continue
    # `--name:` and not any `--name`, or a var(--typo) in a sheet declares itself (S7)
    DECLARED_TOKENS="$DECLARED_TOKENS"$'\n'"$(grep -hoE -- "--[a-zA-Z][a-zA-Z0-9_-]*[[:space:]]*:" "$_cssf" 2>/dev/null | tr -d ': ' || true)"
  done < <(find "${DECLARE_PATHS[@]}" \( "${FIND_PRUNE[@]}" -false \) -prune -o -name "*.css" -type f -print 2>/dev/null || true)
  # Astro, Svelte and Vue: a <style> block declares local properties, Astro's fonts API declares them in astro.config.*,
  # and a script can set one at run time. Each is a declaration, not a reference.
  while IFS= read -r _astrof; do
    [[ -z "$_astrof" ]] && continue
    DECLARED_TOKENS="$DECLARED_TOKENS"$'\n'"$(grep -hoE -- "--[a-zA-Z][a-zA-Z0-9_-]*[[:space:]]*:" "$_astrof" 2>/dev/null | tr -d ': ' || true)"
  done < <(find "${DECLARE_PATHS[@]}" \( "${FIND_PRUNE[@]}" -false \) -prune -o \( -name "*.astro" -o -name "*.svelte" -o -name "*.vue" \) -type f -print 2>/dev/null || true)
  # an astro.config.* that is a link (to /dev/zero, or out of the project) is not read
  for _f in astro.config.*; do
    [[ -f "$_f" && ! -L "$_f" ]] || continue
    DECLARED_TOKENS="$DECLARED_TOKENS"$'\n'"$(grep -hoE -- "cssVariable:[[:space:]]*['\"]--[a-z][a-z0-9-]+" "$_f" 2>/dev/null | grep -oE -- "--[a-z][a-z0-9-]+" || true)"
  done
  DECLARED_TOKENS="$DECLARED_TOKENS"$'\n'"$(grep -rhoIE -D skip "${GREP_EXCLUDES[@]}" --include="*.astro" --include="*.svelte" --include="*.vue" --include="*.ts" --include="*.tsx" -- "setProperty\([[:space:]]*['\"\`]--[a-z][a-z0-9-]+" "${DECLARE_PATHS[@]}" 2>/dev/null | grep -oE -- "--[a-z][a-z0-9-]+" || true)"
  # Tailwind 4's default keys (`--spacing`, `--text-sm`) are declared by the installed tailwindcss. With no install
  # read, a var() of one reads as undefined-token, and the report's limits say so.
  TW_KEYS="$( [[ -n "$TW_DEFAULTS" ]] && python3 -I "$TW_DEFAULTS" keys ${DECLARE_PATHS[@]+"${DECLARE_PATHS[@]}"} 2>/dev/null )"
  if [[ -n "$TW_KEYS" ]]; then DECLARED_TOKENS="$DECLARED_TOKENS"$'\n'"$TW_KEYS"
  elif $TW_IMPORTED; then
    TW_NOTE2="undefined-token reads no Tailwind 4 default key as declared: no installed tailwindcss theme was read (tailwind_defaults.py), so a var(--spacing) or var(--text-sm) reads as undefined."
  fi
  # a component sets a custom property in an inline style (`style={{ '--sidebar-width': w }}`):
  # that is a declaration, not a reference
  DECLARED_TOKENS="$DECLARED_TOKENS"$'\n'"$(grep -rhoIE -D skip "${GREP_EXCLUDES[@]}" --include="*.tsx" --include="*.jsx" --include="*.ts" --include="*.js" -- "['\"\`]--[a-zA-Z][a-zA-Z0-9_-]*['\"\`][[:space:]]*:" "${DECLARE_PATHS[@]}" 2>/dev/null | grep -oE -- "--[a-zA-Z][a-zA-Z0-9_-]*" || true)"
  # any other name a source file sets outside a sheet: a Tailwind arbitrary property ([--cell-size:2rem]), CSS text
  # in a template or a <style> string (`--shimmer-base: ${c};`, `:root { --x: 15% }`), a computed style key
  # (`["--drawer-w" as string]: w`). A var() is never followed by `:`, so a use does not declare itself.
  DECLARED_TOKENS="$DECLARED_TOKENS"$'\n'"$(grep -rhoIE -D skip "${GREP_EXCLUDES[@]}" --include="*.tsx" --include="*.jsx" --include="*.ts" --include="*.js" --include="*.mjs" --include="*.astro" --include="*.svelte" --include="*.vue" -- "--[a-zA-Z][a-zA-Z0-9_-]*[[:space:]]*:|['\"\`]--[a-zA-Z][a-zA-Z0-9_-]*['\"\`][[:space:]]+as[[:space:]]+[A-Za-z]+[[:space:]]*\][[:space:]]*:" "${DECLARE_PATHS[@]}" 2>/dev/null | grep -oE -- "--[a-zA-Z][a-zA-Z0-9_-]*" || true)"
  # a Svelte style directive sets a custom property on an element: `style:--size={n}` declares --size
  DECLARED_TOKENS="$DECLARED_TOKENS"$'\n'"$(grep -rhoIE -D skip "${GREP_EXCLUDES[@]}" --include="*.svelte" -- "style:--[a-zA-Z][a-zA-Z0-9_-]*" "${DECLARE_PATHS[@]}" 2>/dev/null | grep -oE -- "--[a-zA-Z][a-zA-Z0-9_-]*" || true)"
  # a name a component builds at run time (shadcn's chart: `--color-${key}: ${color}`): its prefix. A var() of
  # --color-desktop is declared when the file that reads it holds the key desktop (`desktop: { … }`, a chart config, or
  # the series `dataKey="desktop"` when the config is imported).
  RUNTIME_PREFIXES="$(grep -rhoIE -D skip "${GREP_EXCLUDES[@]}" --include="*.tsx" --include="*.jsx" --include="*.ts" --include="*.js" --include="*.astro" --include="*.svelte" --include="*.vue" -- "--[a-z][a-z0-9-]*-[$][{][^}]*[}][[:space:]]*:" "${DECLARE_PATHS[@]}" 2>/dev/null | grep -oE -- "^--[a-z][a-z0-9-]*-" | sort -u || true)"
  # a UI library sets variables at run time on its own parts (Radix `--radix-select-trigger-width`, Base UI
  # `--positioner-width`): the names its installed files hold in quotes are declared. With the library listed in
  # package.json but not installed, `--radix-*` is still the library's own prefix. Only these libraries, regular files
  # under 4 MB, from a package folder whose real path is inside the project (a pnpm link into node_modules/.pnpm is;
  # a node_modules that links out of the project is not read).
  LIB_PREFIX="" DEP_HEADS="" PROJECT_REAL="$(pwd -P)"
  # the real folder of an installed package, or nothing when it is missing or lies outside the project
  pkg_real() { local r; r="$(cd "node_modules/$1" 2>/dev/null && pwd -P)" || return 1; [[ "$r" == "$PROJECT_REAL"/* ]] && echo "$r"; }
  if [[ -f package.json && ! -L package.json ]]; then
    grep -q '"@radix-ui/' < <(head -c 4194304 package.json) && LIB_PREFIX="--radix-"
    for _lib in @radix-ui @base-ui/react @headlessui/react vaul cmdk react-aria-components @ark-ui/react; do
      _pkgs=("$_lib"); [[ "$_lib" != */* && -d "node_modules/$_lib" ]] && { _pkgs=(); for _p in "node_modules/$_lib"/*; do _pkgs+=("${_p#node_modules/}"); done; }
      for _p in "${_pkgs[@]}"; do
        _real="$(pkg_real "$_p")" || continue
        DECLARED_TOKENS="$DECLARED_TOKENS"$'\n'"$(find "$_real" -name node_modules -prune -o -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.cjs' \) -size -4096k -print0 2>/dev/null | xargs -0 grep -hoE -- "['\"\`]--[a-z][a-z0-9-]+['\"\`]" 2>/dev/null | grep -oE -- "--[a-z][a-z0-9-]+" | sort -u || true)"
      done
    done
    # a var named after a dependency (`--shiki-light` with shiki) is that library's: it sets the name at run time.
    # A token namespace (`color`, `font`, …) is never a library's, even when a package has that name.
    DEP_HEADS="$(python3 -I -c 'import json,sys; d=json.loads(open("package.json","rb").read(4194304)); print(*sorted({k.lstrip("@").split("/")[0] for f in ("dependencies","devDependencies","peerDependencies") for k in (d.get(f) or {})} - set(sys.argv[1:])), sep="\n")' color font text spacing radius shadow size border background bg 2>/dev/null || true)"
  fi
  # a node_modules stylesheet the app imports (`@import "lib/x.css"`, `import "lib/x.css"`) declares its names: by
  # its path, else by the package's exports map (a package.json that is a link is not read, and only its first 4 MB).
  # Only a regular file under 4 MB whose real path is inside the package folder, itself inside the project.
  while IFS= read -r _spec; do
    [[ -z "$_spec" ]] && continue
    _name="${_spec%%/*}"; [[ "$_spec" == @* ]] && _name="$(cut -d/ -f1-2 <<< "$_spec")"
    _real="$(pkg_real "$_name")" || continue
    _sub="${_spec#"$_name"}"; _css="$_real$_sub"
    [[ -f "$_css" ]] || { [[ -f "$_real/package.json" && ! -L "$_real/package.json" ]] && _css="$_real/$(python3 -I -c 'import json,sys; e=json.loads(open(sys.argv[1],"rb").read(4194304)).get("exports") or {}; v=e.get("."+sys.argv[2]) if isinstance(e,dict) else None; v=v if isinstance(v,str) else (v or {}).get("style") or (v or {}).get("default") or ""; print(v if isinstance(v,str) else "")' "$_real/package.json" "$_sub" 2>/dev/null)"; }
    [[ -f "$_css" && ! -L "$_css" && "$(cd "$(dirname "$_css")" && pwd -P)" == "$_real"/* ]] || continue
    [[ $(wc -c < "$_css") -lt 4194304 ]] || continue
    DECLARED_TOKENS="$DECLARED_TOKENS"$'\n'"$(grep -hoE -- "--[a-zA-Z][a-zA-Z0-9_-]*[[:space:]]*:" "$_css" 2>/dev/null | tr -d ': ' || true)"
  done < <(grep -rhoIE -D skip "${GREP_EXCLUDES[@]}" --include="*.css" --include="*.tsx" --include="*.jsx" --include="*.ts" --include="*.js" --include="*.astro" --include="*.svelte" --include="*.vue" -- "(@import|import)[[:space:]]+(url\()?['\"][^./~@'\"][^'\"]*[.]css['\"]|(@import|import)[[:space:]]+(url\()?['\"]@[a-z0-9_.-]+/[^'\"]*[.]css['\"]" "${DECLARE_PATHS[@]}" 2>/dev/null | grep -oE -- "['\"][^'\"]+['\"]" | tr -d "'\"" | sort -u || true)
  DECLARED_TOKENS=$(printf '%s\n' "$DECLARED_TOKENS" | grep -vE '^$' | sort -u || true)

  # Find all var(--foo) usages
  USED_COUNT=0
  UNDEF_COUNT=0
  for path in "${SCAN_PATHS[@]}"; do
    [[ ! -e "$path" ]] && continue
    while IFS=: read -r file line content; do
      [[ "$file" == *.css ]] && continue   # css-rules.mjs owns CSS: one rule, one implementation
      # Every var() on the line, so `var(--a, var(--b, #fff))` reads --a and --b.
      used_names=$(echo "$content" | grep -oE -- "var\(\s*(--[a-z][a-z0-9-]+)" | grep -oE -- "--[a-z][a-z0-9-]+")
      # var(--${x}) has no fixed part to read. It is still a token this run did not judge.
      [[ -z "$used_names" && "$content" == *'var(--${'* ]] && used_names='--${'
      [[ -z "$used_names" ]] && continue
      for used_name in $used_names; do
        USED_COUNT=$((USED_COUNT + 1))
        [[ -n "$LIB_PREFIX" && "$used_name" == "$LIB_PREFIX"* ]] && continue
        _head="${used_name#--}"; _head="${_head%%-*}"
        [[ -n "$DEP_HEADS" ]] && grep -qxF -- "$_head" <<< "$DEP_HEADS" && continue
        _rt=false
        for _px in $RUNTIME_PREFIXES; do
          [[ "$used_name" == "$_px"?* ]] && grep -qE -- "(^|[^[:alnum:]_\$-])['\"]?${used_name#"$_px"}['\"]?[[:space:]]*:|[Kk]ey=['\"]${used_name#"$_px"}['\"]" "$file" 2>/dev/null && { _rt=true; break; }
        done
        $_rt && continue
        # a here-string, not `echo | grep -q`: grep -q exits at the first match, echo then dies of SIGPIPE, and with
        # pipefail a declared name read as undeclared at random (same tree, a different count)
        if [[ -n "$DECLARED_TOKENS" ]] && ! grep -qxF -- "$used_name" <<< "$DECLARED_TOKENS"; then
          emit "undefined-token" "error" "$file" "$line" "References $used_name but it isn't declared in any :root or @theme block" "Declare $used_name in a CSS token file, or fix the typo"
          UNDEF_COUNT=$((UNDEF_COUNT + 1))
        fi
      done
    # The includes go BEFORE the `--`. After it they are operands, not flags: that is POSIX
    # end-of-options, not a grep quirk, and it is why this ONE line leaked where the other 59
    # --include sites in the bundle did not (LOG O603).
    # no_comments, as steps 1-2: a var() in a comment is prose; CSS in a template string is still read
    done < <(grep -D skip -rHnE "${GREP_EXCLUDES[@]}" --include="*.css" --include="*.tsx" --include="*.ts" --include="*.astro" --include="*.svelte" --include="*.vue" -- "var\(\s*--" "$path" 2>/dev/null | grep -E "$SRC_RE_CODE_CSS" | grep -vE "$EXCLUDE_RE" | no_comments "var\(\s*--")
  done
  echo "${DIM}  ${USED_COUNT} token references, ${UNDEF_COUNT} undefined${RESET}"

  # ─── 3b. the same rules for .css files, with a real declaration walk ───────────
  # design-lint does not read CSS, so this runs on both paths. Without node the CSS goes unread, and
  # the run says so.
  CSS_COUNT=0
  if command -v node >/dev/null 2>&1 && [[ -f "$ADDON_DIR/css-rules.mjs" ]]; then
    while IFS=$'\x1f' read -r kind sev file line message fix value; do
      [[ -z "$kind" ]] && continue
      emit "$kind" "$sev" "$file" "$line" "$message" "$fix" "$value"
      CSS_COUNT=$((CSS_COUNT + 1))
    done < <(SB_CSS_DECLARED="$DECLARED_TOKENS" SB_CSS_DECLARED_PREFIX="$LIB_PREFIX" node "$ADDON_DIR/css-rules.mjs" . "${SCAN_PATHS[@]}" 2>/dev/null)
    CSS_RAN=true
  else
    emit "css-rules-not-run" "warning" "" "" "The CSS files were not read: node or css-rules.mjs is missing" "Install node"
    CSS_RAN=false
  fi
  echo "${DIM}  ${CSS_COUNT} findings in CSS files${RESET}"

if ! $FILES_MODE; then

# ─── 4. scale-gap analysis (spacing tokens) ─────────────────────────────────────
echo "${DIM}[4/9] analyzing spacing scale gaps…${RESET}"
# `-h` drops the filename, so the output cannot be filtered by path afterwards: enumerate the CSS
# files with the pruned find and grep those, the same idiom as the declared-token scan above.
SPACING_VALUES=$(find "${SCAN_PATHS[@]}" \( "${FIND_PRUNE[@]}" -false \) -prune -o -name "*.css" -type f -print 2>/dev/null \
  | tr '\n' '\0' | xargs -0 grep -hoE -- "--space[a-z-]*-[a-z0-9-]+:\s*[0-9.]+(rem|px|em)" 2>/dev/null \
  | grep -oE "[0-9.]+(rem|px|em)" | sort -u || true)

if [[ -n "$SPACING_VALUES" ]]; then
  # Convert all to numeric (px equivalent: rem×16, em×16)
  PX_VALUES=$(echo "$SPACING_VALUES" | awk '{
    n=$0; gsub(/[^0-9.]/, "", n)
    if (match($0, /rem|em/)) print n * 16
    else print n
  }' | sort -n | uniq)
  PREV=""
  while read -r v; do
    if [[ -n "$PREV" ]] && [[ "${v%.*}" != "0" ]]; then
      RATIO=$(awk -v p="$PREV" -v v="$v" 'BEGIN{ if (p > 0) printf "%.2f", v/p; else print "0"}')
      if awk -v r="$RATIO" 'BEGIN{ exit !(r > 2.0) }'; then
        emit "scale-gap" "info" "" "" "Spacing scale jumps ${RATIO}x from ${PREV}px to ${v}px — possible missing intermediate step" "Consider adding a scale value between"
      fi
    fi
    PREV="$v"
  done <<< "$PX_VALUES"
fi

# ─── 5. unused tokens — READ from sb-inventory's single source ──────────────────
# Token usage has ONE owner: sb-inventory (scripts/token-usage.py → project-inventory.json).
# Re-scanning here would duplicate that logic and inevitably drift from it (different grep, different
# Tailwind-utility handling → "33 uses · unused" contradictions). So sb-health reads the orphan tokens
# from project-inventory.json and re-presents them as unused-token findings. If sb-inventory hasn't run,
# the check is skipped — it precedes sb-health in the pipeline, so the file is normally present.
echo "${DIM}[5/9] reading unused tokens from project-inventory.json…${RESET}"
UNUSED_COUNT=0
INVENTORY_JSON="${INVENTORY_JSON:-${SBW_REPORTS:-.storybook}/project-inventory.json}"
if [[ -f "$INVENTORY_JSON" ]]; then
  while IFS=$'\t' read -r tok df dl; do
    [[ -z "$tok" ]] && continue
    emit "unused-token" "info" "$df" "$dl" "${tok} is declared but never referenced" "Remove if intentional, or audit usage"
    UNUSED_COUNT=$((UNUSED_COUNT + 1))
  done < <(python3 -I -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)
for r in d.get("tokens", {}).get("map", []):
    if r.get("status") == "orphan":
        f, _, ln = (r.get("declaredIn") or "").partition(":")
        print("%s\t%s\t%s" % (r["token"], f, ln))' "$INVENTORY_JSON")
  # The count is only as fresh as the file. One owner removes the "different grep" disagreement, not
  # the "different day" one: measured on the demo, a 22-day-old inventory called
  # --color-text-brand-primary an orphan while a live scan called it used. A `remove` approved on a
  # stale orphan deletes a live token, so say the age rather than presenting the count as current.
  INV_AGE_DAYS=$(python3 -I -c '
import json, sys, datetime
try:
    at = json.load(open(sys.argv[1])).get("generatedAt")
    d = datetime.datetime.fromisoformat(at.replace("Z", "+00:00"))
    print((datetime.datetime.now(datetime.timezone.utc) - d).days)
except Exception:
    print("")' "$INVENTORY_JSON")
  if [[ -n "$INV_AGE_DAYS" && "$INV_AGE_DAYS" -gt 7 ]]; then
    # its own kind, not unused-token: this is a fact about the DATA, not about a token. Filed under
    # unused-token it reads as a finding about a token named "the" to anything that groups by kind.
    emit "stale-inventory" "warning" "$INVENTORY_JSON" "" \
      "the ${UNUSED_COUNT} unused tokens come from an inventory written ${INV_AGE_DAYS} days ago" \
      "Re-run sb-inventory before acting on them; a token used since then still reads as unused"
    echo "${DIM}  ${UNUSED_COUNT} unused tokens (from an inventory ${INV_AGE_DAYS} days old)${RESET}"
  else
    echo "${DIM}  ${UNUSED_COUNT} unused tokens (from inventory${INV_AGE_DAYS:+, ${INV_AGE_DAYS}d old})${RESET}"
  fi
  # A color utility whose token is not declared gets no CSS rule from Tailwind, so it paints nothing
  # (`text-brand-primary` when only --color-text-brand-primary exists). Same scanner, same inventory file.
  UNKNOWN_COUNT=0
  while IFS=$'\t' read -r cls tok df; do
    [[ -z "$cls" ]] && continue
    emit "undefined-token" "error" "$df" "" "Class ${cls} reads ${tok}, which isn't declared, so it paints nothing" "Declare ${tok}, or use the class of a declared token"
    UNKNOWN_COUNT=$((UNKNOWN_COUNT + 1))
  done < <(python3 -I -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)
for u in d.get("tokens", {}).get("unknownUtilities") or []:  # null: not measured (kit-theme)
    for f in u.get("files", [])[:1] or [""]:
        print("%s\t%s\t%s" % (u["class"], u["token"], f))' "$INVENTORY_JSON")
  echo "${DIM}  ${UNKNOWN_COUNT} classes read an undeclared token (from inventory)${RESET}"
else
  echo "${DIM}  skipped — run sb-inventory first (project-inventory.json not found)${RESET}"
fi

# ─── 6. design.md / DESIGN.md drift (the brief can lie, like AGENTS.md) ──────────
# A DESIGN.md (Google Labs YAML-tokens-plus-markdown) briefs an agent on the visual
# identity. Like CLAUDE.md/AGENTS.md it is a CLAIM, not ground truth — it drifts as
# the code changes, or was wrong from the start. Cross-check the colors it claims
# against the colors the code's CSS tokens actually declare; flag the gaps.
echo "${DIM}[6/9] checking design.md / DESIGN.md against code…${RESET}"
# -type f: a DESIGN.md committed as a link (to /dev/zero, or to a file outside the project) is not read; nor one over 4 MB.
# find does not follow a linked folder on the way.
DESIGN_MD=$(find . -maxdepth 3 -iname 'design.md' -type f -size -4096k -not -path '*/node_modules/*' 2>/dev/null | head -1)
if [[ -n "$DESIGN_MD" ]]; then
  emit "design-md" "info" "$DESIGN_MD" "" "DESIGN.md present — a claim about the visual identity, NOT ground truth (it drifts/lies like AGENTS.md). Cross-checked below; deep-audit or regenerate it with the design-md skill." "Audit DESIGN.md against code with the design-md skill"
  # Hex colors the brief claims vs. hex colors the code's CSS tokens actually declare.
  BRIEF_HEX=$(grep -ioE "#[0-9a-fA-F]{6}\b" "$DESIGN_MD" 2>/dev/null | tr 'A-F' 'a-f' | sort -u || true)
  CODE_HEX=$(grep -D skip -rhioE "#[0-9a-fA-F]{6}\b" --include="*.css" "${SCAN_PATHS[@]}" 2>/dev/null | tr 'A-F' 'a-f' | sort -u || true)
  DRIFT_COUNT=0
  while IFS= read -r hx; do
    [[ -z "$hx" ]] && continue
    if [[ -n "$CODE_HEX" ]] && ! grep -qxF -- "$hx" <<<"$CODE_HEX"; then
      emit "design-md-drift" "warning" "$DESIGN_MD" "" "DESIGN.md claims color $hx but no CSS token declares it — the brief has drifted from (or never matched) the code" "Reconcile: fix DESIGN.md with the design-md skill, or add the token"
      DRIFT_COUNT=$((DRIFT_COUNT + 1))
    fi
  done <<< "$BRIEF_HEX"
  echo "${DIM}  DESIGN.md found at ${DESIGN_MD}; ${DRIFT_COUNT} claimed color(s) absent from code tokens${RESET}"
else
  echo "${DIM}  no design.md / DESIGN.md${RESET}"
fi

# ─── 7. property → token-family correctness (opt-in; designer-owned rules) ────────
# The semantic error grep can't see: a VALID, declared token used on the WRONG
# property family (color: var(--color-container)). The which-family-on-which-property
# logic is DESIGN intent, so it lives in a designer-owned rules file — not this script.
# No rules file → no-op, so the zero-config default is preserved. Delegates to
# check-property-tokens.py (handles glob property families, prefix tokens, alias remap,
# per-line ignore, and a stale-rule drift guard). Findings are warning/info only, so an
# opt-in never flips a green CI build red.
echo "${DIM}[7/9] checking property→token-family rules (if configured)…${RESET}"
PROP_RULES=""
for cand in design-system/lint/colors.json .storybook/lint/colors.json; do
  [[ -f "$cand" ]] && { PROP_RULES="$cand"; break; }
done
PROP_COUNT=0
if [[ -n "$PROP_RULES" ]] && [[ -f "$SCRIPT_DIR/check-property-tokens.py" ]]; then
  # The detector already prints the exact `kind\tsev\tfile\tline\tmsg\tfix` shape emit() uses,
  # so append straight to the findings file. Do NOT pipe through `read -r … IFS=$'\t'`: a tab IFS
  # collapses consecutive tabs (tab is whitespace), so a finding with empty file+line (e.g. the
  # suppression tally) would shift its columns left and corrupt the JSON.
  PROP_OUT=$(python3 "$SCRIPT_DIR/check-property-tokens.py" --rules "$PROP_RULES" "${SCAN_PATHS[@]}" 2>/dev/null || true)
  if [[ -n "$PROP_OUT" ]]; then
    printf '%s\n' "$PROP_OUT" >> "$TMP_FINDINGS"
    PROP_COUNT=$(printf '%s\n' "$PROP_OUT" | grep -c . || true)
  fi
  echo "${DIM}  rules: ${PROP_RULES}; ${PROP_COUNT} finding(s)${RESET}"
else
  echo "${DIM}  no design-system/lint/colors.json — skipped (zero-config default)${RESET}"
fi

# ─── 8. stylelint (optional) ────────────────────────────────────────────────────
# stylelint loads the project's config and runs its own binary: never on a project nobody trusted
[[ "${SB_STATIC_ONLY:-}" == "1" ]] && NO_STYLELINT=true
if ! $QUICK && ! $NO_STYLELINT; then
  echo "${DIM}[8/9] running stylelint if configured…${RESET}"
  if [[ -f .stylelintrc ]] || [[ -f .stylelintrc.json ]] || [[ -f .stylelintrc.yml ]] || [[ -f stylelint.config.js ]] || [[ -f stylelint.config.mjs ]]; then
    if command -v npx >/dev/null 2>&1; then
      while IFS= read -r line; do
        # parse stylelint compact output: file:line:col warning rule
        file=$(echo "$line" | cut -d: -f1)
        lineno=$(echo "$line" | cut -d: -f2)
        msg=$(echo "$line" | cut -d: -f4- | sed 's/^ *//')
        [[ -z "$msg" ]] && continue
        emit "stylelint" "warning" "$file" "$lineno" "$msg" ""
      done < <(npx --no -- stylelint "**/*.css" --formatter compact 2>/dev/null | head -50 || true)
    fi
  else
    echo "${DIM}  no stylelint config found, skipping${RESET}"
  fi
fi

# ─── 9. semantic sub-agent prompt (emit only) ───────────────────────────────────
if ! $QUICK && $EMIT_PROMPT; then
  echo "${DIM}[9/9] emitting semantic-check sub-agent prompt…${RESET}"
  echo
  echo "${BOLD}SEMANTIC SUB-AGENT PROMPT${RESET} (dispatch to validate naming drift, scale clarity, token nomenclature):"
  echo "────────────────────────────────────────────────────────────────────"
  cat <<'EOF'
You are reviewing design tokens for a project. Read .storybook/design-system-health.json (the deterministic findings already in there) and then read the project's CSS files declaring tokens (look in src/**/*.css and any @theme blocks).

Check for these semantic issues that deterministic grep misses:

1. NAMING DRIFT — pairs of tokens with similar values but inconsistent names
   (e.g., --color-blue-500 and --primary-blue both equal #2563eb)
2. SEMANTIC vs PRESENTATIONAL — tokens named after the value (color-red-7) instead of the role (color-destructive)
3. SCALE NAMING — inconsistent scale naming (size-1/2/3 mixed with size-sm/md/lg)
4. SHADCN/V4 STYLE CONFLICT — both shadcn HSL channels AND Tailwind v4 @theme in the same project (one should win)

For each issue, output:
- File: <path>:<line>
- Kind: naming-drift | semantic-vs-presentational | scale-naming | style-conflict
- Severity: warning | info
- Message: <one sentence>
- Fix: <one sentence suggested change>

Output as JSON array matching the HealthFinding shape so it can merge into design-system-health.json.
Under 300 words.
EOF
  echo "────────────────────────────────────────────────────────────────────"
  echo
fi

# ─── icon-consistency: the icon layer, judged on drift ───────
# One project-level finding, from the shared icon scan: warning when an icon package is imported
# directly from 10+ files, no wrapper is declared in .storybook/workbench.json, and sizes or stroke
# widths drift; info otherwise. "No wrapper" alone is never the finding. Vendored beside this script
# in an export, shared/scripts in the repo. Node missing or no icon package: the check does not run,
# and CHECKS_RUN says so by leaving it out.
ICONS_RAN=false
ICON_USAGE=""
for cand in "$SCRIPT_DIR/icon-usage.mjs" "$SCRIPT_DIR/../../../shared/scripts/icon-usage.mjs"; do
  [[ -f "$cand" ]] && { ICON_USAGE="$cand"; break; }
done
if [[ -n "$ICON_USAGE" ]] && command -v node >/dev/null 2>&1; then
  ICON_JSON=$(node "$ICON_USAGE" . --json 2>/dev/null || true)
  ICON_ROW=$(printf '%s' "$ICON_JSON" | python3 -I -c '
import json, sys
try: d = json.load(sys.stdin)
except Exception: sys.exit(0)
f = d.get("finding")
if f: print("\t".join([f["kind"], f["severity"], "package.json", "", f["message"], f["fix"]]))
' 2>/dev/null)
  if [[ -n "$ICON_ROW" ]]; then
    printf '%s\n' "$ICON_ROW" >> "$TMP_FINDINGS"
    ICONS_RAN=true
  fi
fi

fi  # the project-wide checks, which --files skips

# ─── write JSON output ──────────────────────────────────────────────────────────
mkdir -p "$(dirname "$OUT_PATH")"

if [[ -n "$DL_TOOL" ]]; then
  # "design-lint 0.2.0 (pinned opt-in: <config>)": export-run.mjs reads the tool and the install from it
  CHECKS_RUN="$DL_TOOL (pinned opt-in: $DL_CONFIG), raw-spacing, undefined-token"
elif $DESIGN_LINT; then
  CHECKS_RUN="design-lint (source rules), raw-spacing, undefined-token"
else
  CHECKS_RUN="raw-color, palette-class, raw-spacing, undefined-token (regex fallback)"
fi
$CSS_RAN && CHECKS_RUN="$CHECKS_RUN, css-rules"
$FILES_MODE || CHECKS_RUN="$CHECKS_RUN, scale-gap, unused-token, stale-inventory, design-md"
[[ -n "${PROP_RULES:-}" ]] && CHECKS_RUN="$CHECKS_RUN, property-token-family"
$FILES_MODE || $NO_STYLELINT || $QUICK || CHECKS_RUN="$CHECKS_RUN, stylelint"
$CONTRACTS_RAN && CHECKS_RUN="$CHECKS_RUN, contract-drift, contract-coverage, contract-gap"
${ICONS_RAN:-false} && CHECKS_RUN="$CHECKS_RUN, icon-consistency"
$EMIT_PROMPT && CHECKS_RUN="$CHECKS_RUN, semantic-prompt"

NOW=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
USER_NAME=$(whoami)

# Every row passes through one module, whichever rule wrote it, so a field reads the same on each path.
META="$ADDON_DIR/finding-meta.mjs"
if ! command -v node >/dev/null 2>&1 || [[ ! -f "$META" ]]; then
  emit "finding-meta-not-run" "warning" "" "" "A dynamic token name still counts as undeclared: node or finding-meta.mjs is missing" "Install node"
  META=""
fi

# A grade per component file, from this report and the inventory and usage reports beside it (grades.mjs).
GRADES=""
for cand in "$SCRIPT_DIR/grades.mjs" "$SCRIPT_DIR/../../../shared/scripts/grades.mjs"; do [[ -f "$cand" ]] && { GRADES="$cand"; break; }; done
command -v node >/dev/null 2>&1 || GRADES=""
SB_TW_NOTES="${TW_NOTE:-}"$'\n'"${TW_NOTE2:-}" SB_DESIGN_LINT_META="$DL_META" SB_FILES_MODE="$FILES_MODE" python3 -I - "$TMP_FINDINGS" "$OUT_PATH" "$NOW" "$USER_NAME" "$CHECKS_RUN" "$META" "$GRADES" "$FILE_SCOPE" <<'PYEOF'
import collections, json, os, subprocess, sys
findings_file, out_path, now, user, checks, meta, grades_mjs, file_scope_py = sys.argv[1:]
findings = []
with open(findings_file) as f:
    for raw in f:
        raw = raw.rstrip('\n')
        if not raw:
            continue
        parts = raw.split('\t')
        while len(parts) < 8:
            parts.append('')
        kind, sev, file, line, message, fix, value, prop = parts[:8]
        item = {'kind': kind, 'severity': sev, 'message': message}
        if file:    item['file'] = file
        if line:    item['line'] = int(line) if line.isdigit() else line
        if fix:     item['fix'] = fix
        if value.strip(): item['value'] = value.strip()
        if prop:    item['prop'] = prop
        findings.append(item)

# A token source is not a value use. Three shapes, for the colour kinds of either path (regex or design-lint):
# 1. a plain module (.ts/.js) that calls no CSS-in-JS API, on a line that only holds a literal entry (`accent: "oklch(…)",`,
#    `'#D32D20',`, `const BRAND = "#0f766e";`): data (a palette, a preset, a scenario's input) whose paint site, if any,
#    is elsewhere. An expression (`ctx.fillStyle = "#000"`, `dark ? '#fff' : '#000'`) still counts.
# 2. `<meta name="theme-color">` and `themeColor`: the browser chrome's colour, which no CSS token can set.
# 3. an attribute selector (`[stroke='#ccc']`): it matches a library's colour to replace it, and paints nothing.
# limit: a plain module whose colours a component paints with style={{ color: x }} is left out too; the paint site
# holds no literal, so source text cannot see that use either way.
import re
COLOUR_KINDS = {'raw-color', 'no-raw-color', 'no-style-color'}
CSS_IN_JS = re.compile(r'\b(css|keyframes|injectGlobal|createGlobalStyle)\s*[`(]|\bstyled\b')
RAW = re.compile(r'(?<![0-9A-Za-z&])#[0-9a-fA-F]{3,8}(?![0-9A-Za-z-])|\b(rgba?|hsla?|oklch|oklab)\(\s*[0-9.]')
_LIT = r'''["'`][^"'`]*["'`]'''
DATA_LINE = re.compile(r'''^\s*(?:(?:export\s+)?const\s+\w+(?:\s*:\s*\w+)?\s*=\s*|["']?[\w$-]+["']?\s*:\s*)?\[?\s*''' + _LIT + r'''(?:\s*,\s*''' + _LIT + r''')*\s*[\]})]*\s*[,;]?\s*(?://.*)?$''')
ATTR = re.compile(r'\[[\w-]+=[\'"]?(#[0-9a-fA-F]{3,8}|(rgba?|hsla?)\([^)]*\))[\'"]?\]')
def only_in(f, line, rx):
    """The finding's colour sits only in spans rx matches. A regex-path record holds one colour in `value`, so a line with a
    fallback and a real colour keeps the real one; with no value, no colour may be left on the line."""
    if not rx.search(line): return False
    rest = rx.sub('', line)
    return f['value'] not in rest if f.get('value') else not RAW.search(rest)
_text = {}
def _lines(path):
    # the path comes from a finding row, so it is project text: read only a regular file, not a link,
    # inside the project, at most 4 MB (a forged row naming /dev/zero is not read)
    if path not in _text:
        _top = os.path.realpath('.')
        try:
            _real = os.path.realpath(path)
            _ok = (not os.path.islink(path) and os.path.isfile(path) and os.path.getsize(path) <= 4 << 20
                   and (_real == _top or _real.startswith(_top + os.sep)))
            _text[path] = open(path, encoding='utf-8', errors='replace').read() if _ok else None
        except OSError: _text[path] = None
    return _text[path]
def token_source(f):
    if f['kind'] not in COLOUR_KINDS or not f.get('file') or not isinstance(f.get('line'), int): return False
    text = _lines(f['file'])
    if text is None: return False
    lines = text.split('\n')
    line = lines[f['line'] - 1] if f['line'] <= len(lines) else ''
    if re.search(r'theme-?[cC]olor', line): return True
    if only_in(f, line, ATTR): return True
    return bool(re.search(r'\.(ts|js|mjs|cjs)$', f['file'])) and not CSS_IN_JS.search(text) and bool(DATA_LINE.match(line))
# The same data-line rule for a number: `horizontal: { width: 0.875, height: 0.7 },` in a plain module is an entry
# of a data table (a ratio, a fixture), not a style. A class string in a module (`"min-h-[52px]"`) is not a literal row.
NUM_KINDS = {'raw-spacing', 'raw-size', 'raw-type', 'raw-offset', 'raw-radius'}
_KV = r'''["']?[\w$-]+["']?\s*:\s*-?[\d.]+'''
NUM_DATA_LINE = re.compile(r'''^\s*(?:["']?[\w$-]+["']?\s*:\s*)?\{?\s*''' + _KV + r'''(?:\s*,\s*''' + _KV + r''')*\s*\}?\s*[,;]?\s*(?://.*)?$''')
def data_number(f):
    if f['kind'] not in NUM_KINDS or ' literal (' not in f.get('message', '') or not isinstance(f.get('line'), int): return False
    if not re.search(r'\.(ts|js|mjs|cjs)$', f.get('file', '')): return False
    text = _lines(f['file'])
    if text is None or CSS_IN_JS.search(text): return False
    lines = text.split('\n')
    return f['line'] <= len(lines) and bool(NUM_DATA_LINE.match(lines[f['line'] - 1]))
# Four more shapes that are no style value (round 3). Each reads the finding's own line of a non-CSS file.
# 1. a JS call argument: the number sits in an object a method call takes, `u!.setCursor({ left: -10 })`, also
#    when the call opens on a line above or the object is a value inside it (`newContext({ viewport: { height: 900 } })`).
#    A styled, StyleSheet or stylex call is a style. limit: up to 30 lines back, braces in strings counted.
# 2. an image's intrinsic size: a bare width or height on a line that names an image file
#    (`'/images/app-rig.webp': { width: 889, height: 1837 }`), as <img width="170"> is.
# 3. a class quoted in prose: in a code span of a string (`\`text-[17px]\`` in a template, "`p-[13px]`" in a string).
# 4. an issue number: a hex of digits only (#457, #386) on a line that reads as text (four lowercase words in a row).
# 5. a colour that is only a var() fallback (`var(--v3-accent, #8b6a3a)`): the token is the value. An undeclared name is
#    reported as undefined-token, so the fallback is not counted twice.
LIT = re.compile(r' (literal|class) \((.*)\) — ')
CALL_OPEN = re.compile(r'(?:^|[^\w$.])([A-Za-z_$][\w$]*)[!?]?\??\.[A-Za-z_$][\w$]*\(\s*$')
IMAGE_FILE = re.compile(r'\.(png|jpe?g|webp|avif|gif|svg)\b', re.I)
def _line_of(f):
    if not isinstance(f.get('line'), int) or not f.get('file') or f['file'].endswith('.css'): return None, None
    text = _lines(f['file'])
    lines = text.split('\n') if text is not None else []
    return (lines, lines[f['line'] - 1]) if 0 < f['line'] <= len(lines) else (None, None)
def _value(f):
    m = LIT.search(f.get('message', ''))
    return m and (m.group(1), m.group(2))
def _opener(f):
    """The text before each object a number literal is in, inner first, walking out of objects and lists it is a value in."""
    v = _value(f)
    if f['kind'] not in NUM_KINDS or not v or v[0] != 'literal': return []
    lines, line = _line_of(f)
    if line is None: return []
    col = line.find(re.split(r'["\']?\s*:', v[1])[0])
    depth, path = 0, []
    for i in range(f['line'] - 1, max(-1, f['line'] - 31), -1):
        part = lines[i][:col] if i == f['line'] - 1 else lines[i]
        for j in range(len(part) - 1, -1, -1):
            if part[j] == '}': depth += 1
            elif part[j] == '{':
                if depth:
                    depth -= 1
                    continue
                path.append(part[:j].rstrip())
                # an object that is a value in an outer object or list: read the outer one; anything else ends the walk
                if not path[-1].endswith((':', ',', '[')): return path
    return []
def call_argument(f):
    m = CALL_OPEN.search((_opener(f) or [''])[-1])
    return bool(m) and m.group(1) not in ('styled', 'StyleSheet', 'stylex')
# 8. a library config prop (b14): the number sits in an object a JSX prop takes, `<AreaChart margin={{ top: 20 }}>`,
#    also nested (`grid={{ inner: { bottom: 7 } }}`): a chart or library setting, not a style. A prop named style, sx,
#    css, class or *Style (`contentStyle={{ top: 4 }}`) is a style, and so is a key so named on the way out
#    (`slotProps={{ paper: { sx: { top: 4 } } }}`). Only an offset or size key (top, left, width, …): a type, radius or
# spacing value (`tick={{ fontSize: 11 }}`) paints, so it stays. limit: an object in an array prop
#    (`data={[{ top: 5 }]}`) and a prop object held in a const are not read; upgrade: read the JSX with a parser.
JSX_PROP_OPEN = re.compile(r'(?:^|\s)([A-Za-z_$][\w$-]*)=\{$')
STYLE_NAME = re.compile(r'(?i)style|css|sx|class')
def config_prop(f):
    path = _opener(f) if f['kind'] in ('raw-offset', 'raw-size') else []
    m = path and JSX_PROP_OPEN.search(path[-1])
    return bool(m) and not STYLE_NAME.search(m.group(1)) and not any(STYLE_NAME.search(re.sub(r'.*?([\w$-]*)["\']?\s*:$', r'\1', b)) for b in path[:-1])
def image_size(f):
    v = _value(f)
    if f['kind'] != 'raw-size' or not v or not re.fullmatch(r'(width|height)["\']?\s*:\s*\d+', v[1]): return False
    _, line = _line_of(f)
    return line is not None and bool(IMAGE_FILE.search(line))
def prose_spans(line):
    line = re.sub(r'\\`.*?\\`', '', line)
    return re.sub(r'"[^"\n]*"|\'[^\'\n]*\'', lambda m: re.sub(r'`[^`]*`', '', m.group(0)), line)
def prose_class(f):
    v = _value(f)
    if not v or v[0] != 'class': return False
    _, line = _line_of(f)
    return line is not None and v[1] in line and v[1] not in prose_spans(line)
FALLBACK = re.compile(r'var\(\s*--[\w-]+\s*,[^()]*\)')
def fallback_colour(f):
    if f['kind'] != 'raw-color': return False
    _, line = _line_of(f)
    return line is not None and only_in(f, line, FALLBACK)
# 7. a row of a data table in a .tsx or .jsx file: `width: 160,` alone on its line, in an object that is an element
#    of an array a const, let or var holds (`const COLUMNS: ColumnDef[] = [{ id: "a", width: 160 }]`): a column setting,
#    not a style. A name with style, css or sx in it, or an array in a style={[…]} prop, is still a style.
# limit: braces in strings are counted, 200 lines back at most; upgrade: read the enclosing object with a parser.
DECL_ARRAY = re.compile(r'(?:^|[^\w$.])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*$')
def table_row(f):
    if f['kind'] not in NUM_KINDS or ' literal (' not in f.get('message', '') or not re.search(r'\.(tsx|jsx)$', f.get('file', '')): return False
    lines, line = _line_of(f)
    if line is None or not NUM_DATA_LINE.match(line): return False
    want, depth = ['{', '['], 0
    for i in range(f['line'] - 1, max(-1, f['line'] - 201), -1):
        part = lines[i][:len(line) - len(line.lstrip())] if i == f['line'] - 1 else lines[i]
        for j in range(len(part) - 1, -1, -1):
            c = part[j]
            if c in '}]': depth += 1
            elif c in '{[':
                if depth:
                    depth -= 1
                    continue
                if c != want.pop(0): return False
                if not want:
                    m = DECL_ARRAY.search(part[:j])
                    return bool(m) and not re.search(r'(?i)style|css|sx', m.group(1))
    return False
# 6. an id selector: `querySelector('#fab')`, `closest("#add")`: a DOM query names an element, it paints nothing.
SELECTOR = re.compile(r'''\b(?:querySelector(?:All)?|closest|matches)\s*(?:<[^>()]*>)?\(\s*(["'`])[^"'`]*\1''')
def id_selector(f):
    if f['kind'] not in ('raw-color', 'no-raw-color'): return False
    _, line = _line_of(f)
    return line is not None and only_in(f, line, SELECTOR)
def issue_number(f):
    if f['kind'] not in ('raw-color', 'no-raw-color'): return False
    _, line = _line_of(f)
    if line is None: return False
    # `(Bug #225695)`: this value, of digits only, right after an issue word is a number, whatever else the line holds
    v = str(f.get('value') or '').strip()
    if re.fullmatch(r'#\d+', v) and re.search(r'(?i)\b(?:bugs?|issues?|pr|pull request|tickets?|fix(?:es|ed)?|close[sd]?|see|refs?)\s+' + v + r'(?![0-9A-Za-z-])', line): return True
    hexes = re.findall(r'(?<![0-9A-Za-z&])#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9A-Za-z-])', line)
    if not hexes or not all(h.isdigit() for h in hexes) or re.search(r'\b(rgba?|hsla?|oklch|oklab)\(', line): return False
    # `Bootstrap Icons #1169` holds no four lowercase words, but a 3- or 4-digit hex of digits only is a colour only in
    # a value position: after `:`, `=` or `[` (a quote may come between) or after `, "` in a list. `#fff8` has a letter.
    return bool(re.search(r'\b[a-z]+ [a-z]+ [a-z]+ [a-z]+\b', line)) or all(
        len(h) <= 4 and not re.search(r'''(?:[:=\[]\s*["'`]?|,\s*["'`])#''' + h + r'(?![0-9A-Za-z-])', line) for h in hexes)
sources = [f for f in findings if token_source(f)]
data = [f for f in findings if data_number(f)]
findings = [f for f in findings if not token_source(f) and not data_number(f)]
not_values = {}
for name, rule in (('call arguments (an object a method call takes)', call_argument), ('image sizes (a width or height beside an image file)', image_size),
                   ('classes quoted in prose (a code span in a string)', prose_class), ('issue numbers (#457 in text)', issue_number),
                   ('colours that are only a var() fallback', fallback_colour), ('id selectors (#name in a querySelector, closest or matches string)', id_selector),
                   ('data table rows (a number in an object of an array a const holds, in a .tsx or .jsx file)', table_row),
                   ('config props (an offset or size number in an object a JSX prop takes that is not style, sx, css, class or *Style, such as a chart margin)', config_prop)):
    hit = [f for f in findings if rule(f)]
    if hit: not_values[name] = len(hit)
    findings = [f for f in findings if not rule(f)]

# Source rules judge app and mounted files only: a finding in a
# story, a test, a factory, the init scaffold or a .storybook/ file is not app code. One rule, in file_scope.py. An
# unused token and a stale inventory name the file the fact is about (the token sheet, the report), not code judged.
limits = ['Source text only: a value that code builds at run time is not seen. A JSX width= or height= attribute (<img width="170">) is the element\'s intrinsic size, not a style value, and is not read.']
if data:
    limits.append('%d numbers in a plain module were read as data, not style values: a line that only holds key: number entries, in a .ts or .js file with no CSS-in-JS call.' % len(data))
if not_values:
    limits.append('Read as no style value: ' + ', '.join('%d %s' % (n, k) for k, n in not_values.items()) + '.')
# --with-design-lint: why the pinned design-lint did not run, or what it did not measure (design-lint-run.mjs --meta)
if os.environ.get('SB_DESIGN_LINT_META'):
    try: limits += [l for l in open(os.environ['SB_DESIGN_LINT_META']).read().splitlines()[1:] if l]
    except OSError: pass
limits += [l for l in os.environ.get('SB_TW_NOTES', '').splitlines() if l]  # no installed tailwindcss theme read
limits.append('A bare number that code multiplies by a grid unit (`padding: 1` read as theme.spacing.gridSize * padding) reads as a raw value: source text cannot tell a multiplier from a length.')
if sources:
    limits.append('%d raw colours were read as token sources, not value uses: a plain module with no CSS-in-JS call (a palette, a preset, an input), a theme-color, or an attribute selector that matches a colour.' % len(sources))
ABOUT_A_FILE = {'unused-token', 'stale-inventory'}
for f in findings:  # one spelling of a project path: src/a.tsx, never ./src/a.tsx (a scan of "." prefixes it)
    if isinstance(f.get('file'), str) and f['file'].startswith('./'): f['file'] = f['file'][2:]
if file_scope_py:
    sys.path.insert(0, os.path.dirname(file_scope_py))
    import file_scope
    profile, profile_limits = file_scope.stored_profile('.')
    limits += profile_limits
    # --files judges the files it was given (the graduation gate names an explore file in .storybook/)
    kept = findings if os.environ.get('SB_FILES_MODE') == 'true' else [
        f for f in findings if not f.get('file') or f['kind'] in ABOUT_A_FILE
        or file_scope.scope_of(os.path.relpath(f['file']), profile) in ('app', 'mounted')]
    if len(kept) < len(findings):
        limits.append('%d findings in story, test, scaffold or workbench files were left out: source rules judge app and mounted files only (file_scope.py).' % (len(findings) - len(kept)))
    findings = kept
    # (O1963) a vendored file (file_scope.vendored) is not the app's own code: no values record, so the colours task
    # and the colour plan count the same records
    if os.environ.get('SB_FILES_MODE') != 'true':
        vend = collections.Counter(f['file'] for f in findings if f.get('file') and f['kind'] not in ABOUT_A_FILE
                                   and file_scope.vendored(os.path.relpath(f['file'])))
        if vend:
            findings = [f for f in findings if f.get('file') not in vend or f['kind'] in ABOUT_A_FILE]
            top = sorted(vend.items(), key=lambda x: (-x[1], x[0]))
            limits.append('%d vendored file%s left out (%d findings): a minified build (.min.css), a vendor or third-party folder, or a library copied under public/ or static/ is not the app\'s own code (file_scope.py vendored). %s%s.' % (
                len(top), '' if len(top) == 1 else 's', sum(vend.values()), ', '.join('%s (%d)' % x for x in top[:5]), ' and %d more' % (len(top) - 5) if len(top) > 5 else ''))
    # A kit's theme (ChakraProvider value={defaultSystem}) declares its tokens in a package, which no rule reads.
    # On kit-theme alone, "declared" is unknown, so undefined and unused tokens are not measured, not zero.
    # With kit-theme in a list, a var() can still name a kit token: undefined-token is not measured. The
    # project's own declared tokens are real, so unused-token stays measured.
    source = profile.get('tokenSource')
    if source == 'kit-theme' or (isinstance(source, list) and 'kit-theme' in source):
        off = ('undefined-token', 'unused-token') if source == 'kit-theme' else ('undefined-token',)
        findings = [f for f in findings if f['kind'] not in off]
        checks = ','.join(c for c in checks.split(',') if not c.strip().startswith(off))
        if source == 'kit-theme':
            limits.append('undefined-token and unused-token are not measured: profile.tokenSource is kit-theme, and the kit package that declares the tokens is not read.')
        else:
            limits.append('undefined-token is not measured: profile.tokenSource includes kit-theme, and the kit package that declares its tokens is not read, so a var() may name a token the kit declares. unused-token stays measured: it judges the project\'s own declared tokens.')
else:
    limits.append('scope not measured: file_scope.py was not found, so a finding in a story, a test or a .storybook/ file may be counted.')

errors   = sum(1 for f in findings if f['severity'] == 'error')
warnings = sum(1 for f in findings if f['severity'] == 'warning')
info     = sum(1 for f in findings if f['severity'] == 'info')

# Which code this report measured. No git, or no commit yet: None.
# `dirty` leaves .storybook/ out, because the reports themselves are written there.
# The repo is untrusted: file_scope.git_state runs git with no global config, no fsmonitor, no hooks, no filter.
if file_scope_py:
    commit, dirty, git_limits = file_scope.git_state('.')
    limits += git_limits
else:
    commit, dirty = None, None
    limits.append('commit and dirty are not measured: file_scope.py was not found.')
report = {
    'generatedAt': now,
    'ranBy':       user,
    'commit':      commit,
    'dirty':       dirty,
    'limits':      limits,
    'findings':    findings,
    'summary':     {
        'total':     len(findings),
        'errors':    errors,
        'warnings':  warnings,
        'info':      info,
        'checksRun': [c.strip() for c in checks.split(',')],
    },
}

# Atomic write (temp → os.replace) so an interrupted run never leaves a half-JSON —
# matches the resume-protocol guarantee the other discovery scripts make.
# The temp name is one nobody can plant a link at, in a repo that a person only cloned.
import tempfile
_fd, _tmp = tempfile.mkstemp(dir=os.path.dirname(out_path) or ".", prefix=".health-")
with os.fdopen(_fd, 'w') as o:
    json.dump(report, o, indent=2)
os.chmod(_tmp, 0o644)
if meta and subprocess.run(["node", meta, _tmp]).returncode == 0:
    report = json.load(open(_tmp))
# One order, whatever order the steps finished in (R6): three runs on one tree gave the same findings in
# three orders, so `refresh-usage.sh --check` called the file stale right after a refresh. Sorted by file,
# line, kind, then the rest; finding-meta.mjs adds `notJudged`, so both arrays are sorted after it ran.
def _order(x):
    ln = x.get('line')
    return (x.get('file') or '', ln if isinstance(ln, int) else 10**9, str(ln or ''), x.get('kind') or '', json.dumps(x, sort_keys=True))
for _k in ('findings', 'notJudged'):
    if isinstance(report.get(_k), list):
        report[_k] = sorted(report[_k], key=_order)
with open(_tmp, 'w') as o:
    json.dump(report, o, indent=2)
# Last, so a grade reads the findings in their final form. With no node, or a crash, the report has no grades.
if grades_mjs: subprocess.run(["node", grades_mjs, _tmp, os.path.dirname(out_path) or "."])
s = report['summary']
os.replace(_tmp, out_path)

# The absolute path: a relative ".storybook/…" read as a path in the reader's folder, not the scanned project's.
print(f"\n✓ Wrote {os.path.abspath(out_path)} — {s['total']} findings ({s['errors']} errors, {s['warnings']} warnings, {s['info']} info)")
sys.exit(1 if s['errors'] else 0)
PYEOF
# Exit non-zero if any errors. The report decides this: a row the module moved out no longer counts.
exit $?
