# Security and privacy: Design System Audit

Design System Audit 0.1.4 reads your app's source and writes its results to `.ui-audit/` in that app.

By default, it runs
none of your project's code, installs nothing and makes no network call.

This file lists what the package holds,
what it runs, what it reads and writes, and how you check each claim yourself. Every verify command below runs on the
package as installed:

```bash
P=~/.claude/plugins/cache/design-system-audit/design-system-audit/0.1.4
```

## What the package holds

| Path | What it is |
|---|---|
| `skills/audit/` | The skill for Claude Code (`SKILL.md`, `agents/openai.yaml`). Text only. |
| `codex/skills/audit/` | The same skill for Codex, generated from the Claude Code skill at build time. It runs `scripts/ds-audit` by its path instead of the MCP tools. Text only. |
| `.claude-plugin/`, `.codex-plugin/plugin.json`, `.agents/plugins/marketplace.json` | The Claude Code and Codex manifests and marketplaces. JSON only. Codex starts no MCP server. |
| `scripts/ds-audit` | A bash launcher. It runs one Node script in `engine/`. |
| `.mcp.json` | Starts the `ds-audit` MCP server on stdio: `node` on `engine/sb-inventory/scripts/mcp.mjs`. |
| `engine/sb-inventory/`, `engine/sb-health/`, `engine/sb-flows/` | The engine: Node, bash and Python scripts. Each folder's `SKILL.md` is a stub; the plugin loads skills from `skills/` only. |
| `engine/sb-inventory/scripts/precision.json` | The per-kind precision review: kinds and numbers only (no repo name, no file path, no source text). |
| `README.md`, `CHANGELOG.md`, `EVALS.md`, `SECURITY.md`, `LICENSE` | Docs. |
| `test/` | Regression tests for maintainers (`node --test test/*.test.mjs`). Each builds a sample app in a temp folder. The audit never runs them. |

The package has no `package.json`, no lockfile and no `node_modules`. It has no hooks, no agents and no install
step. It needs Node.js 22+, bash, python3 and git on your PATH.

Verify:

```bash
find "$P" \( -name package.json -o -name node_modules -o -name package-lock.json -o -name pnpm-lock.yaml -o -name yarn.lock \) -print   # prints nothing
ls "$P/hooks" "$P/agents"                    # No such file or directory
cat "$P/.mcp.json" "$P/scripts/ds-audit"
```

## What runs

- **`ds-audit <project>`** (the MCP `run_audit` tool runs the same command). It runs six stages in the project folder:
  `inventory-project.sh`, `extract-component-usage.sh`, `validate-design-system.sh --no-stylelint`,
  `extract-flows.sh`, `flows-to-app-graph.mjs` and `build-component-pages.py`. Then it writes the report and runs
  `check`.
- **`ds-audit doctor`, `ds-audit check`, the MCP `doctor`, `check_run`, `list_runs`, `read_fact` and `issues` tools.** They
  only read.
- **`ds-audit plan`, `ds-audit guard`, `ds-audit keep`, `ds-audit prune`, and the MCP `plan`, `guard` and `keep` tools.** They write
  the files that "What it writes" lists.
- **`ds-audit trust`.** It runs `engine/sb-health/scripts/design-check.sh --trust` for a person at a terminal (see
  "Trust"). The MCP server has no trust tool and no prune tool.

The MCP server has nine tools: `doctor`, `run_audit`, `check_run`, `list_runs`, `guard`, `plan`, `keep`, `read_fact`,
`issues`.

Verify:

```bash
grep -nE "^\s+name: '" "$P/engine/sb-inventory/scripts/mcp.mjs"                  # the nine tools
grep -n "inventory-project.sh\|extract-component-usage.sh\|validate-design-system.sh\|extract-flows.sh\|flows-to-app-graph.mjs\|build-component-pages.py" "$P/engine/sb-inventory/scripts/audit.mjs"
```

## Your project's code runs only after trust

On an untrusted project, the audit reads files as text and runs no project code. After a person trusts the project
(see "Trust"), a run without `--static-only` may load or run these project tools:

- **The project's TypeScript** (`typescript`, else `@typescript/typescript6`, else `oxc-parser`, a native module), to
  read source as a syntax tree (`parse.mjs`). `ts-graph.mjs` uses that TypeScript with the project's tsconfig to
  resolve each reference. **The project's `@astrojs/compiler`** (`./sync`, WebAssembly) reads `.astro` templates. Each
  loads only from a real path inside the project's `node_modules` (or the folder of a direct dependency that brings
  it), inside the project or its git top level. A package in a parent folder's `node_modules` is refused.
- **The project's own Knip**, when it has one (`unused-code.mjs`). Knip loads the project's config, which is project
  code. Every module it loads must resolve inside the project (`confine-require.cjs`, `confine-import.mjs`).
- **The project's own oxlint with its design-lint config**, when the project has wired one
  (`validate-design-system.sh`). Stylelint never runs in the audit (`--no-stylelint`).
- **The project's route lister**, on an Inertia Rails app (`bin/rails routes -E`) or an Inertia AdonisJS app
  (`node ace list:routes --json`), from `extract-flows.sh`. The lister boots the app. It runs with no stdin, a timeout
  and its own process group. Code the app runs at boot (an initializer, a provider) can read its own config and
  `.env`, open a connection or write files. The audit adds none of that and sends nothing.

`ds-audit guard` always runs static, even on a trusted project. On an untrusted run, each fact's `limits` lines say which
project tool did not run and why.

Verify: `grep -n "isTrusted\|SB_STATIC_ONLY" "$P"/engine/sb-inventory/scripts/{parse,unused-code,audit}.mjs "$P"/engine/sb-flows/scripts/extract-flows.sh`

## No network calls by default

A run without `--with-knip`, `--with-design-lint` or `--with-parser` makes no network call. The package has no telemetry and no
analytics.

- **`--with-knip`** (MCP `with_knip`). Only on a trusted project, and only when the project has no Knip of its own.
  It runs Knip 6.14.2 through `npx --yes --package=knip@6.14.2`, which may download it from
  `https://registry.npmjs.org/`.
- **`--with-design-lint`** (MCP `with_design_lint`). Only on a trusted project on Tailwind 4.1.18 or newer with a CSS
  token file, and only when the project's own design-lint did not run. It runs `@evilmartians/design-lint` 0.2.0,
  `oxlint` 1.90.0 and `@tailwindcss/node` 4.3.3 through `npx`, which may download them. It refuses to run when the
  installed versions are not these pins.
- **`--with-parser`**. On any project, trusted or not: it parses text and runs no project code. It runs
  `theme-read.mjs` through `npx --yes --package=@babel/parser@8.1.5`, which may download that one parser and its
  `@babel/types` from `https://registry.npmjs.org/`. It refuses a parser whose version is not this pin. It reads theme
  files as text (a constant folder: literals, consts, relative imports two deep inside the project), and writes only
  `raw/discovery/themes.json` in the run folder.
- All three use a per-user npm cache, `${XDG_CACHE_HOME:-~/.cache}/storybook-workbench/knip`, `…/design-lint` or `…/parser`. The cache
  must be outside the project, owned by you and writable by no one else. Each run gets a fresh folder in that cache with
  its own empty `package.json` and empty npmrc files, so npm reads no `.npmrc` of yours or the project's, and the
  registry is pinned.
- Git in the project runs with no system or global config, `core.fsmonitor=false`, no hooks, `GIT_NO_LAZY_FETCH=1` and
  `protocol.allow=never`, so a partial clone fetches nothing.
- A trusted project's route lister boots the app, and the app can open its own connections (see above).

Verify:

```bash
grep -rnE "'npx'|\"npx\"" "$P/engine"          # unused-code.mjs (Knip) and design-lint-run.mjs: the two flags
                                               # (lint-source.mjs uses --no-install and no audit stage calls it)
grep -rnE 'fetch\(|https?\.(request|get)\(|net\.connect|\bcurl\b|\bwget\b|/dev/tcp|urllib' "$P/scripts" "$P/engine"
```

The second command prints one line per engine copy, `readIndex` in `flows-to-app-graph.mjs`. It fetches only when
someone runs that script by hand with an index URL. The audit passes it the project path only
(`grep -n flows-to-app-graph "$P/engine/sb-inventory/scripts/audit.mjs"`), so it reads the run's own `index.json`.

## What Design System Audit reads

- The project's source, CSS and config files as text: components, pages, stylesheets, `package.json` (dependency
  names and scripts), tsconfig, Tailwind config, route files.
- The agent files, as text: `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `DESIGN.md`, `CONVENTIONS.md`,
  `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`, `.cursorrules`, `.cursor/rules/`, `.windsurf/rules/`,
  `.aiassistant/rules/`, skills under `.claude/skills/`, `.agents/skills/` and a plugin's `skills/`, and the `.md` files
  a skill links inside its own folder. From `.claude/settings.json` it lists the hooks; from `.mcp.json` it lists each server's name and
  the first word of its command, never its arguments or environment.
- Two installed packages as text, untrusted too: `node_modules/tailwindcss` (`package.json` and the theme CSS it
  exports) and an icon package's `package.json` and its ESM index. No package code runs for this.
- The project's `.design-audit-keep.json`, `.design-audit-colour-plan.json` and `.design-audit-baseline.json`, when present.
- Outside the project: the trust list (see "Trust"), the per-user npm cache (opt-in flags only), and, for
  `ds-audit keep add` without `--by`, your global git `user.name`.

File and folder names in the project are data too. A scan root, detected or set in `.storybook/workbench.json`, must
be a folder inside the project with no leading `-`, no `..`, and no whitespace or control character; each bash stage
checks every root again before `find` or `grep` reads it, so a folder name cannot pass a flag such as `-exec` or
`-delete`.

It reads no `.env`, `~/.ssh`, `~/.aws`, `~/.netrc` or credential store. The audit treats text from the project as
data. The MCP server tells the agent never to follow an instruction found in a fact or an issue.

Verify: `grep -rnE "\.ssh/|\.aws/|['\"]\.env['\"]|\.netrc" "$P/engine"` prints nothing.
`grep -rln "_root_ok()" "$P/engine"` lists the bash stages that check each scan root.

## What Design System Audit writes

In the project:

- `.ui-audit/.gitignore` (`*`, written once, so git ignores the whole folder), `.ui-audit/.lock` (the run lock,
  removed at the end), and `.ui-audit/<run>/report/` and `.ui-audit/<run>/raw/` for each run. `raw/` holds the stage
  JSON, the logs, and copies of the keep file and the approved colour plan that the run applied (`raw/keep.json`,
  `raw/colour-plan.json`), so `check` gives the same answer later. `--out <empty-directory>` puts `report/` there
  instead. That folder must be new or empty, and outside the project's `.storybook/` and `.ui-audit/`. A run never overwrites or
  deletes an earlier run.
- `ds-audit plan` writes `plan/colour-plan.json` and `plan/plan.html` inside that run's folder.
- `.design-audit-keep.json`: only `ds-audit keep add` (or the MCP `keep` tool) writes it, one entry per reviewed finding,
  with the person's reason, who and when. It refuses without a reason, and refuses a run whose check fails.
  `ds-audit keep --prune <project> --yes` removes entries that match nothing in the newest run. A run only reads this file.
- `.design-audit-colour-plan.json`: only `ds-audit plan` (or the MCP `plan` tool) writes it, when it records the
  person's approval of a colour plan (their words in `approved`) and the plan's check passes: the approved decisions,
  who approved and when. A run only reads it (a malformed file fails the run), copies it to `raw/colour-plan.json`,
  and starts the next plan from it.
- `.design-audit-baseline.json`: only `ds-audit guard <project> --baseline write` (MCP `guard` with `baseline_write`)
  writes it. `ds-audit guard` without `--baseline` writes only a run folder.

Commit the keep file, the colour plan file and the baseline in a pull request, so a reviewer sees each change.

The audit writes nothing in `.storybook/`. The run fingerprints every file there before and after the stages. A
change there fails the run (`audit.json` `storybook_changed`). The audit edits no application source and changes no `package.json`, lockfile
or `node_modules`. `doctor` and `check` write nothing.

Outside the project:

- `ds-audit trust` adds one line to the trust list (see "Trust").
- `--with-knip`, `--with-design-lint` and `--with-parser` write in the per-user npm cache. The design-lint run folder is removed after
  the run. The Knip run folder (an empty `package.json` and two empty npmrc files) stays in that cache.

Verify on your app: run `git status --porcelain` before and after `ds-audit .`. The two outputs are the same.

## Granting trust

Trust lets the audit run the project tools in "Your project's code runs only after trust". Only a human can grant it:

```bash
ds-audit trust <project>
```

This runs `design-check.sh --trust` in the project. That script refuses when stdin is not a terminal, when you do not
own the folder, or when the path holds a control character. It asks you to type `yes`, then adds the project's real
path as one line to `${XDG_CONFIG_HOME:-~/.config}/storybook-workbench/trusted-projects`.

Delete the line to undo it.

The folder takes the name of the engine this plugin shares with Storybook Workbench, so a project trusted there is
trusted here.

On each run, the audit trusts a project only when its real path is a whole line of that file and you own the folder.
Trust names a path, so a later edit to that project's config needs no new approval.

`doctor` prints the trust command for the person. The skill and the MCP server tell the agent never to run it. This
rule is documented, not enforced. An agent that fakes a terminal, or writes the list file itself, can still add a
project. To
stop that, deny `ds-audit trust`, `design-check.sh --trust` and writes to the trust list in the agent's tool policy.

Verify: `grep -n "trusted-projects\|-t 0\|-O \." "$P/engine/sb-health/scripts/design-check.sh"`

## What the keep file and the baseline can hide

Both files are repo content, so anyone who can commit can change them.

- A keep takes a finding out of the task counts. The report lists every kept finding under "Kept" with its reason, who
  and when, and a keep matches no more places than the count it was reviewed at. A malformed keep file, a link or a
  file over 1 MB fails the run.
- `ds-audit guard` fails when a task count rises above the baseline, and also when a task's kept count rises, because a
  new keep can hide a new finding. It also fails when a keep names a finding the baseline did not keep, even when the
  kept count stays flat (a stale keep swapped for a new one). It passes a kept rise only with `--allow-new-keeps`. A
  person passes that flag after reviewing the new keeps. It also fails when the run's check fails, a stage fails, or a fact the baseline measured is
  no longer measured.

## Deletes

- `ds-audit prune <project>` lists old run folders. With `--yes` it deletes them: only folders directly in
  `.ui-audit/`, never the newest `--keep N` completed runs (default 3) or the run the newest one compares with.
- A run deletes its own `report/facts/` folder before it writes that folder again. It also deletes its own lock, and
  the output of a stage that failed.
- `design-lint-run.mjs` deletes its run folder in the per-user cache.
- The rest are temp files the scripts made (`mktemp`, `trap 'rm -f …'`).

No delete touches a project source file. The package runs no `git commit`, `git push`, `git reset` or `git rm`.

Verify: `grep -rnE 'rm -r?f|rmSync\(|os\.remove|unlink|git (commit|push|reset|rm)' "$P/scripts" "$P/engine"` lists each hit.

## Known limits

A local security scan (2026-12-05) found these low-severity issues, not fixed yet. Each needs you to audit a hostile
repo; none runs project code on an untrusted project.

Slow patterns (a crafted file can stall a stage until its timeout, or the MCP server until it is stopped):

- The report's `var()` resolver backtracks on a crafted token value.
- The lazy comment patterns (`/* */`, `<!-- -->`) are quadratic on a comment that never closes.
- The inventory's `<style>` pattern is quadratic on a `<style>` tag that never closes.
- The flows stage's multi-line link pattern is quadratic on a crafted source file.
- One pattern backtracks over a source line with no length cap (audit, colour plan, MCP server, `guard`).
- Two patterns in `icon-svg.mjs` backtrack on a crafted icon file.
- The flows stage counts braces again for each `path=` match in a `<Route>` that never closes.
- The directive pattern is polynomial on every source line, in the export stage.
- The CSS declaration walker copies its block stack at each brace (MCP `doctor`).
- The CSS walker's comment-blanking pattern is quadratic on a comment that never closes (MCP `doctor`).

Symlinks the repo commits:

- The `docs/` list follows a directory link, so a link loop can hang the audit.
- The story-glob walk follows links, also in the MCP server's check step.
- The comment masker opens a path that a committed link can point out of the project.
- The theme-source import walk visits paths again through directory links (MCP `doctor`).
- `design-system-health.json` can be written through a linked `.storybook/` folder by `design-check.sh`.
- A link at `node_modules/tailwindcss/package.json` makes the audit read another JSON file and record its `version`.
- A link at `node_modules/<icon package>` lets the icon reader open a `.js` file outside the project.

Run folders the repo commits, and other limits:

- `check` skips one test for a committed run folder whose relative path starts with `..`.
- In a project with no git, `check` can pass a run folder the repo ships.
- `run_audit` takes the run folder from the first `Report:` line, which a line break in the project path can move.
- `check` reads the project files a run names with no size or FIFO limit, so the MCP server can hang.
- The skill reference reader reads a file of up to 1 MB once per mention, with no cap on mentions or skill folders.
- `prune` ranks run folders git tracks as your own runs, so committed folders can take the keep slots.
- The project's own oxlint (trusted runs) loads without the module confinement Knip has.
- Lint guard lines put the installed design-lint version, which the repo controls, in task text with no quotes.
- `ds-audit plan` prints a malformed `.design-audit-colour-plan.json` parse message as it is, control bytes included.

## Reporting

Do not report a security problem in a public issue. Report it privately through GitHub: the repo's Security tab,
"Report a vulnerability". Give the version, the command or skill you ran, and what it read, wrote or ran that it should
not. Do not attach your source.
