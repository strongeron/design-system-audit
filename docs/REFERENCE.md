# Design System Audit reference

The README is the short version, while this page holds the commands, flags, MCP tools, exit codes and opt-ins, an example
run, and how the plugin compares with other tools. It corresponds with 0.1.5. The words the report and `tasks.md` use
(finding, place, not measured, pattern, kept finding and the rest) are defined in [GLOSSARY.md](GLOSSARY.md).

## What you get

| | |
|---|---|
| **One report page** | What to fix first, what was measured, what was not, and every fact with its file:line. |
| **`tasks.md`** | One pull request per audit section, in this order: Agent setup (only when an item fails), Components (with the missing hover, focus and disabled styles), Tokens, Role tokens, Sizes, Lint rules. Sizes over 150 places split by folder into at most 3 pull request parts. Each task ends with a Validate block: run the audit again, run `check`, and see "was N, now 0" (for one part of a split task, "N lower"). |
| **Agent setup** | A look at what steers coding agents on UI in your repo: DESIGN.md, AGENTS.md, CLAUDE.md, GEMINI.md, Copilot, Cursor (`.cursor/rules/` and the older root `.cursorrules`) and Windsurf rules, skills (with the files they link), hooks and MCP servers. It checks each token, colour, component and path they name. A 10-item checklist (7 core, 3 recommended) shows what is missing. If you already have a design doc, a role list or a repo check that holds your counts, the plan uses yours and adds no second one. One gap: lint rules from your own lint plugin (for example a custom `no-color-literals` in oxlint or ESLint) are not read as a lint guard yet, so the plan may still suggest `ds-audit guard`. |
| **A colour plan** | Before any colour edit, each raw colour gets a role (background, foreground, primary, muted, border, success, warning and so on) and keeps its exact colour unless you accept a change. A new role needs a value in every theme your app has. You approve the plan, then the agent edits. |
| **Progress** | Run the audit again after a fix. The report shows what was fixed, what is new and what is left. |
| **Hold the gains** | Last step: keep the lower counts with a lint guard your repo already runs, your own repo check, or the count guard (`ds-audit guard`) in CI. |

## What the audit answers (and the evidence)

Coding agents write more and more UI code. They copy what they see: a hard-coded `#3b82f6` here, a one-off
`padding: 13px` there, a new button next to the old one. Each change passes review on its own.

But taken together, they turn a design system into a suggestion, and nobody can say how far it has drifted or what it would cost to pull back.

Teams that ask an agent for this audit hit two problems again and again. For research purposes, we read about a dozen public threads
(Reddit, X, Hacker News, December 2026). The two most common complaints:

1. **"I can't check the findings."** No file reference, issues that are not real, counts that look guessed, so
   correcting the output takes as long as doing the audit by hand.
2. **"The fix doesn't stick."** The audit cleans up once, and the next session drifts again. People ask for a check
   that gives the same answer every time, like a linter.

Here's how this plugin answers each complaint, and what we measured:

| Problem | What the plugin does | Evidence |
|---|---|---|
| Findings you can't check | Every finding names a file and a line. Before any number is shown, `check` recomputes it from the run's records and confirms that each file:line names its finding. A run whose check fails says "do not use these numbers". What it could not measure says "not measured", never zero. Each task shows how often its kind of finding was wrong in a review. | Every run in the pre-release 15 tests passed `check` (umami: 97 counts recounted from 3316 evidence lines, 0 missing). Precision review: 197 of 228 sampled findings right, 86% ([`EVALS.md`](../EVALS.md), section 3). |
| The fix doesn't stick | `guard` is a deterministic check with no model calls. The same code gives the same counts. CI fails when a task's count goes up or a new kept finding appears without review. It compares counts per task, so a fix and a new finding in the same task cancel out. Kept findings (`keep`) carry an owner and a reason. | Repeat runs on the same code gave "no task count changed" in every pre-release 15 test (7 apps). A count guard run takes about 3 minutes on a mid-size app (umami: 2 min 42 s and 2 min 45 s) and costs nothing in model tokens. Recording a kept finding: 1.00 with the plugin, 0.14 without (EVALS section 2, measured on pre-release 14, one run each). |

This plugin turns that drift into a backlog you can measure, assign and hold:

| You get | Why it matters |
|---|---|
| **A number for the drift**, per area (Components, Tokens, Role tokens, Sizes, Lint rules), each finding with a file and a line | You can size the work, compare teams or repos, and see it fall after each pull request. |
| **Numbers you can check.** `check` recomputes every number and confirms its file:line evidence before anyone quotes it | No "the AI says we have 400 problems". A run whose `check` fails says "do not use these numbers" and gives no next step. |
| **A fix plan an agent can run**: pull requests in a set order, each with its rules, its files and a Validate step ("was N, now 0") | The clean-up can be delegated to an agent, one reviewable pull request at a time. |
| **A colour plan a person approves** before any colour edit; exact colours are kept unless someone accepts a change | A fix does not quietly change how the product looks. |
| **Kept findings** (`keep`): a person records "this one stays, because …"; the next run counts it as kept | Intentional choices stop showing up as debt, and every kept finding has an owner and a reason. |
| **A count guard** (`guard`) in CI that fails when a task's count goes up, or when a new kept finding appears without review | The gains hold after the project ends. |
| **An audit of your agent setup**: DESIGN.md, AGENTS.md, CLAUDE.md, Cursor (`.cursor/rules/`, `.cursorrules`) and Copilot rules, skills, hooks, MCP servers | You see whether your agents are told to use the design system, and which instructions name tokens or files that no longer exist. |

## What a run looks like

A real run on a demo app (React, Vite, Tailwind 4), from the CLI, untrusted, with no opt-ins (2026-12-05, 80 s, on
pre-release 23). The run ends with the lines below (the Status line is folded here; "was" counts come from the earlier
run).

```
check: PASS — 102 counts recounted from 5773 evidence lines, 0 missing; 0 items unchecked
Trust: level 0 to do (proved), 1,065 to check (pattern); precision reviewed kinds cover 972 of 1,065 findings in tasks
       (11 of 12 tasks; review of 3 repos, 2026-12-02), lowest Fix classes naming unknown tokens 0%; 0 kept
Status: Components: open 121 (0 to do, 121 to check, 0 kept), was 121
        · Tokens: open 279 (0 to do, 279 to check, 0 kept), was 279
        · Role tokens: open 521 (0 to do, 521 to check, 0 kept), was 521
        · Sizes: open 144 (0 to do, 144 to check, 0 kept), was 144
        · Lint rules: ESLint (no design rules); design-lint: not for this stack (the run found no installed tailwindcss)
        · Agent setup: core 1 of 7 · recommended 2 of 3 pass (5 items failed). …
Next: Agent setup (branch ui-audit/agent-setup) — 5 to do, 0 to check; pull request 1 of 6 in tasks.md
```

"To do" counts findings a parser or the type checker proved; "to check" counts pattern matches you read in their file
first. On an untrusted run, every finding is "to check". That is the cost of running none of your code. After
`ds-audit trust .`, the audit can prove more of them. The Trust line names the weakest kind of finding in this run, so you
know what to read first.

`tasks.md` then lists the pull requests in order (Agent setup when an item fails, then Components, Tokens, Role tokens, Sizes, Lint rules). Each task holds
its rules and its findings, each with a file, a line and a handle to keep it:

```
# Remove components that nothing uses
…
Findings (10):
Check first (pattern: a regex or a name match; read each one in its file before you change it), 10:
…
- `src/components/skillset-card-read-only.tsx:17` — `SkillsetCardReadOnly (likely)` · handle `unused:1`
- `src/components/storage-debug-panel.tsx:5` — `StorageDebugPanel (likely)` · handle `unused:8`
…
# Add the missing hover, focus and disabled styles
…
- `src/components/assistant-chat.tsx:138` — `focus-removed: outline-none`
- `src/components/assistant-chat.tsx:86` — `no-focus-style: <button`
```

Most tasks also name the pages to check by eye after the change. The report page shows how often each kind of finding
was wrong in a review. For example, dead components were correct 2 of 5 times, so search before you remove one. (tasks.md
leaves that rate out, because it comes from other repos and is not a fact about yours.)

## How it works

```mermaid
flowchart LR
  doctor["doctor"] -->|"static;<br/>--with-parser"| run["run<br/>facts per area"]
  doctor -.-> trust(["trust .<br/>person, terminal"]) -.->|"--with-knip,<br/>--with-design-lint"| run
  run --> check{"check<br/>recount from<br/>file:line"}
  check -->|FAIL| stop["no numbers,<br/>no Next"]
  check -->|PASS| tasks["index.html +<br/>tasks.md"]
  tasks -->|colours| plan["plan.html"] --> ok(["person<br/>approves"]) --> pchk["plan<br/>--check"] --> fix["agent fixes<br/>one PR"]
  tasks --> fix
  fix --> again["run again<br/>was N, now M"] --> check
  tasks -.->|intended| keep(["keep add<br/>--reason"]) -.-> again
  again --> guard["guard in CI<br/>baseline write,<br/>tighten after a fix"]
  classDef human stroke-dasharray: 5 4
  class trust,ok,keep human
```

Dashed steps are what a human must take. These include: trust, approving the colour plan, and the decision to keep a finding. Only the colours task goes
through the plan. The run itself writes `index.html` and `tasks.md`. There is no separate report command.

The skill tells the agent to quote only numbers that `check` has counted again.

## How to read trust: check, level, precision, keep

- **check**: is the number right? `check` recomputes every number from the run's records and confirms each file:line exists and names its finding. If it fails, do not use the numbers. It does not prove that a finding is right or that none was missed. Precision says how often each kind was right.
- **level**: how is the finding known? `proved` means a parser, the type checker, Knip or design-lint shows it. `pattern` means a text or name match: read it in its file first. On an untrusted run, most findings are `pattern`.
- **precision**: how often was this kind of finding wrong? Reviewers read sampled findings in real repos and marked each one right or wrong. Each task shows the result for its kind, with the review date. A kind nobody reviewed says "not reviewed".
- **keep**: did a person decide to leave it? A keep (`ds-audit keep add`) records a reviewed decision with its reason. The finding then stops counting as open. The report lists every kept finding with its reason.

The overview of the report page opens with what to fix and where to start, a "Numbers checked" label (or "Check failed: do not use these numbers"), and one plain line on level. A row whose kind reviewers found right in fewer than half of their sample says "often wrong: N of M right in review".

Run details, Trust shows the four signs in full, with this run's numbers:

- **check**: counts recounted, evidence lines, missing lines, and the unchecked items (the first 20, then how many more).
- **level**: the proved and pattern totals.
- **precision** for this run's tasks: the lowest three, how many findings are of a reviewed kind, and each task's number in a fold. Precision is a rate from the review of other repos. It is not a check of this run's findings.
- **keep**: the kept count.

The check result comes from `check.js` beside the page. The run writes that file after check. If the file is not there, the page says "Check result not loaded". The run's last lines give the check line and a Trust line. tasks.md has the same Trust line without the check result. Check runs after tasks.md is written, so the check result is in `audit.json`.

## Commands

Claude runs these for you. You can run them yourself too (see "From your own terminal").

| Command | What it does |
|---|---|
| `ds-audit doctor . [--json]` | Shows what each fact can measure in this project, before the audit. |
| `ds-audit run . [flags]` | Runs the audit (same as `ds-audit .`). Its last line is "Next: <pull request> (branch …) — N to do, M to check". That line names the first pull request in tasks.md with a finding that is neither kept nor allowed. |
| `ds-audit check <run>/report [--project <path>] [--json] [--verbose]` | Counts every number again from the evidence. `--verbose` lists each evidence line that does not name its record (the JSON always has them). It checks against your code as it is now, so an older run fails once the code has moved. Use `--project` with a checkout of that run's commit, or with a run written by `--out`. |
| `ds-audit plan <run>/report [--check] [--decisions <file>] [--against <newer run>]` | Writes the colour plan for you to review and approve. `--check` validates a filled plan, `--decisions` fills it from a JSON file, `--against` shows each place as applied or still raw. |
| `ds-audit trust .` | For **you**, at a terminal: lets the audit run your project's own tools (TypeScript, Knip, design-lint, a Rails or AdonisJS route lister). An agent never runs it. |
| `ds-audit guard . --baseline write`, then `ds-audit guard .` (add `--timeout <s>` on a large app) | Holds every count on any stack with no install. The first command writes `.design-audit-baseline.json` (commit it). In CI, `guard` then fails when a task count goes up (exit 1). It also fails when a task count goes down (exit 1), until the fix pull request runs `ds-audit guard . --baseline tighten` and commits the file. `--baseline tighten` compares first and writes the lower counts only when nothing rose and no keep is new, so it never raises a count. It also fails when a task's kept count goes up, or when a keep names a finding the baseline did not keep (a keep swapped for another). A new keep in `.design-audit-keep.json` can hide a new finding. After a person reviews the new keep, run `ds-audit guard . --allow-new-keeps` or write the baseline again. `guard` also fails when a run failed or a fact is no longer measured (exit 2). It compares counts per task, so a fix and a new finding in the same task cancel out. It runs static, so Knip and design-lint tasks are not held. Write the baseline again after you upgrade the plugin. Each `guard` call runs a full audit (minutes on a large app) and writes its own run folder. |
| `ds-audit prune . [--keep 3] [--yes]` | Lists old run folders (about 5 MB each). With `--yes` it deletes them. It keeps the newest runs and the one the newest compares with. |
| `ds-audit keep add <run> <finding> --reason "<why>" [--by <name>] [--project <path>]` | Keeps one finding a person reviewed and says is intended. `<finding>` is a finding handle from tasks.md. It writes `.design-audit-keep.json` (commit it in a pull request); the next run counts the finding as kept, not open. It refuses without the person's reason, and on a run whose check fails. |
| `ds-audit keep --prune . [--yes]` | Lists the keeps that match nothing in the newest run. With `--yes` it removes them from the keep file. |

**Run flags.**

| Flag | Does |
|---|---|
| `--scope <relative-path>` | Audits only this folder. Repeat it for more. Default: the project profile it detects. |
| `--static-only` | Loads no project tool, even in a trusted project. |
| `--against <run>` | The earlier run that "Since the earlier run" compares with. Default: the newest earlier run that passes `check` and is not a count guard run, preferring one made on different source (a run on the same code shows no change). |
| `--out <empty-directory>` | Writes the report there instead of `.ui-audit/<run>/report/`. |
| `--fail-on-partial` | Exits 3 when a fact was measured only in part, for CI. |

**Exit codes of a run:** 0 the report is written (it may be partial), 1 the pipeline failed (see `audit.json`),
2 the command was wrong, 3 with `--fail-on-partial`, a fact was not measured in full.

**MCP tools** (what Claude calls): `doctor`, `run_audit`, `check_run`, `list_runs`, `guard`, `plan`, `keep`, `read_fact`, `issues`.

**Opt-in measures.** A request for an audit starts it right away: it reads your code and writes only to `.ui-audit/`. On an untrusted project it runs with no
opt-ins. On a trusted one it turns on each opt-in that downloads nothing (your project's own Knip, or a pinned Knip
already in the per-user cache). The reply lists the opt-ins it did not use and the trust command. Claude asks once
only when your request is unclear about what to do. It offers design-lint after the first report, with its rule set,
once you have seen your own system. You can also add the flag yourself. Each one runs a pinned tool
through npx from a per-user cache, may use the network, and writes nothing to your project.

| Flag (MCP option) | Adds | Needs |
|---|---|---|
| `--with-knip` (`with_knip`) | Unused files, exports, types and dependencies, with a task for the certain ones. | A trusted project. |
| `--with-design-lint` (`with_design_lint`) | The token-role and colour lint rules. The Lint rules pull request turns each rule on once its task's count is 0. | A trusted project on Tailwind 4.1.18 or newer with a CSS token file. |
| `--with-parser` (`with_parser`) | The colour roles of a theme object in code (StyleX `defineVars`, MUI `createTheme`, Stitches, a styled-components or Emotion theme, Panda tokens), read with @babel/parser 8.1.5. It parses text and runs no project code. | Any project, trusted or not. |
| `--timeout <seconds>` (`timeout`) | A longer limit per stage (default 900). | A large app or a busy machine. |

The audit never installs, upgrades or removes a package in your project to raise a measure.

## How Design System Audit differs from other tools

| | Good at | What this plugin adds |
|---|---|---|
| **Asking your agent alone** | Finding problems, and it can render the app, which this plugin does not. On one repo, with an earlier build (2026-11-24), the agent found more than the audit did ([`EVALS.md`](../EVALS.md), History). On pre-release 26, against an expert prompt on 7 apps, the plugin's findings were right more often in a blind review: 92.8% against 86.1%. That run is small, Claude only, and the two ranges overlap (about 87–96% against 76–92%; [`EVALS.md`](../EVALS.md), section 1). | Numbers you can check. `check` counts each one again from its file:line. A fact the audit could not measure says "not measured" instead of zero. The next run tells you what changed. |
| **Design-token linters** (`@evilmartians/design-lint`, `@shadcn/lint`, stylelint-declaration-strict-value) | Stopping new raw values and wrong tokens in each change. `@evilmartians/design-lint` is also from Evil Martians, and the two work together: the linter holds new code, the audit measures what is already there. | The backlog already in your code, measured once and split into pull requests. The last pull request tells your agent which lint rule to turn on for each task that has one, once its count is 0. |
| **Tailwind class linters** (eslint-plugin-tailwindcss, eslint-plugin-better-tailwindcss) | Class order, typos, unknown and contradicting classes. In eslint-plugin-tailwindcss, `no-arbitrary-value` is off by default. | Palette classes measured against your role tokens, and arbitrary values counted per task. Where you already run one of these, the Lint rules pull request uses it. |
| **Knip** | Unused files, exports and dependencies. | Unused components and tokens in the same report as values and states. Knip runs here as an opt-in, on trusted projects. |
| **fallow** | Dead code, duplication and complexity, plus opt-in styling checks that flag unused `@theme` tokens and arbitrary values. `fallow audit` fails CI only on findings a change introduces. | A design-system view: palette classes against your role tokens, a colour plan you approve, ordered pull requests with before/after counts, and an audit of your agent setup. |
| **Component usage analytics** (Omlet, Supernova, react-scanner) | Which components are used where, and props nobody passes, across many repos and over time. | Usage tied to a fix plan, checked counts and a count guard in CI, in the same report as tokens and values. |
| **Visual review** (Chromatic) | What each change does to the screens. | The code-level backlog that visual review cannot see: values typed by hand, tokens nobody reads, dead components. |

Design System Ops (`murphytrueman/design-system-ops`) is a Claude Code skill pack with a similar name. It guides the
agent through design-system work, but it does not count findings again from file:line or hold the counts in CI.

In the same report, not unique to it: an audit of the files that steer your coding agents (agent-file linters such as
agnix and ctxlint also read those).

## From your own terminal

The plugin puts nothing on your PATH: Claude runs `ds-audit` by its full path in the plugin folder, and so do you. Nothing
is installed system-wide. In your own terminal:

```bash
~/.claude/plugins/cache/design-system-audit/design-system-audit/0.1.5/scripts/ds-audit doctor .
```
