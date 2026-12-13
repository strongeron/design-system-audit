# Changelog — design-system-audit

## 0.1.6

### Fixed

- **Every MCP tool states all four annotation hints.** `doctor`, `check_run`, `list_runs`, `read_fact` and `issues`
  did not set `destructiveHint`; each now says `false`. What the tools do has not changed.

## 0.1.5

### Fixed

- **In Antigravity, the skill's link to the glossary works.** The skill named the glossary with a Claude Code
  variable, `${CLAUDE_PLUGIN_ROOT}`, which Antigravity does not fill. It now says `docs/GLOSSARY.md` in the plugin
  root, as the Codex skill does.

### Changed

- **The README gives the Antigravity command, `/audit`, and says when to use the command form**: an agent with many
  skills installed can leave the audit skill out of its list and run a different audit.

## 0.1.4

### Added

- **Google Antigravity support.** The package ships `.antigravity-plugin/plugin.json` and `mcp_config.json`, so a
  clone in `~/.gemini/config/plugins/design-system-audit` loads as a native Antigravity plugin: the `/audit` skill and
  the `ds-audit` MCP server, which Antigravity starts with `${PLUGIN_ROOT}`. Tested on the Antigravity app 2.39
  (macOS): an audit from one prompt gave the same counts as the CLI, and check passed. Claude Code and Codex use
  their own manifests and do not change.
  With Antigravity's `agy` CLI, `agy plugin install https://github.com/strongeron/design-system-audit` installs it too.

### Changed

- **When the MCP tools are not loaded, the skill names where to enable them** in Claude Code (`/mcp`) and in
  Antigravity (Plugins, this plugin, MCP).

## 0.1.3

### Fixed

- **The report's Pages tree no longer draws the component library's badge over the file path.** The badge column
  (SHADCN and the like) was narrower than the badge. It is wide enough now, and a longer library name ends in "…"
  with the full name on hover.

## 0.1.2

### Added

- **Ready for the Codex plugin directory.** The Codex manifest has the listing fields the directory asks for: a short
  description of at most 30 characters, a long description, capabilities, website, support, privacy policy and terms
  links, and the icon as `composerIcon` and `logo` (`assets/icon.png`). A new `PRIVACY.md` says what the plugin
  reads, writes and sends: no personal data, no telemetry, no network call without an opt-in.
- **A glossary.** `docs/GLOSSARY.md` defines the words of the report and `tasks.md` (finding, place, not measured,
  pattern, kept finding and the rest). `AGENTS.md`, the README, the reference and both skills link to it.

### Changed

- **In Claude Code the skill runs the audit only through the plugin's MCP tools.** If they are not loaded, it says so
  and asks you to enable them in `/mcp`; it no longer runs the CLI instead. The CLI is still in `scripts/` for CI, and
  the Codex skill still uses it.

### Fixed

- **The colour plan's Colour roles table shows a new role once it is filled.** It said "missing: suggested new role"
  and drew only the light colour, even after the agent gave the role a value in each theme. It now says "new role,
  filled" and draws each theme's value. A role that still has no value in a theme says which one ("needs a value in
  dark").
- **The report draws a Hugeicons icon that is an alias.** An icon such as `DragIcon`, which the package exports as
  another icon (`Drag01Icon`), showed its name's letters. It now draws the icon it names.

## 0.1.1

### Changed

- **Report: the Status table says what to fix.** Each row is one pull request, in order, with its number, its findings
  and its tasks with counts (for example "93 Add missing visual states · 18 Remove props never passed · 10 Remove dead
  components"). One line under the table says how sure the run is ("check each in its file", or how many are proved).
  It replaces the old "open 121 (0 to do, 121 to check, 0 kept)" cell and the separate Pull requests list.
- **Agent setup is now pull request 1** (branch `ui-audit/agent-setup`), when an Agent setup item fails. Its lines in
  AGENTS.md, CLAUDE.md or DESIGN.md steer your agent through every later pull request, so it goes first; it was a task in
  the last pull request (Lint rules). The CLI `Next:` line, the report and the MCP tools follow the new order. Its items
  count as proved: a file or a line is there or it is not.

## 0.1.0

First public release.

- **Audit.** Reads a React, Astro, Svelte or Vue app (SolidJS and Preact through the JSX scan) and measures it against
  its design system: components and where they are used, missing hover, focus and disabled styles, tokens, raw and
  palette colours, sizes and spacing, icons, pages that no navigation reaches, unused code, and the files that steer
  coding agents (AGENTS.md, CLAUDE.md, DESIGN.md, Cursor, Copilot and Windsurf rules, skills, hooks, MCP servers).
- **Checked numbers.** Every finding has a file:line. `check` counts every number again from the run's records before
  anyone sees it. A fact the audit could not measure says "not measured", never 0.
- **A plan your agent can run.** One report page and `tasks.md`: pull requests in a set order (Components, Tokens,
  Role tokens, Sizes, Lint rules), each with its rules, its findings and a Validate step ("was N, now 0").
- **A colour plan you approve** before any colour edit. Each raw colour gets a role and keeps its exact value unless
  you accept a change.
- **Kept findings.** `keep` records a finding you intend, with your reason and an owner.
- **Count guard.** `guard` fails CI when a task's count goes up, or when a new kept finding appears without review. It
  calls no model.
- **Claude Code and Codex.** Claude Code gets the skill and an MCP server with 9 tools; Codex gets the skill and the
  `ds-audit` CLI.
- **Safe by default.** The audit reads your app as text: it installs nothing, runs none of your project's code and
  makes no network call. Knip and design-lint run only after a person trusts the project (`--with-knip`,
  `--with-design-lint`); a pinned parser for theme objects in code (`--with-parser`) needs no trust and runs no project code.
- **Requirements.** Node.js 22 or newer, bash, python3 and git, on macOS or Linux.
