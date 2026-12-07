#!/usr/bin/env bash
# design-check.sh — run the checks that fit the task, locally, and print one verdict.
#
#   design-check.sh --scope files a.tsx b.css   component work: the source rules and the index rules on
#                                               these files, about 1 s
#   design-check.sh --scope system              an audit, or design-system work: every check, the
#                                               inventory, the report and the stories
#   design-check.sh                             auto: the files git says changed. If a theme source,
#                                               design-system/ or DESIGN.md changed, it runs system
#
#   --no-write      leave the project's reports alone: no inventory refresh, and the health report goes to
#                   a temp file. The one line in the receipts log is still written.
#   --static        run no code from the project: no oxlint config and no stories. The built-in rules only.
#                   This is the default until the project is trusted, for a hook and for a run by hand.
#   --trust         let this script and the hooks run this project's oxlint config and stories. Stored outside
#                   the repo. A person must confirm it in a terminal: with no terminal it refuses and writes
#                   nothing. In CI, add the checkout's real path to the list in a setup step.
#   --fast          leave out the stories and the usage scan (the Stop hook uses this)
#   --if-changed    say nothing and exit 0 if no changed file is newer than the last turn-end run. An
#                   after-edit run does not count: it checks one file and cannot stop the turn.
#   --new-only      judge this change: leave out what is old, say how many, and exit 1 only on what is left.
#                   Old means in the baseline if the project has one, and otherwise in code this change did
#                   not touch. A token this change removed still counts in a file it did not touch.
#   --baseline write  accept every finding of today as old, in .storybook/audit/check-baseline.json. Commit
#                   that file. The verdict of a --new-only run shows how many rows it accepts.
#
# Run from the project root. Each run appends one line to .storybook/audit/check-runs.jsonl, so a person
# can see that it ran. Exit: 0 no errors · 1 an error · 2 bad invocation.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ADDON_DIR="$SCRIPT_DIR"
[[ -f "$SCRIPT_DIR/component-rules.mjs" ]] || ADDON_DIR="$(cd "$SCRIPT_DIR/../../../shared/addons/sb-tokens" 2>/dev/null && pwd)"
# An exported sb-health carries a few addon modules, and not the CLI. In the package, sb-setup sits beside it.
PANEL_CLI="$ADDON_DIR/cli.mjs"
[[ -f "$PANEL_CLI" ]] || PANEL_CLI="$SCRIPT_DIR/../../sb-setup/addons/sb-tokens/cli.mjs"
RECEIPTS=".storybook/audit/check-runs.jsonl"
# .git/config is the project's own, and a hook runs no project code until a person trusts it. `git diff` can
# run a filter or textconv driver, a monitor and a hook from there, and no flag turns the filters off. So what
# changed comes from comparing HEAD's blobs with the files: `ls-tree`, `ls-files` and `cat-file` run none of them.
# GIT_ALLOW_PROTOCOL names no protocol, so no transport runs: git applies it before a repo's own protocol.<name>.allow
#
export GIT_NO_LAZY_FETCH=1 GIT_OPTIONAL_LOCKS=0 GIT_ALLOW_PROTOCOL=none
SAFE_GIT=(git -c core.fsmonitor=false -c core.hooksPath=/dev/null)
CHANGES_PY='
import difflib,hashlib,json,os,signal,stat,subprocess,sys
signal.alarm(20)
def git(*a):
    r=subprocess.run(["git","-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null","-c","protocol.allow=never",*a],capture_output=True)
    return r.stdout if r.returncode==0 else None
# A partial clone fetches missing blobs with a command from its config, and an old git ignores the variable that stops it.
# git makes a remote a promisor with remote.<name>.promisor alone, so both are refused (as file_scope.py does)
if git("config","--get","extensions.partialclone") or git("config","--get-regexp",r"^remote\..*\.promisor$"): sys.exit(3)
blob={}
if git("rev-parse","--verify","--quiet","HEAD^{commit}") is not None:
    tree=git("ls-tree","-r","-z","HEAD")
    if tree is None: sys.exit(3)
    for row in tree.split(b"\0"):
        if not row: continue
        meta,name=row.split(b"\t",1); mode,kind,sha=meta.split()
        if mode in (b"100644",b"100755"): blob[name.decode("utf8","surrogateescape")]=sha.decode()
def uid(data,sha): return (hashlib.sha256 if len(sha)==64 else hashlib.sha1)(b"blob %d\0"%len(data)+data).hexdigest()
added={}
for name,sha in blob.items():
    if not name.endswith((".tsx",".jsx",".ts",".js",".css",".md",".astro")): continue
    try: st=os.lstat(name)
    except OSError: continue
    if not stat.S_ISREG(st.st_mode): continue
    if st.st_size>2_000_000: added[name]=None; continue   # too big to compare, so all of it counts as new
    with open(name,"rb") as f: data=f.read()
    if uid(data,sha)==sha or uid(data.replace(b"\r\n",b"\n"),sha)==sha: continue
    old=git("cat-file","blob",sha) or b""
    a=old.decode("utf8","replace").splitlines(); b=data.decode("utf8","replace").splitlines()
    if len(a)>5000 or len(b)>5000: added[name]=None; continue
    lines=[]
    for op,i1,i2,j1,j2 in difflib.SequenceMatcher(None,a,b,autojunk=False).get_opcodes():
        if op in ("insert","replace"): lines+=range(j1+1,j2+1)
    added[name]=lines
index=(git("ls-files","-z") or b"").decode("utf8","surrogateescape").split("\0")
others=(git("ls-files","--others","--exclude-standard","-z") or b"").decode("utf8","surrogateescape").split("\0")
new=sorted({p for p in index+others if p and p not in blob and os.path.lexists(p)})
if sys.argv[1:]==["names"]:
    sys.stdout.reconfigure(errors="surrogateescape")
    print("\n".join(sorted({*added,*new})))
else: json.dump({"added":added,"new":new},sys.stdout)
'

SCOPE=auto FAST=false IF_CHANGED=false NO_WRITE=false NEW_ONLY=false BASELINE_WRITE=false FILES=() NOTES=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --scope)      SCOPE="${2:-}"; shift 2 ;;
    --fast)       FAST=true; shift ;;
    --no-write)   NO_WRITE=true; export SB_NO_WRITE=1; shift ;;
    --new-only)   NEW_ONLY=true; export SB_NEW_ONLY=1; shift ;;
    --baseline)   [[ "${2:-}" == write ]] || { echo "design-check: --baseline takes one word: write" >&2; exit 2; }
                  BASELINE_WRITE=true; SCOPE=system; export SB_BASELINE_WRITE=1; shift 2 ;;
    --static)     export SB_STATIC_ONLY=1; shift ;;
    --trust)      # Trust runs this project's code on every hook, so injected project text must not grant it.
                  # An agent's shell has no terminal, so it stops here.
                  # A path with a newline would be two lines in the list, so it is never trusted. The x keeps a
                  # trailing newline, which plain command substitution would strip.
                  project_path="$(pwd -P; printf x)"; project_path="${project_path%$'\n'x}"
                  if [[ "$project_path" == *[[:cntrl:]]* ]]; then
                    echo "design-check: this path holds a control character, so it cannot be trusted." >&2; exit 3
                  fi
                  # Trust names a path, so a folder another user made at that path would inherit it:
                  # only a folder you own is trusted, and the check below asks the same again on every run.
                  if [[ ! -O . ]]; then
                    echo "design-check: you do not own this folder, so it cannot be trusted." >&2; exit 3
                  fi
                  if [[ ! -t 0 ]]; then
                    echo "design-check: --trust needs a person at a terminal, so nothing changed. Ask the person to run it." >&2; exit 3
                  fi
                  # the question names what trust allows, in words for the audit and the Workbench alike
                  printf 'Trust %s?\nThe audit and the hooks may then run this project'"'"'s own tools and config (TypeScript, Knip, design-lint, oxlint, stories).\nIt adds this path as one line to %s. Delete the line to undo.\nType yes: ' "$project_path" "${XDG_CONFIG_HOME:-$HOME/.config}/storybook-workbench/trusted-projects"
                  read -r answer; [[ "$answer" == yes ]] || { echo "design-check: nothing changed."; exit 3; }
                  d="${XDG_CONFIG_HOME:-$HOME/.config}/storybook-workbench"; mkdir -p "$d"
                  grep -qxF -- "$project_path" "$d/trusted-projects" 2>/dev/null || printf '%s\n' "$project_path" >> "$d/trusted-projects"
                  echo "design-check: trusted: $project_path (one line in $d/trusted-projects)"; exit 0 ;;
    --if-changed) IF_CHANGED=true; shift ;;
    -h|--help)    sed -n '2,22p' "$0"; exit 0 ;;
    --)           shift; FILES+=("$@"); break ;;
    -*)           echo "design-check: unknown flag" >&2; exit 2 ;;
    *)            FILES+=("$1"); shift ;;
  esac
done
# Project text can ask an agent to run this script, so a run by hand needs the same trust as a hook.
# grep -F reads a newline as a second pattern, so a path with one could match another project's line.
project_path="$(pwd -P; printf x)"; project_path="${project_path%$'\n'x}"
if [[ "$project_path" == *[[:cntrl:]]* ]] || [[ ! -O . ]] || ! grep -qxF -- "$project_path" "${XDG_CONFIG_HOME:-$HOME/.config}/storybook-workbench/trusted-projects" 2>/dev/null; then
  # the trust command in doctor.mjs trustCommand's spelling, so every place shows one command
  q() { local sq="'" esc="'\\''"; if [[ "$1" =~ ^[A-Za-z0-9_./~-]+$ ]]; then printf %s "$1"; else printf "'%s'" "${1//$sq/$esc}"; fi; }
  self="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/$(basename "${BASH_SOURCE[0]}")"
  [[ "${SB_STATIC_ONLY:-}" == "1" ]] || NOTES+=("This project is not trusted, so its oxlint config and stories did not run. A person can run this in a terminal: cd $(q "$project_path") && bash $(q "$self") --trust")
  export SB_STATIC_ONLY=1
fi
case "$SCOPE" in auto|files|system) ;; *) echo "design-check: --scope is auto, files or system, not $SCOPE" >&2; exit 2 ;; esac
META="$ADDON_DIR/finding-meta.mjs"
HAS_META=false; command -v node >/dev/null 2>&1 && [[ -f "$META" ]] && HAS_META=true
if $BASELINE_WRITE && ! $HAS_META; then echo "design-check: a baseline needs node and finding-meta.mjs" >&2; exit 2; fi

is_ui() { case "$1" in *.tsx|*.jsx|*.astro|*.ts|*.js|*.css) ;; *) return 1 ;; esac
  case "$1" in */node_modules/*|*/dist/*|*/sb-shared/*|*.d.ts|*.config.*) return 1 ;; .storybook/explore/*) return 0 ;; .storybook/*) return 1 ;; esac; }

theme_sources() {
  command -v node >/dev/null 2>&1 || return 0
  [[ -f "$ADDON_DIR/sources.mjs" ]] || return 0
  node --input-type=module -e "import('$ADDON_DIR/sources.mjs').then((m) => console.log(m.resolveThemeSources('.').files.join('\n')))" 2>/dev/null
}

if [[ "$SCOPE" == auto ]]; then
  if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo "design-check: no git here, so nothing says what changed. Name the files, or use --scope system." >&2
    exit 2
  fi
  CHANGED=()
  CHANGED_TEXT="$(python3 -I -c "$CHANGES_PY" names 2>/dev/null)"; CHANGED_RC=$?
  while IFS= read -r f; do [[ -n "$f" && -e "$f" ]] && CHANGED+=("$f"); done <<<"$CHANGED_TEXT"
  THEME="$(theme_sources)"
  SCOPE=none
  # nothing can say what changed, so check it all and do not read that as "nothing changed"
  [[ "$CHANGED_RC" -ne 0 ]] && { SCOPE=system; NEW_ONLY=false; unset SB_NEW_ONLY; IF_CHANGED=false; NOTES+=("What changed could not be read, so this checks the whole system."); }
  NEWEST=0
  for f in ${CHANGED[@]+"${CHANGED[@]}"}; do
    case "$f" in
      design-system/*|DESIGN.md|DESIGN.*.md) SCOPE=system ;;
      *) if grep -qxF -- "$f" <<<"$THEME"; then SCOPE=system; elif is_ui "$f"; then FILES+=("$f"); [[ "$SCOPE" == none ]] && SCOPE=files; fi ;;
    esac
    case "$f" in design-system/*|DESIGN*|*.tsx|*.jsx|*.astro|*.ts|*.js|*.css)
      # a file name is project data: -- stops it being an option, and [[ -gt ]] evaluates what it reads, so only a number gets there
      m=$(stat -c %Y -- "$f" 2>/dev/null || stat -f %m -- "$f" 2>/dev/null || echo 0); [[ "$m" =~ ^[0-9]+$ ]] || m=0; [[ "$m" -gt "$NEWEST" ]] && NEWEST=$m ;;
    esac
  done
  if $IF_CHANGED && [[ -f "$RECEIPTS" ]]; then
    LAST=$(python3 -I -c '
import json,sys
at=0
for l in open(sys.argv[1]):
    try: d=json.loads(l)
    except ValueError: continue
    if d.get("trigger")=="stop": at=max(at,d.get("at",0))
print(at)' "$RECEIPTS" 2>/dev/null || echo 0)
    [[ "$NEWEST" -le "$LAST" ]] && exit 0
  fi
  # a baseline is older than HEAD, so "no change since HEAD" says nothing about it
  if [[ "$SCOPE" == none ]] && $NEW_ONLY && ! $IF_CHANGED && [[ -f .storybook/audit/check-baseline.json ]]; then SCOPE=system; fi
  if [[ "$SCOPE" == none ]]; then
    $IF_CHANGED || echo "design-check: no UI file changed, so nothing to check."
    exit 0
  fi
fi
[[ "$SCOPE" == files && ${#FILES[@]} -eq 0 ]] && { echo "design-check: --scope files needs files" >&2; exit 2; }

TMP=$(mktemp -d "${TMPDIR:-/tmp}/sbw.XXXXXX"); trap 'rm -rf "$TMP"' EXIT
EXTRA="$TMP/extra.tsv"; : > "$EXTRA"
CHECK_FILES=()
if [[ "$SCOPE" == files ]]; then
  # relative from here on: a leading ./ below keeps a name that starts with a dash from reading as a flag
  for f in "${FILES[@]}"; do f="${f#"$PWD"/}"; [[ "$f" != /* && -e "$f" ]] && is_ui "$f" && CHECK_FILES+=("$f"); done
  if [[ ${#CHECK_FILES[@]} -eq 0 ]]; then echo "design-check: none of these files is UI source."; exit 0; fi
  bash "$SCRIPT_DIR/validate-design-system.sh" --files --no-stylelint --out "$TMP/h.json" "${CHECK_FILES[@]/#/./}" >/dev/null 2>&1
  if command -v node >/dev/null 2>&1 && [[ -f "$ADDON_DIR/component-rules.mjs" ]]; then
    node "$ADDON_DIR/component-rules.mjs" . "${CHECK_FILES[@]/#/./}" >> "$EXTRA" 2>/dev/null
  else
    NOTES+=("The index rules did not run: node or component-rules.mjs is missing.")
  fi
  # Was the index read? A new component written with no brief in the last day is the question to ask.
  for f in "${CHECK_FILES[@]}"; do
    case "$f" in *.tsx|*.jsx) ;; *) continue ;; esac
    case "$f" in *.stories.*|*.test.*) continue ;; esac
    "${SAFE_GIT[@]}" ls-files --error-unmatch -- "$f" >/dev/null 2>&1 && continue
    case "$f" in *$'\n'*|*$'\x1f'*) continue ;; esac   # one record per line, one field per separator
    python3 -I - "$RECEIPTS" "$f" >> "$EXTRA" <<'PY'
import json,os,sys
receipts,f=sys.argv[1:3]
seen=0
try:
    for l in open(receipts):
        try: d=json.loads(l)
        except ValueError: continue
        if d.get("tier")=="brief": seen=max(seen,d.get("at",0))
except OSError: pass
written=os.path.getmtime(f)
if not (written-86400 <= seen <= written+1):
    print("\x1f".join(["brief-not-read","warning",f,"1","This new file was written with no design brief read first","Run node cli.mjs brief . and check the tokens, components and patterns"]))
PY
  done
else
  if [[ "${SB_STATIC_ONLY:-}" == "1" ]]; then
    NOTES+=("The inventory was not refreshed, because this run stays on the built-in rules.")
  elif ! $FAST && ! $NO_WRITE; then
    INV="$SCRIPT_DIR/inventory-project.sh"; [[ -f "$INV" ]] || INV="$SCRIPT_DIR/../../sb-inventory/scripts/inventory-project.sh"
    if [[ -f "$INV" ]]; then bash "$INV" >/dev/null 2>&1; else NOTES+=("The inventory was not refreshed: inventory-project.sh is not here."); fi
  fi
  if $NO_WRITE; then
    bash "$SCRIPT_DIR/validate-design-system.sh" --no-stylelint --out "$TMP/h.json" >/dev/null 2>&1
  else
    bash "$SCRIPT_DIR/validate-design-system.sh" --no-stylelint >/dev/null 2>&1
    cp .storybook/design-system-health.json "$TMP/h.json" 2>/dev/null
  fi
  # A --new-only run on a few files adds the index rules, so the baseline holds those rows, and a run on the
  # whole system compares them too.
  if { $BASELINE_WRITE || { $NEW_ONLY && [[ -f .storybook/audit/check-baseline.json ]]; }; } && [[ -f "$ADDON_DIR/component-rules.mjs" ]]; then
    while IFS= read -r -d '' f; do f="${f#./}"; is_ui "$f" && printf './%s\0' "$f"; done \
      < <(find src app/frontend app components pages \( -name node_modules -o -name dist -o -name sb-shared \) -prune -o -type f -print0 2>/dev/null) \
      | xargs -0 node "$ADDON_DIR/component-rules.mjs" . >> "$EXTRA" 2>/dev/null
  fi
  [[ -s "$TMP/h.json" ]] || echo '{"findings":[{"kind":"design-check-failed","severity":"error","message":"sb-health wrote no report"}]}' > "$TMP/h.json"
  if $BASELINE_WRITE; then :   # a baseline holds this script's rows, and the panel report is not one of them
  elif [[ -f "$PANEL_CLI" ]] && command -v node >/dev/null 2>&1; then
    USAGE_FLAG=""; $FAST && USAGE_FLAG="--no-usage"
    # shellcheck disable=SC2086
    # SB_STATIC_ONLY wins inside the CLI, so an untrusted project's config does not run here
    # 1 with a report means errors are left. 1 with no report, or anything above 1, means it did not run.
    REPORT_RC=0; node "$PANEL_CLI" report . $USAGE_FLAG --lint --format stylish > "$TMP/report.txt" 2> "$TMP/report.err" || REPORT_RC=$?
    if [[ "$REPORT_RC" -gt 1 || ( "$REPORT_RC" -eq 1 && ! -s "$TMP/report.txt" ) ]]; then
      NOTES+=("The panel report did not run: $(grep -m1 -E 'Error|error' "$TMP/report.err" | cut -c1-120)")
      printf '%s\x1f%s\x1f%s\x1f%s\x1f%s\x1f%s\n' panel-report-failed error "" "" "The panel report did not run, so this verdict leaves out its checks" "Run node cli.mjs report . and fix what it prints" >> "$EXTRA"
    else
      NOTES+=("Panel report: $(tail -1 "$TMP/report.txt" | cut -c1-120)")
    fi
  else
    NOTES+=("The panel report did not run: cli.mjs is not here.")
  fi
  STORIES_RC=0
  if $BASELINE_WRITE; then
    NOTES+=("Stories: not run. A baseline holds findings, not test results.")
  elif $FAST; then
    NOTES+=("Stories: not run (--fast).")
  elif [[ "${SB_STATIC_ONLY:-}" == "1" ]]; then
    NOTES+=("Stories: not run, because this run stays on the built-in rules.")
  elif ! grep -qs storybookTest vite.config.* vitest.config.* vitest.workspace.* 2>/dev/null; then
    NOTES+=("Stories: not run. This project has no Storybook test wiring.")
  elif lsof -nP -c node -a -d cwd 2>/dev/null | grep -qF "$PWD" && pgrep -f "storybook dev" >/dev/null 2>&1; then
    NOTES+=("Stories: not run. A Storybook dev server may be running here, and a headless run can blank it.")
  else
    npx --no-install vitest run --project=storybook > "$TMP/stories.txt" 2>&1; STORIES_RC=$?
    NOTES+=("Stories: $(sed 's/\x1b\[[0-9;]*m//g' "$TMP/stories.txt" | grep -E '^[[:space:]]*Tests ' | tail -1 | sed 's/^ *//' | cut -c1-100)")
    [[ "$STORIES_RC" -ne 0 ]] && printf '%s\x1f%s\x1f%s\x1f%s\x1f%s\x1f%s\n' story-failed error "" "" "The story suite failed" "Run npx vitest run --project=storybook and read the failures" >> "$EXTRA"
  fi
fi

# The rows from the index rules get the same fields as the others, from the one module.
if $HAS_META && [[ -s "$TMP/h.json" ]]; then node "$META" "$TMP/h.json" --extra "$EXTRA" 2>/dev/null && : > "$EXTRA"; fi

SB_CHANGES_PY="$CHANGES_PY" python3 -I - "$TMP/h.json" "$EXTRA" "$SCOPE" "$RECEIPTS" "${SB_CHECK_TRIGGER:-manual}" "$(git rev-parse --short HEAD 2>/dev/null || echo none)" "${#CHECK_FILES[@]}" "${NOTES[@]+"${NOTES[@]}"}" <<'PY'
import json,os,re,sys,time
def make_dirs(folder):
    """Create folder under the project, one level at a time. A planted link or file on the way is refused before anything is made behind it."""
    top=os.path.realpath("."); cur="."
    for part in os.path.relpath(folder,".").split(os.sep):
        if part in ("..",""): raise OSError(f"{folder} is outside the project")
        cur=os.path.join(cur,part)
        if os.path.islink(cur) or (os.path.lexists(cur) and not os.path.isdir(cur)): raise OSError(f"{cur} is a symlink or not a folder")
        if not os.path.lexists(cur): os.mkdir(cur)
    if not os.path.realpath(folder).startswith(top+os.sep): raise OSError(f"{folder} is outside the project")
h,extra,scope,receipts,trigger,commit,nfiles,*notes=sys.argv[1:]
skipped=[]; report={}
try:
    report=json.load(open(h)); f=report.get("findings",[]); skipped=report.get("notJudged",[])
except (OSError,ValueError): f=[{"kind":"design-check-failed","severity":"error","file":"","line":"","message":"sb-health wrote no report"}]
for l in open(extra):
    p=l.rstrip("\n").split("\x1f")
    if len(p)>=5: f.append(dict(zip(("kind","severity","file","line","message","fix"),p)))
if scope=="files": f=[x for x in f if x.get("kind")!="design-lint-missing"]
# This text can go to a model, so a project's file names and values stay plain, one line and short.
# No angle brackets either, so no project text can close the block a hook wraps this in.
def clean(text,limit=150): return re.sub(r"[\x00-\x1f\x7f]+"," ",str(text)).replace("<","‹").replace(">","›").strip()[:limit]
def path(text): return re.sub(r"[^\w./@()\[\]:+-]","_",str(text))[:160]
rank={"error":0,"warning":1,"info":2}
# a file name with a colon can shift grep's fields, so a line is a number or it is nothing
for x in f: x["line"]=str(x.get("line") or "") if str(x.get("line") or "").isdigit() else ""
BASELINE=".storybook/audit/check-baseline.json"
older=0; accepted=0; against_baseline=False
import stat,subprocess
def declared(text): return set(re.findall(r"(--[\w-]+)\s*:",text))
def plain(p):  # a project can hold a pipe or a huge file at any name, and neither may hang a hook
    try: st=os.lstat(p)
    except OSError: return False
    return stat.S_ISREG(st.st_mode) and st.st_size<=2_000_000
def theme_tokens():
    names=set()
    for base,dirs,files in os.walk("."):
        dirs[:]=[d for d in dirs if d not in ("node_modules",".git","dist","build",".storybook")]
        for name in files:
            p=os.path.join(base,name)[2:]
            if name.endswith(".css") and plain(p):
                try: text=open(p,errors="replace").read()
                except OSError: continue
                if "@theme" in text: names|=declared(text)
    return names
def rule_path(): return "design-lint" if "design-lint (source rules)" in report.get("summary",{}).get("checksRun",[]) else "built-in"
def read_baseline():
    """The counts and the token names of the baseline, or None: what cannot be read accepts nothing."""
    if not os.path.lexists(BASELINE): return None
    why="it could not be read"
    try:
        if not plain(BASELINE): raise ValueError
        d=json.load(open(BASELINE))
        counts={r["id"]:int(r["count"]) for r in d["rows"]}
        tokens={t for t in d.get("themeTokens",[]) if re.fullmatch(r"--[\w-]+",t)}
        if d.get("rules")!=rule_path(): why=f"it was written with the {d.get('rules')} rules and this run used the {rule_path()} rules"
        elif not all(x.get("id") for x in f): why="this run has no finding ids, because node or finding-meta.mjs is missing"
        else: return counts,tokens
    except (OSError,ValueError,KeyError,TypeError,AttributeError): pass
    notes.append(f"The baseline was not used, because {why}. Every finding counts as new.")
    return None
if os.environ.get("SB_BASELINE_WRITE")=="1":
    rows={}
    for x in f:
        file=re.sub(r"^\./","",str(x.get("file") or ""))
        r=rows.setdefault(x.get("id"),{"id":x.get("id"),"count":0,"file":file,"kind":x.get("kind"),"value":x.get("value") or clean(x.get("message",""),80)})
        r["count"]+=1
    doc={"version":1,"writtenAt":time.strftime("%Y-%m-%dT%H:%M:%SZ",time.gmtime()),"commit":commit,"rules":rule_path(),"themeTokens":sorted(theme_tokens()),
         "rows":sorted(rows.values(),key=lambda r:(r["file"],r["kind"] or "",r["id"] or ""))}
    # the same care as the receipts below: inside the project, and a planted link is replaced and not followed
    folder=os.path.dirname(BASELINE)
    try: make_dirs(folder)
    except OSError as ex: sys.exit(f"design-check: the baseline folder is refused: {ex}")
    # a temp name nobody can plant a link at
    import tempfile
    fd,tmp=tempfile.mkstemp(dir=folder,prefix=".baseline-")
    with os.fdopen(fd,"w") as out: json.dump(doc,out,indent=1); out.write("\n")
    os.chmod(tmp,0o644); os.replace(tmp,BASELINE)
    print(f"design-check: wrote {BASELINE}. It accepts {len(f)} finding(s) as old. Commit it, so a person can read it in a diff.")
    accepted=len(f); f=[]; skipped=[]
if os.environ.get("SB_NEW_ONLY")=="1":
    # what cannot be told apart stays in: if this fails, every finding counts as new
    run=subprocess.run([sys.executable,"-I","-c",os.environ["SB_CHANGES_PY"]],capture_output=True,text=True,errors="surrogateescape")
    changes=json.loads(run.stdout) if run.returncode==0 else None
    added=changes["added"] if changes else {}
    base=read_baseline()
    if base:
        # One copy per row in the baseline: a second copy of an old value in one file is new.
        against_baseline=True; left=dict(base[0]); accepted=sum(left.values())
        def is_new(x):
            n=left.get(x.get("id"),0)
            if n>0: left[x.get("id")]=n-1; return False
            return True
    elif changes and not os.path.lexists(BASELINE):
        untracked=set(changes["new"])
        # the git reads below stay in this repo and fetch nothing: no submodule (submodule.recurse), no transport, and a
        # promisor repo is not read at all
        SG=["git","-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null","-c","protocol.allow=never","-c","submodule.recurse=false"]
        PROMISOR=any(subprocess.run(SG+a,capture_output=True).stdout.strip() for a in (["config","--get","extensions.partialclone"],["config","--get-regexp",r"^remote\..*\.promisor$"]))
        def is_new(x):
            file=re.sub(r"^\./","",str(x.get("file") or ""))
            if not file or file in untracked: return True
            if file in added:
                n=str(x.get("line") or "")
                return added[file] is None or not n.isdigit() or int(n) in added[file]
            if x.get("kind")=="undefined-token":
                m=re.search(r"--[\w-]+",str(x.get("message") or ""))
                if PROMISOR: return True
                return bool(m) and subprocess.run(SG+["grep","--no-recurse-submodules","-qE","--",re.escape(m[0])+r"[[:space:]]*:","HEAD"],capture_output=True).returncode==0
            return False
    else:
        def is_new(x): return True
    kept=[x for x in f if is_new(x)]
    older=len(f)-len(kept); f=kept
    # A Tailwind class reads its token by name, and no var() shows that. So a token this change removed can
    # leave classes that paint nothing in files it did not touch, and every rule above would say clean.
    UTIL={"color":"bg|text|border|ring|fill|stroke|outline|decoration|accent|caret|divide|placeholder|from|via|to|shadow","spacing":"p[xytblr]?|m[xytblr]?|gap(?:-[xy])?|space-[xy]|w|h|size|inset|top|left|right|bottom","radius":"rounded","text":"text","font":"font","shadow":"shadow"}
    # these names come from Tailwind's own theme too, so their classes still paint after the project drops them
    TW_DEFAULT=re.compile(r"-\d{2,3}$|^--(?:text|radius|shadow)-(?:\d?xs|sm|md|lg|\d?xl)$")
    removed=set()
    for sheet in added:
        if not sheet.endswith(".css") or not plain(sheet): continue
        r=subprocess.run(["git","-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null","cat-file","blob","HEAD:./"+sheet],capture_output=True,text=True,errors="replace")
        if r.returncode==0 and "@theme" in r.stdout: removed|=declared(r.stdout)-declared(open(sheet,errors="replace").read())
    if base: removed|=base[1]-theme_tokens()
    patterns={n:re.compile(r"(?<![\w-])(?:"+UTIL[m[1]]+r")-"+re.escape(m[2])+r"(?![\w-])") for n in removed if not TW_DEFAULT.search(n) and (m:=re.match(r"--(color|spacing|radius|text|font|shadow)-(.+)",n))}
    if patterns:
        found=0
        for walk_base,dirs,files in os.walk("."):
            dirs[:]=[d for d in dirs if d not in ("node_modules",".git","dist","build",".storybook")]
            for name in files:
                if not name.endswith((".tsx",".jsx",".ts",".js",".mdx",".html",".vue",".svelte",".astro")) or found>=20: continue
                p=os.path.join(walk_base,name)[2:]
                if not plain(p): continue
                try:
                    for i,line in enumerate(open(p,errors="replace"),1):
                        for token,pat in patterns.items():
                            hit=pat.search(line)
                            if hit and found<20:
                                found+=1
                                f.append({"kind":"removed-token-in-use","severity":"error","file":p,"line":str(i),"message":f"{hit[0]} reads {token}, and this change removed {token}, so it paints nothing","fix":"Change the class too, or keep the token"})
                except OSError: pass
f.sort(key=lambda x:(rank.get(x.get("severity"),3),str(x.get("file") or ""),int(x["line"] or 0)))
e=sum(x.get("severity")=="error" for x in f); w=sum(x.get("severity")=="warning" for x in f)
what=f"{nfiles} file(s)" if scope=="files" else "the whole system"
print(f"design-check: {scope}, {what}")
MAX=40
for x in f[:MAX]:
    where=path(x.get("file") or "project")
    if x.get("line"): where+=f":{clean(x['line'],10)}"
    print(f"  {clean(x.get('severity','?'),10)}  {where}  {path(x.get('kind'))}: {clean(x.get('message',''))}")
    if x.get("fix") and x.get("severity")=="error": print(f"         fix: {clean(x['fix'],120)}")
if len(f)>MAX: print(f"  and {len(f)-MAX} more")
for n in notes: print(f"  {clean(n,200)}")
moved=[x for x in skipped if not x.get("kept")]; kept=[x for x in skipped if x.get("kept")]
if moved: print(f"  {len(moved)} not judged: {clean(moved[0].get('reason',''),80)}")
if kept: print(f"  {len(kept)} raw colour(s) have no relation to a token, and they still count: {clean(kept[0].get('reason',''),80)}")
if against_baseline:
    print(f"  {len(f)} new against the baseline. {older} old finding(s) are left out. Do not report or fix them unless asked.")
    if scope=="system" and accepted>older: print(f"  {accepted-older} baseline row(s) are gone. design-check.sh --baseline write lowers the count, so a new copy cannot hide in the gap.")
elif older: print(f"  {older} older finding(s) in code this change did not touch are left out. Do not report or fix them unless asked.")
print(f"verdict: {'FAIL' if e else 'PASS'}, {e} error(s), {w} warning(s)"+(f", {accepted} accepted in the baseline" if accepted else ""))
# a repo can hold a symlink at this path, so the write stays inside the project and follows no link
try:
    folder=os.path.dirname(receipts)
    make_dirs(folder)
    fd=os.open(receipts,os.O_WRONLY|os.O_APPEND|os.O_CREAT|os.O_NOFOLLOW,0o644)
    with os.fdopen(fd,"a") as out: out.write(json.dumps({"at":int(time.time()),"tier":scope,"trigger":trigger,"commit":commit,"files":int(nfiles),"errors":e,"warnings":w,"older":older,"accepted":accepted,"exit":1 if e else 0})+"\n")
except OSError as ex: print(f"  the receipt was not written: {ex}")
sys.exit(1 if e else 0)
PY
