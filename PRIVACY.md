# Privacy policy

Design System Audit collects no personal data and sends nothing to its author or to any other service.

- **It runs on your machine.** The plugin is a skill and a command-line tool that run inside your coding agent (Claude Code
  or Codex) on your computer. It has no server, no account and no sign-in.
- **What it reads.** The source files of the project you ask it to audit, as text. It runs none of your project's code.
- **What it writes.** Only the `.ui-audit/` folder inside that project: the report, the facts and the task list. When
  you approve a colour plan, it also writes `.design-audit-colour-plan.json` in the project root. The files stay on your
  machine unless you commit or share them.
- **Network.** A run makes no network call. It has no telemetry and no analytics. Three opt-ins may download a pinned
  tool from the npm registry (`https://registry.npmjs.org/`): Knip (`--with-knip`) and design-lint
  (`--with-design-lint`), which run only after a person trusts the project, and a parser that reads theme objects in
  code (`--with-parser`, on any project; it runs no project code). Nothing from your project is sent anywhere.
  [SECURITY.md](SECURITY.md) lists each one and how to check it.
- **Your coding agent.** The agent you run the plugin in (Claude Code, Codex) sends your conversation, and the files it
  reads, to its own model provider under that provider's terms. The plugin adds no other recipient.

Questions: open an issue at https://github.com/strongeron/design-system-audit/issues.
