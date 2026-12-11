# Design System Audit

> **Design System Audit is a design-system audit plugin for Claude Code and Codex by [Evil Martians](https://evilmartians.com/). It finds hard-coded colours and sizes, unused components, missing hover and focus styles and unreachable pages in your React, Astro, Svelte or Vue apps. Every finding has a file:line. Your agent fixes them in ordered pull requests, and a count guard in CI fails when a count goes up again.**

```text
$ ds-audit guard .
check: PASS — 96 counts recounted from 20 evidence lines, 0 missing; 0 items unchecked
guard: colours rose from 0 to 1
guard: FAIL (1 task count rose; the run is .ui-audit/<run>/report)
```

> **Version 0.1.5.**

## Questions Design System Audit answers

- Which components are never used?
- Where are colours, sizes and spacing hardcoded (hex values, Tailwind palette classes, arbitrary values like `p-[13px]`) instead of taken from design tokens?
- Which buttons and inputs have no hover, focus or disabled style, and where are focus rings removed?
- Which pages does your navigation never reach?
- Did the last pull request make the drift better or worse?

In many teams, coding agents now write much of the UI, and each pull request can add a raw colour or a one-off size
that review does not catch.

To illustrate: we ran the audit on 29 open-source apps. 28 had raw or palette colours outside the tokens
(a median of 105 places per app), and 28 had raw sizes (a median of 247). 21 apps had buttons or inputs with no hover, focus or disabled
style. Of the 11 apps with agent rule files, 6 name tokens or files that no longer exist, and an agent reads those
rules before it writes the next screen. [`docs/PROOF.md`](docs/PROOF.md) gives the run.

A prompt can find this drift once. This plugin's CLI gives the same counts on the same code, and a count guard in CI fails
when a count grows.

Design System Audit is for the people who own a frontend that agents help write: a design engineer, a front-end
lead, or an agency that hands over an audit.

It reads a React, Astro, Svelte or Vue app as text. It installs nothing in your repo and doesn't run your project's code unless you allow it. The audit works in three steps:

1. **Find.** Shows where your UI drifted from the design system, with `file:line` proof for each finding.
2. **Fix.** Gives your agent ordered pull requests, each with its rules, its findings and the checks to run.
3. **Hold.** The Lint rules pull request tells your agent which rule to turn on in the linter your repo already runs, where that linter has one.
   The count guard (`guard`) fails in CI when a fixed count goes up again. Neither check calls a model.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/bento-outputs.png">
  <img src="docs/bento-outputs-light.png" alt="What one run gives you: a terminal run, a checked report, tasks for your agent, a colour plan you approve, the agent setup checklist, and lint rules with a lint guard">
</picture>

**Contents:** [Installation](#installation) · [When to use](#when-to-use-design-system-audit) · [Not a fit](#design-system-audit-is-not-a-fit-when) ·
[How to use](#how-to-use-design-system-audit) · [What you can call](#what-you-can-call) · [Compare with other tools](#compare-with-other-tools) ·
[What we measured](#what-we-measured) · [How it works](#how-design-system-audit-works) · [Info for teams](#info-for-teams-that-adopt-design-system-audit) ·
[Requirements](#requirements) · [Security review](#security-review) · [Sending feedback](#sending-feedback)

## Installation

**Claude Code** (2.1.337 or newer):

```bash
claude plugin install design-system-audit --marketplace strongeron/design-system-audit
```

The install adds a marketplace called `design-system-audit`.

**Codex** (0.174.0 or newer):

```bash
codex plugin marketplace add strongeron/design-system-audit
```

```bash
codex plugin add design-system-audit@design-system-audit
```

In Codex, the skill runs the `ds-audit` CLI; there is no MCP (Model Context Protocol) server.

**Google Antigravity** (tested on the Antigravity app 2.39, macOS): clone the repo into Antigravity's plugin folder,
then quit and reopen Antigravity.

```bash
git clone https://github.com/strongeron/design-system-audit ~/.gemini/config/plugins/design-system-audit
```

If you use Antigravity's `agy` CLI, `agy plugin install https://github.com/strongeron/design-system-audit` does the same.

Plugins → Design System Audit then lists the `/audit` skill and the `ds-audit` MCP server. Antigravity asks before each MCP tool
runs the first time.

To use it, start a conversation with your app's folder as the workspace. Type `/audit`, pick a suggested prompt on
Plugins → Design System Audit, or ask "Run a design system audit of this repo". When Antigravity asks to run a `ds-audit` tool, allow
it; "Yes, and always allow in this conversation" stops the repeat prompts. The reply names the report,
`.ui-audit/<run>/report/index.html`, and the first pull request.

Needs Node.js 22+, bash, python3 and git, on macOS or Linux (see Requirements).

Start a new session after install. To check, ask for an audit in a copy of your app: the run ends with
`check: PASS` and a `Next:` line that names the first pull request.

The `ds-audit` CLI ships inside the plugin, at
`~/.claude/plugins/cache/design-system-audit/design-system-audit/0.1.5/scripts/ds-audit` (Codex: `~/.codex/plugins/cache/design-system-audit/design-system-audit/0.1.5/scripts/ds-audit`).
The commands below that start with `ds-audit` use that path; CI clones the repo instead (see Rollout).

### Updating or removing

**Claude Code:**

```bash
claude plugin marketplace update design-system-audit
```

```bash
claude plugin update design-system-audit@design-system-audit
```

**Codex** (`plugin add` installs the newest version from the upgraded marketplace):

```bash
codex plugin marketplace upgrade design-system-audit
```

```bash
codex plugin add design-system-audit@design-system-audit
```

**Antigravity:**

```bash
git -C ~/.gemini/config/plugins/design-system-audit pull
```

If you installed with `agy plugin install`, run that command again instead: it replaces the installed copy.

Then, start a new session (in Antigravity, quit and reopen the app).

To remove it, in **Claude Code**:

```bash
claude plugin uninstall design-system-audit@design-system-audit
```

In **Codex**:

```bash
codex plugin remove design-system-audit@design-system-audit
```

In **Antigravity**, uninstall it on Plugins → Design System Audit, or delete `~/.gemini/config/plugins/design-system-audit`.

The [CHANGELOG](CHANGELOG.md) lists what changed in each version and any step an update needs.

## When to use Design System Audit?

- Coding agents write much of your UI, and it drifts from your tokens and components.
- You've joined or inherited a codebase and need a map of its UI system: components, tokens, pages, what nothing uses.
- You plan a redesign, a rebrand or a theme change, and need every hard-coded colour, size and spacing value first.
- You moved to Tailwind 4, shadcn/ui or a new token set, and want palette classes such as `bg-blue-500` moved onto
  role tokens.
- You suspect dead components, tokens, exports or dependencies.
- Buttons and inputs may lack hover, focus or disabled styles, or a focus ring was removed.
- Your AGENTS.md, CLAUDE.md, DESIGN.md, Cursor rules (`.cursor/rules/` or `.cursorrules`), Copilot rules or skills may
  name tokens and files that no longer exist.
- You need before/after numbers for a clean-up, per area and per pull request.
- You want CI to fail when drift grows back: a task's count goes up, or a kept finding appears with no review.
- You audit a client's app (agency or consultancy) and need a report with file:line proof to hand over.

It works with a partial design system; a few tokens or a small component folder is enough.

## Design System Audit is not a fit when...

- **Reviewing one diff or one pull request.** Each run audits the whole app; `guard` also runs a full audit.
- **A lint rule for each new line.** `guard` holds counts per task, so a fix and a new finding in the same task
  cancel out. To block every new raw value, add a lint rule; the Lint rules pull request proposes one.
- **Visual or rendered checks.** It reads code as text and takes no screenshots. Use a visual regression tool for that.
- **Apps that are not web front ends** (SwiftUI, Android, Flutter).
- **Styling only in CSS-in-JS** (styled-components, Emotion, Linaria, StyleX, MUI, Panda): a theme object written in JS
  or TS is read only with `--with-parser` (a pinned parser; no project code runs). Without it the colour system reads
  *not measured* there, not absent.

## How to use Design System Audit

Your agent that runs the audit can read [`AGENTS.md`](AGENTS.md): install, run, CLI paths, rules and exit codes.

1. **Install** (see Installation above), then open Claude Code or Codex in your app's folder. Use a copy or a fresh branch for
   the first run.
2. **Ask for an audit:** `/design-system-audit:audit` (in Codex, `$design-system-audit:audit`; in Antigravity, `/audit`), or in plain language:
   "_audit the design system of this app_". It starts right away. It reads your code and writes its results to
   `.ui-audit/`. Nothing in your app changes until you approve a plan. If you have many skills installed, an agent can
   leave some out of its list and run a different audit: use the command form, and the reply names a `.ui-audit/`
   report.
3. **Read the report** at `.ui-audit/<run>/report/index.html`. The top says what to fix and where to start.
   "Numbers checked" means `check` counted every number again from its `file:line` evidence. (A row that reviewers
   often found wrong says so: read those findings in their file first.)

   <picture>
     <source media="(prefers-color-scheme: dark)" srcset="docs/report-overview.png">
     <img src="docs/report-overview-light.png" alt="The top of the report page from a real run on the acme demo app: &quot;Numbers checked&quot;, 7 to fix and 4 to watch, start with pull request 1, Agent setup, and a Status table of six pull requests in order, each with its findings and its tasks">
   </picture>

4. **Approve the colour plan.** Before any colour edit, each raw colour gets a role and keeps its exact value unless
   you accept a change.
5. **Let the agent fix one pull request at a time.** A run writes `tasks.md`: its tasks, grouped into pull
   requests, in order: Components (dead components, props never passed, missing hover, focus and disabled styles),
   Tokens, Role tokens, Sizes, Lint rules. Each task holds its rules, its findings with `file:line`, the pages to check by
   eye, and a Validate step ("was N, now 0").

   <picture>
     <source media="(prefers-color-scheme: dark)" srcset="docs/tasks-stack.png">
     <img src="docs/tasks-stack-light.png" alt="The fix plan in tasks.md of one run on the acme demo app: a bar of 1,065 findings split into six pull requests, in order. Pull request 1, Agent setup, is highlighted as the one to start with: 5 checks failed, with its steps (write DESIGN.md, link it in AGENTS.md, fix a dead path). Then Components 121, Tokens 279, Role tokens 521, Sizes 144, and Lint rules last: 8 guards to set, one per task, each on once its count is 0">
   </picture>

6. **Run it again, or hold the gains in CI.** The next report shows what was fixed, what is new and what is left.
   Run `ds-audit guard . --baseline write` once and commit the file; then `ds-audit guard .` in CI fails when a task's count
   goes up or a new kept finding appears without review. It also fails when a count goes down, until the fix pull
   request commits the lower count with `ds-audit guard . --baseline tighten`. From then on, `guard` fails when the fixed count grows back.
   `guard` runs the static audit only, so it does not hold the Knip and design-lint tasks (`--with-knip`,
   `--with-design-lint`): your own lint rules hold those, from the Lint rules pull request in `tasks.md`.

   <picture>
     <source media="(prefers-color-scheme: dark)" srcset="docs/guard-fails.png">
     <img src="docs/guard-fails-light.png" alt="The count guard (guard) as a chart: the raw colours baseline is 25, one added colour takes it to 26 and guard fails with exit 1; each fix with --baseline tighten lowers the line toward 0">
   </picture>

When a finding is intended, say so! The agent records it alongside your reason (`keep`), and the next run counts it as
kept, not open.

## What you can call

The agent calls these MCP tools in Claude Code. In Codex, and in your own terminal or CI, the same steps are `ds-audit`
commands. [`docs/REFERENCE.md`](docs/REFERENCE.md) lists every flag.

| MCP tool | CLI | What you get |
|---|---|---|
| `doctor` | `ds-audit doctor .` | What each fact can measure in this project, and the one step that raises it. Runs no project code. |
| `run_audit` | `ds-audit run .` | A run folder in `.ui-audit/`: the report page, `tasks.md` and the facts, checked before you see them. |
| `check_run` | `ds-audit check <run>/report` | Every number counted again from its `file:line` evidence; a list of failures if any. |
| `issues`, `read_fact` | (in the report) | The findings as data, with evidence, for the agent to fix from. |
| `plan` | `ds-audit plan <run>/report` | The colour plan: each raw colour mapped to a role, for you to approve before any edit. |
| `keep` | `ds-audit keep add <run> <finding> --reason "…"` | An intended finding recorded with your reason; the next run counts it as kept. |
| `guard` | `ds-audit guard .` | The count guard: fails when a count goes up again. Calls no model. |
| `list_runs` | `ds-audit prune .` | Earlier runs (the CLI lists old ones and deletes them with `--yes`). |
| (person only) | `ds-audit trust .` | Lets the audit run your project's own tools. An agent never runs it. |

## Compare with other tools

| Tool | Good at | What Design System Audit adds |
|---|---|---|
| **Your agent alone** | Finding problems. It can also render the app, which this plugin does not. | Counts recounted from `file:line`, a colour plan you approve, ordered pull requests, and a CI count guard that fails when a count goes up again. How often findings were right, and the limits of that review, are in [`EVALS.md`](EVALS.md). |
| **Design-token linters** (`@evilmartians/design-lint`, `@shadcn/lint`) | Stopping new raw values in each change. `@evilmartians/design-lint` is also from Evil Martians: it holds the line on new code. | The backlog already in your repo, split into ordered pull requests. The last pull request tells your agent which lint rule to turn on, once that task's count is 0, using a linter your repo already runs. Kinds with no lint rule are held by the count guard only. |
| **Unused-code and visual tools** (Knip, Chromatic) | Unused files, exports and dependencies; what each change does to the screens. | The code-level backlog visual review cannot see: values typed by hand, palette classes that should be role tokens, dead components, and a colour plan you approve. Knip runs here as an opt-in on a trusted project. |

[`docs/REFERENCE.md`](docs/REFERENCE.md) also covers fallow, Tailwind class linters, component usage tools, and an earlier run where the agent alone found more than the audit.

## What we measured

Against the same expert-designer prompt with no plugin (Claude Opus 5.5, 7 apps, 27 runs). The version, details and
limits are in [`EVALS.md`](EVALS.md), section 1.

| | Expert prompt alone | Expert prompt + plugin |
|---|---|---|
| Findings right, blind review over 2 rounds | 86.1% (62 of 72) | 92.8% (141 of 152); task rows 95.7% |
| Prose claims right (not task rows) | 86.1% (62 of 72) | 90.2% (74 of 82) |
| Findings with a file and line | 25–72% | 42–80% |
| Cost per run, mean | $5.71 | $1.68 |
| Time per run, median | 30 min | 7 min |
| Same findings on a second run | 3–22% overlap | 14–38% overlap; `guard` gives the same counts every time, with no model calls |
| Renders the app | yes (screenshots) | no (code only) |

Every count passes `check` before you see it: the run counts it again and confirms each file:line. A fact it could not measure says "not measured", and is never reported as 0.

From release testing:

- **Every number is checked again.** On twenty, `check` recomputed 95 counts, with 0 unchecked.
- **Large monorepos finish.** twenty took 29 min, appsmith 12 min and sentry 11 min, with every stage complete.
  `check` passed on 31 React, Astro, Svelte and Vue apps (29 open source). [`docs/PROOF.md`](docs/PROOF.md) gives the
  version and date of each number in this list.
- **The fix comes as ordered pull requests.** A Sizes pull request with more than 150 places splits by folder
  into at most 3 parts, each with its own Copy text, the same in `tasks.md` and through MCP.
- **The lint rule comes from your linter.** A task keeps a rule your repo already has, uses a Tailwind lint package
  you already run (`@shadcn/lint`, `eslint-plugin-better-tailwindcss`, `eslint-plugin-tailwindcss`), names a
  design-lint rule to turn on, or gives a rule for the ESLint, stylelint, Biome or oxlint setup you run. It adds no package. Each rule
  gave 0 errors on clean code and 1 error on each drift line in a real install; [`docs/PROOF.md`](docs/PROOF.md) lists
  the linter versions. Kinds with no lint rule (components, unused code, props, states, contrast, pages) are held by
  the count guard only.
- **A fixed count that grows back fails CI.** In the test suite, a fix lowers a count; `guard` fails until the pull
  request commits the lower count with `--baseline tighten`; then `guard` passes; then the fixed value comes back and
  `guard` fails. [`docs/PROOF.md`](docs/PROOF.md) names the test.
- **Reads repos you do not trust as text.** It runs none of the project's code or git config unless a person allows
  it. [`SECURITY.md`](SECURITY.md) lists what it runs and the open low-severity limits, and
  [Security review](#security-review) lists our scans.

---

<img src="https://cdn.evilmartians.com/badges/logo-no-label.svg" alt="" width="22" height="16" /> Design System Audit is built by **[Evil Martians](https://evilmartians.com/)**, an American design and engineering consultancy for startups. We build design systems for teams whose UI coding agents write, and this audit is how that work starts: we run it on the app first, then build the design system from its facts. Evil Martians do FDE for Decagon, help bolt.new scale, and run LLM benchmarks for the Rails Foundation.

Designed and built by [Gleb Stroganov](https://github.com/strongeron) at Evil Martians.

Want a team to set this up with you? See our [design system for coding agents](https://evilmartians.com/services/design-system-for-coding-agents) service, and read how we [audit vibe-coded UIs and find hidden bugs in hours](https://evilmartians.com/chronicles/storybook-workbench-audit-vibe-coded-uis-and-find-hidden-bugs-in-hours).

---

## How Design System Audit works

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

The dashed steps need a person: trust, approving the colour plan, and keeping a finding.

## Info for teams that adopt Design System Audit

- **Cost.** The CLI run takes about 3 minutes on a mid-size app and 10 to 30 on a large monorepo (twenty, appsmith, sentry). A full agent session with the audit took a median of 7 minutes in the eval. In the eval it cost $1.68 per
  run (Claude Opus 5.5, medium effort). `guard` uses no model: CI pays only its runner minutes (about 3 on a mid-size
  app).
- **Risk.** It reads your source as text, installs nothing in your repo, writes its results to `.ui-audit/` and has no
  telemetry. When you ask, it also writes three files you commit: `.design-audit-keep.json` (kept findings),
  `.design-audit-baseline.json` (the count guard baseline) and `.design-audit-colour-plan.json` (the approved colour plan). Running your project's own tools (TypeScript, Knip, a
  route lister) needs `ds-audit trust .`, which a person runs at a terminal; the skill tells the agent never to run it.
  To enforce that, deny `ds-audit trust` in your agent's tool policy. The CLI sends nothing; the agent reads the report
  and the files it names, as in any session with your model provider.
  Knip 6.14.2, design-lint 0.2.0 and @babel/parser 8.1.5 run through npx only when you turn them on. [`SECURITY.md`](SECURITY.md) lists what
  it reads, writes and runs, with a command to check each claim.
- **Rollout.** Pilot on one repo: one run, one fix pull request, one run again. Then write the count guard baseline and add
  the count guard to CI:

  ```yaml
  # .github/workflows/design-audit.yml
  name: design-audit
  on: pull_request
  jobs:
    guard:
      runs-on: ubuntu-latest
      steps:
        - uses: actions/checkout@v4
        - uses: actions/setup-node@v4
          with: { node-version: 22 }
        - run: git clone --depth 1 --branch v0.1.5 https://github.com/strongeron/design-system-audit .ds-audit
        - run: .ds-audit/scripts/ds-audit guard .
  ```

  The CI runner needs Node.js 22, bash, python3 and git (the Ubuntu runner has bash, python3 and git). When you
  change the tag, write the baseline again: `guard` refuses a baseline from another version.
- **What to report?** The report gives the status of each area and "was N, now M" for each task between runs. Your CI
  history shows each pull request `guard` stopped. Precision per finding kind is in [`EVALS.md`](EVALS.md): plain
  colour, size and spacing values were near 100% right; unknown utility classes, undefined tokens and dead components
  were the weak kinds. In the pilot, check those by hand.
- **Ownership.** An intended finding becomes a kept finding with `keep`: a reason is required, and the owner is
  `--by` or your git user name. `guard` fails when a new kept finding appears until a person reviews it. To name who
  approves, add `.design-audit-keep.json`, `.design-audit-colour-plan.json` (the approved colour plan, written when
  `plan` records the person's yes; the next run's plan starts from it) and `.design-audit-baseline.json` to your CODEOWNERS.
- **Lock-in.** MIT. [`EVALS.md`](EVALS.md) names the version of each eval. Every
  result is a plain file in `.ui-audit/` (JSON, Markdown, HTML). It runs in Claude Code and Codex; the evals ran on
  Claude only. Remove it with one command (see Updating or removing, under Installation).

Commands, flags, exit codes, MCP tools, opt-ins, an example run and a comparison with other tools are in
[`docs/REFERENCE.md`](docs/REFERENCE.md). The words the report uses are defined in [`docs/GLOSSARY.md`](docs/GLOSSARY.md).

## Requirements

- Node.js 22 or newer, bash, python3 and git on your PATH; macOS or Linux.
- A React, Astro, Svelte or Vue app; SolidJS and Preact work through the JSX scan. `check` passed on
  umami (Next.js), a Next.js 16 app on Tailwind 4, slowreader (Svelte 5), uptime-kuma (Vue 3, Bootstrap),
  martian-explainer (SolidJS) and astro-paper (Astro).
- Visual states are read from code. A kit component, a global stylesheet or a parent class can give the state, so
  open the place in a browser first.
- Props in Svelte and Vue are read from the common forms (`$props()`, `export let`, `defineProps`, the `props:`
  option). A component whose props it cannot read says "not measured", and the props row shows partial.
- Not tested: Windows.

## Security review

Design System Audit reads code you may not trust, so we scan the built package (the same files you install) with the
[Claude Security plugin](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/claude-security)
before a release.

The scan splits the package into parts, and one researcher reads each part. A panel of verifiers then challenges each
finding before the scan reports it. A clean scan does not prove that the package is safe; it shows what we checked and
what we found.

We've scanned the entire package four times.
1. The first two scans reported high findings (5, then 2); we fixed these, and
no scan since has found one.
2. The latest whole-package scan (pre-release 21, 101 files, 78 researchers) found
0 high, 4 medium and 29 low. All 4 medium and 5 low are fixed; the other 24 low are listed in SECURITY.md.
3. A scan of the next change (38 files) found nothing.

Here's what the scans check:

- **Untrusted repo text.** The audit reads your files as text and runs none of your code unless you trust the project.
  The scans look for any way a file name, a comment or a doc line could become a command, a path outside your project,
  or an instruction to the agent.
- **What runs.** Knip and design-lint run only after you trust the project. Their versions are pinned. The scans check that
  they cannot load code from a `node_modules` outside the project.
- **What it writes and sends.** The scans check that the audit writes only `.ui-audit/` and, when you ask, its three
  `.design-audit-*.json` files in your project, and sends nothing over the network by default.

The low findings that are still open (slow regex cases on huge inputs, symlink edge cases and similar) are listed
under "Known limits" in [`SECURITY.md`](SECURITY.md). Each line says what can happen and what limits it. Report a
security problem as SECURITY.md describes, not in a public issue.

## Sending feedback

Issues are public, so do not attach the report page, `.ui-audit/` files or private code. Paste only the lines needed.

- **A finding is wrong** (false positive, missed drift, a wrong count): [open the form](../../issues/new?template=wrong-finding.yml).
- **The agent got stuck** (a run, a fix pull request or the count guard): [open the form](../../issues/new?template=agent-stuck.yml).
- **A security problem:** report it as [`SECURITY.md`](SECURITY.md) describes, not in an issue.

## License

MIT. Built by Evil Martians.
