# Changelog — design-system-audit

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
