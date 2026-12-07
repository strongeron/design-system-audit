# Where the README numbers come from

Below you'll find each number from the README's introduction and "From release testing" list, with the version and the date it was measured. The runs used
open-source apps at fixed commits. As they hold copies of other people's code, the full run folders will stay with us. "Pre-release N" names a test build made before 0.1.0.

| README claim | Measured on | Date | What was run |
|---|---|---|---|
| 29 open-source apps: 28 with raw or palette colours (median 105 places), 28 with raw sizes (median 247) | pre-release 23 | 2026-12-06 | The same 31-app run, without our demo app and one private app. 28 apps have a Role tokens task and 28 a Sizes task; open places per app: raw or palette colours 3 to 2452 (median 104.5), raw sizes 28 to 4703 (median 247) |
| 21 of 29 apps have buttons or inputs with no hover, focus or disabled style | pre-release 23 | 2026-12-06 | The same run: a states finding on 21 of 29 apps; 18 of 29 also have dead components |
| Of the 11 apps with agent rule files, 6 name tokens or files that no longer exist | pre-release 23 | 2026-12-06 | The same run: the agent-setup check found rule lines in 11 apps (AGENTS.md, CLAUDE.md, Cursor or Copilot rules); 6 of them have stale lines (1 to 90 per app) |
| `check` passed on 31 React, Astro, Svelte and Vue apps (29 open source) | pre-release 23 | 2026-12-06 | One full run per app, 3 at once; `check` PASS on 31 of 31 |
| On twenty, `check` recomputed 95 counts, with 0 unchecked | the build that became pre-release 24 | 2026-12-06 | One full run on twenty; `check` reports "95 counts recomputed, 0 unchecked" |
| twenty took 29 min with every stage complete | the build that became pre-release 24 | 2026-12-06 | The same run: 1765 s, 6 of 6 stages |
| appsmith 12 min, sentry 11 min, every stage complete | pre-release 24 | 2026-12-06 | One full run each: appsmith 726 s, sentry 679 s; `check` PASS |
| The lint rules: ESLint 9.39, stylelint 17.16, @shadcn/lint 0.2.5, eslint-plugin-better-tailwindcss 4.11, eslint-plugin-tailwindcss 4.4, Biome 2.5.15, oxlint 1.93.0 | pre-release 26 | 2026-12-06 | Each rule as the task names or writes it, in a real install: clean code 0 errors; each drift line (a hex colour, a palette class, an arbitrary spacing, type, radius, size or offset value, an unknown class) 1 error |
| The eval table | see [EVALS.md](../EVALS.md) | | |

## Check the count guard yourself

`test/release-fixes.test.mjs` in this package tests the fall and tighten path: a lower count fails until
`--baseline tighten`, and then passes. To see a rise fail, in a copy of any app:

```bash
ds-audit guard . --baseline write
```

Add one hard-coded colour, such as `style={{ color: "#e11d48" }}`, then:

```bash
ds-audit guard .
```

The output ends `guard: colours rose from 0 to 1` and `guard: FAIL`, and the exit code is 1.
