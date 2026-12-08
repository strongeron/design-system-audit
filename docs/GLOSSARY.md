# Glossary

Terms used in the audit report and its facts. One meaning per word.

**Fact**
One thing a run measures, such as components, tokens or values: its counts, its records with file:line evidence, and its limits.

**Finding**
One record that breaks a design-system rule, with the file:line where it is. A task counts its findings.

**Place**
One file:line in the source where a finding, a colour or a call site is. The places of a task size its pull request.

**Task**
One fix an agent can do: its rules, its findings with their places, and a Validate step. Each task has one count.

**Issue**
A group of findings of one kind, as the agent reads them: each row with its evidence and one fix line.

**Pull request**
One branch of tasks, in a set order: Agent setup (only when an Agent setup item fails), then Components, Tokens, Role tokens, Sizes, Lint rules. Each holds the tasks of its Status area.

**Pull request part**
One branch of a split sizes pull request, by folder.

**Status area**
One of the groups the Status counts, each named as its pull request: Agent setup (only when an item fails), Components, Tokens, Role tokens, Sizes, Lint rules. Each reads good, open (N) or not measured. "Design system" is the product subject, never an area.
_Avoid_: Linters, Clean-up (as area names)

**Check**
The step that counts every number of a run again from its records and confirms each file:line. A number is quoted only from a run whose check passed.

**Not measured**
A count the audit could not read. Its limits say why. It is never 0 and never a pass.

**Proved · pattern**
How a finding is known. *Proved* (to do): a parser, the type checker, Knip or design-lint shows it. *Pattern* (to check): a text or name match; read it in its file first.

**Kept finding**
A finding a person reviewed and decided stays, with their reason and name. No task counts it; the Kept list shows it.
_Avoid_: exception, waiver

**Agent setup**
What steers coding agents on UI in the repo: the design doc, agent files, rules, skills, hooks and MCP servers, and the checklist the audit judges them by.

**Route**
A URL the app answers, such as `/layouts` or `/primitives/components/:id`.
_Avoid_: path, screen

**Page**
What a route shows: the page component and every component it renders.
_Avoid_: view, screen

**Component**
A function or class that renders UI and that the audit finds declared in the app's source.
_Avoid_: part (in the report; a pull request part is another term), widget, element

**Page component**
The component a route mounts, exported by the route's page file.
_Avoid_: page part, page export

**Kit component**
A component declared in the project's UI kit folder, for example `components/ui`.
_Avoid_: primitive, base component

**Vendored component**
A kit component installed from a registry, not written by the team. Its unused props are the registry's, not the team's drift. A UI folder the registry does not name is the team's own.
_Avoid_: library part, third-party component, installed primitive

**App component**
A component declared outside the UI kit folder.
_Avoid_: custom component, feature component

**Call site**
One place in the source where a component is written as a JSX tag.
_Avoid_: usage, instance

**Dead component**
A component that the app never renders: the audit finds no page that reaches it.
_Avoid_: unused component (unused is wider: see Unused)

**Unused**
Code, a token or a package that nothing uses. A dead component is one kind of unused code.
_Avoid_: orphan (except for tokens)

**Orphan token**
A token the project declares and no code uses.
_Avoid_: unused token, dead token

**App shell**
The components that every page renders, such as the header and the theme provider.
_Avoid_: layout, chrome

**Contrast pair**
One foreground colour and the background it sits on, in one theme and one state, with file:line evidence.
_Avoid_: colour combo, token pair

**Measured · likely · not measured (contrast)**
How sure the audit is of a contrast pair's background. *Measured*: the same element or CSS rule sets both sides, or two role tokens name each other. *Likely*: the background comes from a parent in the same file or from the page background. *Not measured* (see **Not measured**): a side resolves to no single colour; the record says why.
_Avoid_: guessed, inferred, unknown

**Lint guard**
The client's own lint rule, turned on as an error in the same pull request that fixes the findings it stops. A task's "Lint guard:" lines in the task list name its lint guard. A rule counts as a task's lint guard only when it catches that task's kind of value: a rule named for colours that catches palette classes is no guard for hex colours.
_Avoid_: guard (alone), gate, check (for this meaning)

**Repo check**
A script the repo already runs that fails when a count rises.
_Avoid_: gate, ratchet

**Count guard**
A command that runs the audit and fails when a task count rises above the committed baseline, or falls below it before the lower count is committed (`--baseline tighten`). The baseline counts only when git tracks it, so CI reads the same file. So when a fixed count grows back, CI fails.
_Avoid_: guard (alone), ratchet, baseline check, CI count check, count check

**Scan root**
A folder the audit reads. A workspace package with no UI file, no stylesheet and no theme or token file that holds a colour is not one; the report names each package it left out.
_Avoid_: source dir, target

**Scope**
The folders a run reads: its scan roots, or the folder a person names for the run.
_Avoid_: target, coverage

**Earlier run**
The newest previous run of the same project and scope whose report passed the check.
_Avoid_: last run, previous audit

**Run comparison**
Each task's count in this run next to its count in the earlier run.
_Avoid_: delta, diff, trend

**Written rule**
A line in the client's own agent or design docs that says how UI code must be written, such as "never use hex".
_Avoid_: convention, prohibition, guideline

**Component family**
Two or more components in the app that play one role, such as three buttons, found by name stem or root tag.
_Avoid_: duplicate, clone, variant (a variant is a prop value of one component)

**Canonical member**
The one member of a component family that the others should merge into.
_Avoid_: main component, original

**Role token**
A token named for what it does (`--primary`, `--destructive`, `--success`), declared for the whole app or for a theme. A var set on one element is not a role token. A status colour (success, warning, danger) maps only to a status role token.
_Avoid_: semantic colour, alias token

**Colour system**
The app's set of role tokens. *Present*: at least one role token exists. *Absent*: no colour token is named for what it does. *Not measured* (see **Not measured**): the audit could not read the tokens (the stage failed or timed out, or the theme is an object in JS or TS code that no parser read), so it says neither present nor absent.
_Avoid_: semantic system, semantic colours

**Colour plan**
One row per raw colour or palette class, each with a suggested role token: an existing one, or a new one from the catalogue. A person approves it before any colour edit. The approved plan is a project file that the next run starts from.
_Avoid_: colour map, semantic plan

**Exact match**
A plan row whose colour equals an existing role token's value in every theme, so replacing it changes no pixel. It still needs the person's approval, because an equal value can mean a different role.

**UI paint**
A colour the page draws: text, a fill, a line or a shadow. A mask, a canvas or WebGL colour, a browser colour in a meta or link tag, and a value code only compares are not UI paint. The colour plan keeps them and suggests no role token.
_Avoid_: real colour, used colour

**Fallback colour**
The colour in `var(--x, colour)`, used only when `--x` is not set. Its role token is `--x` itself.

**Reply**
The agent's last message to the person in a turn.
_Avoid_: final message, output

**Report**
The files a run writes for the person: the report page, the task list and the facts.
_Avoid_: output, deliverables

**Requested sections**
The headings the person's request names for the reply. The reply uses them, in that order.
_Avoid_: deliverables (in plugin docs)

**Opt-in ask**
The one question about trust and the opt-in measures (unused code, design lint) before the run. The agent asks it only when the request is unclear about what to do.
_Avoid_: setup questions, preflight

**Visual states**
The hover, focus and disabled styles of an interactive element, read from code and never rendered.
_Avoid_: interaction states (in plugin docs), a11y check

**Baseline**
The committed counts in `.design-audit-baseline.json` that the count guard compares with. A fix pull request lowers them with `--baseline tighten`.
