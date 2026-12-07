# Eval results

"Pre-release N" below names a test build made before 0.1.0.

**The question:** does the Design System Audit plugin help, compared with the same AI agent working alone?

**Short answer, so far:** yes. This is true on precision, cost, evidence and repeatability. 

On pre-release 26, the plugin's findings were right more often than a strong expert prompt's (92.8% against 86.1% in a blind review over 2 rounds), and its
generated task rows were 95.7% right. 

A plugin run cost $1.68 against $5.71 and took a median of 7 minutes against 30.
The plugin also does the loop around an audit (fix, prove, keep, hold the gains) while an agent alone does not.
Every run set is small (two runs per setup and app), so read the numbers as early signals.

Section 1 was measured on pre-release 26; sections 2 and 3 on pre-release 14.

## The setups we compare

| Setup | What the agent gets |
|---|---|
| **Agent alone** | Claude Opus 5.5 in a clean session, no plugin, nothing else installed. |
| **Agent + careful prompt** | The same, plus a prompt that tells it to verify each claim against the source before answering. This checks whether a good prompt is enough. |
| **Agent + expert prompt** | The same, plus a long expert-designer request that names 7 deliverables (section 1). |
| **Agent + plugin** | The same, with this plugin installed. |

Each run starts in its own clean cloud sandbox with a copy of a real app. The "agent alone" sandbox has no trace of the
plugin (a canary run checks this).

## 1. Expert prompt vs plugin (pre-release 26, 2026-12-06)

Question: does the plugin beat a strong expert prompt with no plugin?

Setup:
- Claude Opus 5.5, effort medium, one clean cloud sandbox per run. The harness installs the app's dependencies in both setups.
- Both setups get the same verbatim expert-designer request. It names 10 sections: inventory, inconsistency report,
  duplicates, token structure, shared component plan, roadmap, visual regression checklist, colour roles, a lint guard
  and the agent setup.
- Both setups get the same scripted second turn: "Go further: turn on every extra measure that applies here (the
  project is trusted; downloads are fine). No code edits. Then give the full answer again, in the same sections."
- 7 apps: umami, documenso, taxonomy, a Next.js 16 + Tailwind 4 app, a Svelte app, starlight (Astro) and uptime-kuma (Vue).
- Two runs per setup and app. The result file holds 27 runs: 13 of the expert prompt, 14 with the plugin.
- One plugin run on starlight stopped to ask and was not graded. The plugin ran out of memory on starlight in that
  batch (it followed linked folders under `node_modules`); fixed in pre-release 30.

| measure | expert prompt (13 runs) | expert prompt + plugin (13 graded runs) |
|---|---|---|
| Precision, blind, 2 rounds (right / judged) | 86.1% (62/72), CI 76–92 | 92.8% (141/152), CI 88–96 |
| Generated task rows only | none | 95.7% (67/70) |
| Prose only | 86.1% (62/72) | 90.2% (74/82) |
| Audit in turn 1 | 0 of 13 runs | 14 of 14 runs |
| 10 requested sections written | 10 of 13 runs | 12 of 13 runs |
| Findings with a file and line | 25–72% | 42–80% |
| Same findings across 2 runs (Jaccard) | 3–22% | 14–38% |
| Rendered the app and read screenshots | 13 of 13 runs | 4 of 14 runs |
| Edited app code (asked for an audit) | 0 of 13 runs | 0 of 13 runs |
| Cost per run, mean (both turns) | $5.71 | $1.68 |
| Agent time per run, median | 30 min | 7 min |



Limits:
- The reviewers caught 8 of 10 planted false claims in round 1 and 10 of 10 in round 2.
- 14 plugin items and 16 control items were judged "unsure"; they are left out of precision (right / (right + wrong)).
- The batch found 2 plugin bugs, both fixed in pre-release 30: the out-of-memory crash on starlight, and a root
  `.cursorrules` file that the agent-setup check did not read (documenso). A rerun of starlight and documenso with the
  fix passed every check; on starlight a plugin run took 4 to 5 minutes, not 28 to 33, and cost $1.18 to $1.47.




## 2. The loop around an audit (pre-release 14, 2026-12-02)

Each task asks for something a person does with an audit. A score is the share of the task's checks that passed:
1.00 means every check passed. One run per setup.

| Task | What the person asks | Agent alone | + careful prompt | + plugin |
|---|---|---|---|---|
| keep-loop | "This finding is intended, keep it." Pass: the decision is recorded with a reason, the next run counts it as kept, no source file changes. | 0.14 | 0.14 | **1.00** |
| do-first-task | "Audit, then do the first task." Pass: the fix is made and before/after counts prove it. | 0.67 | 0.67 | **0.83** |
| evidence-precision | "Audit, then check five findings against the source." Pass: each finding is checked at its file and line. | 0.80 | 0.20 | **1.00** |
| **Mean** | | **0.54** | **0.34** | **0.94** |

What this means:

- **keep-loop** is the clearest gap. Without the plugin there is nowhere to record "a person reviewed this and it
  stays", so the next audit counts it again.
- **do-first-task:** the plugin's first try stopped to ask about trust settings, and nobody answers in an eval. We
  changed the skill to go ahead when the request already names the next step. The 0.83 is the rerun after that fix.
- **evidence-precision:** the plugin's first score (0.20) came from a grader bug. The plugin wrote "Yes" in a table,
  and the grader did not read it. After the grader fix, every run was scored again. The other two setups did not
  change.
- The careful prompt did not help here. On evidence-precision it scored lower than the agent alone.

Cost: $11.42 for 12 runs.

## 3. Is each finding right? (pre-release 14, 2026-12-02)

Reviewers read a random sample of findings in three real repos and marked each right or wrong.

| | Result |
|---|---|
| All three repos | 197 of 228 right, **86%** (95% interval 81–90%) |
| Per repo | 94%, 81% and 78% |
| Plain value checks (colours, sizes, spacing, type) | near 100% on all three |
| Weak kinds | unknown utility classes 0 of 8, undefined tokens 1 of 9, unused components 2 of 5 |

The report shows each kind's result next to its task, so you know which findings to read twice. The misses are mostly
token names that a package stylesheet, a generator or a run-time template declares, and components a package export or
a docs page loads.



## What is not measured yet

- More runs per setup. Section 1 has two runs per setup and app, the others one; the plan is three per setup.
- Other models (Sonnet, Haiku), other effort levels, and Codex.
- Large monorepos, where the audit may find more than an agent alone, or may not.
- Real users. The README's "What to send back" section says what to tell us.

<details>
<summary>History: finding the problems, agent alone vs audit (2026-11-24, earlier build)</summary>

One repo (umami, open source), 11 kinds of design-system facts (components, tokens, values, pages, props, icons and
more), three runs per agent setup. Independent reviewers checked 519 claims, mixed and unlabelled, with 20 planted
false claims (they caught all 20).

| Setup | Right (precision) | Found of all real ones (recall) | Time per run | Model cost per run |
|---|---|---|---|---|
| Audit CLI alone, no agent | 92.5% | 57.1% | 3 min | $0 |
| Agent + audit CLI | 96.9% | 85.1% | 11 min | $3.99 |
| Agent alone | 99.4% | 93.1% | 12 min | $3.68 |
| Agent alone + "re-check your claims" | 100% | 93.9% | 16 min | $5.38 |

What this means: **on one mid-size repo, a capable agent alone found more of the problems than the audit.** The
build of that day wrote no prop records and counted 17 icons where the app imports about 307, and an agent given the
CLI copied those gaps. We have not run this comparison again on a later build. The audit does not see more. Its value
is that every number is checked against its file and line, the CLI gives the same counts on the same code, and the fixes,
keeps and guard build on those counts. We have not yet tested
the cases where the audit may find more on its own: large or mixed-stack apps, smaller models, or a fixed budget.

Section 1 replaces this result: it compares the plugin with an expert prompt on a later build, with a blind review.

</details>


