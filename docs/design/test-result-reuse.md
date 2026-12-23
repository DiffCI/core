# Design: reusing test results across trees

Status: stopped (2026-11-27). The offline replay below found no saving on real runs. Nothing is implemented.
Parallel worktrees were replayed on 2026-12-23 with the same outcome (below).

## Replay result (2026-11-27)

DiffCI.com's local outcome log, 29 runs since 2026-11-18 that executed tests (1,647s of test wall time),
replayed with the CLI 0.3.65 planner: for each run, the change since the newest passing run within 24 hours
on the same Node version, planned at the later tree.

| Outcome | Runs |
|---|---|
| No passing run in the previous 24 hours (first run of the day, or a full run after a failure) | 10 |
| The change between the two runs falls back to the full suite | 13 |
| Replayed | 6 |
| Tests reusable in the replayed runs | 0 of 92 test files |

Saving: **0%** of test time, against the 29% ceiling.

- **Fallbacks.** 11 of the 13 are `Unknown changed file: package.json`. Between the two runs the agent
  pulled `main`, whose `package.json` had changed (CLI pin bumps), so the change between runs is larger
  than either run's own change.
- **Replayed runs.** Every test that passed in the earlier run was affected again by the edit between
  the runs: an agent's next edit is in the same area as its last one. In the 2026-11-24 05:00 run, 18 of
  its 28 test files had passed at 04:17, and all 18 were affected by the 5 files changed in between.
- Core's log has only three runs since 2026-11-18, too few to replay.

Per the bar below (under about 10%), the feature is not built. Same-tree reuse (`reusablePass`) stays as
it is. Reconsider only if the logs show agents verifying unrelated areas back to back.

The replay also showed passing runs whose `test_results` hold a `failed` entry for
`node_modules/@diffci.com/diffci/dist-client/src/client/cli.js`, which is not a test file.

## Parallel worktrees (2026-12-23, #356)

The first replay covered one agent's back-to-back runs. This one covers several agents verifying one
repository from separate worktrees: Core's own log for 2026-12-23, 16 passing pre-push runs (5,594s of test
wall time, 03:34 to 07:01 UTC), five of which queued behind another worktree's run. For each run, every
earlier pass that had finished before it started was planned as S1 → S2 with the CLI 0.3.104 those runs used
(117 pairs). No tests were run.

| Window 1 hour, source run from another task | Runs |
|---|---|
| No such earlier pass | 4 |
| The change from the newest one falls back to the full suite | 8 |
| Replayed | 4 |
| Test files reusable in the replayed runs | 0 |

Saving: **0%** of test time. A 24-hour window gives the same 0%. Taking the best of all earlier passes
instead of the newest, and counting reruns of the same task after a rebase, gives **0.4%**. The bar is about
10%, so this is not built.

- **Why parallel agents do not help.** S1 → S2 undoes agent A's change and applies agent B's, so it normally
  contains every file B changed. A test B's own change selects is then selected again for S1 → S2, and a test
  B's change cannot reach was never in B's run. Reuse needs A's tree to contain part of B's change already.
- **Fallbacks.** A change that forces B's full run (here `diffci.json`, a package manifest or `ci.yml`) is in
  S1 → S2 too, so full runs gain nothing either.
- **Limits.** One repository, one day. The log does not record the worktree, so runs were grouped into tasks
  by commit subject. In five of the eight selective runs the replayed base plan also selected
  `cli-help.test.ts` and `mcp.test.ts`, which the logged run did not; neither changes the result.

## Why

Local `verify` runs on DiffCI.com since 2026-11-18 (33 runs in `.git/diffci/outcomes.jsonl`): tests are 79%
of verify time and DiffCI's analysis 21% (median 11s). On Core, tests are 99%. Of the test-file time in runs
that followed a passing run, 29% went to test files that had passed in that previous run. That is the ceiling
for this feature; the real saving is lower, because some of those files depended on code that changed.

Today `verify` reuses a pass only when the tree is byte-identical (`reusablePass` in
`packages/diffci-cli/src/client/outcome-log.ts`, 2026-11-06). An agent that edits one file at 10pm, passes,
edits another at 11pm and verifies again re-runs every selected test, including ones the 11pm edit cannot reach.

## The rule

A test T selected at tree **S2** may be skipped when an earlier run at tree **S1** passed with T in it, and
**DiffCI's own selection for the change S1 → S2 does not select T**.

That reuses the model `verify` already trusts. Selecting T for base..S2 says "the change since base can
affect T". Not selecting T for S1..S2 says "nothing changed since T last passed can affect T". If the second
claim were wrong, the same miss would already occur in an ordinary selective run of S1..S2, so reuse adds no
new kind of miss, only more chances for an existing one.

Concretely, for the run at S2:

1. Find the source: the newest run in the outcome log with `verification: "passed"` that actually executed
   tests (not itself a reused run), with the same Node version, DiffCI version and test command for T.
2. Compute the delta S1 → S2 with `git diff --name-status <S1 tree> <S2 tree>`. Tree objects written by
   `git write-tree` can be pruned by `git gc`; a missing tree means no reuse.
3. Run the selection for that delta on the S2 graph (already built for this run, so it costs an impact pass,
   not a graph build), plus coverage-map additions for the same delta.
4. Reusable = tests selected for base..S2 ∩ tests that ran and passed at S1 − tests selected for S1..S2.
5. Run the rest. If everything is reusable, nothing runs, as with today's same-tree reuse.

No reuse at all when any of these hold:

- the S1..S2 selection falls back to the full suite (lockfile, config, unknown file, unmodelled language);
- the run is under `--policy enforce` or in CI (the receipt must show what ran);
- `--no-reuse` or `DIFFCI_REUSE=0`.

A single test is never reused when:

- its selection reason is `ALWAYS_RUN_POLICY`;
- it failed in any logged run after S1 (the newest result for that test wins, not the newest pass);
- the source pass is older than a cap (proposal: 24 hours), to bound drift in what the log cannot see.

## What the log cannot see

Same limits as same-tree reuse, now spread over more runs:

- `node_modules` changed without a lockfile change;
- environment variables, network services, the clock, and other runtime inputs the graph does not model;
- flaky tests: a pass at S1 is one sample, and reuse stops re-sampling it.

The age cap and the "newest result wins" rule limit the last two. A full run with `--no-reuse` clears all of
them.

## Receipt and log

- The report gets `reused_tests: [{ test, from_tree, from_produced_at }]` next to `selected_tests`, and the
  reason line says how many tests ran and how many were reused.
- The outcome log records only tests that ran as sources. A reused test keeps pointing at the tree where it
  last ran, so reuse never chains through a run that did not execute it.
- Usage counting adds one number: tests reused.

## Pre-push hook

The hook already accepts a same-tree pass. Whether it should accept a partly reused pass is open (see
Decisions). If not, the hook runs with reuse off and only the agent loop (`verify --changed`, `watch`,
`agent-stop`) benefits.

## Measure before building

Replay the existing outcome logs offline before writing the feature:

- for each run that followed a pass on the same repository, rebuild the selection for S1 → S2 at S2 (trees
  are still in the object store for recent runs) and count the time of tests that would have been reused;
- report the real saving next to the 29% ceiling, per repository.

This replay runs locally against `.git/diffci/outcomes.jsonl`. It runs no tests and no CI replay containers.
If the real saving is under about 10% of local test time, stop here.

## Decisions

1. Does the pre-push hook accept a partly reused pass, or always run with reuse off?
2. Age cap for a source pass: 24 hours, or tied to the base (`merge-base` unchanged)?
3. Default on or opt-in (`--reuse-across-trees`) for the first release?

## First slice

1. The offline replay above, as a script under `scripts/`, with its result in this document.
2. If it clears the bar: the rule behind a flag, local `verify` only, with the receipt fields.
3. Default on after one release with no possible misses in `diffci outcomes`.
