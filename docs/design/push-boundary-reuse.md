# Design: reusing a local pass at the push boundary

Status: measured (2026-12-18). Core clears the issue's bar of about 10% of CI test time, and
DiffCI.com does not. Build #471 to #473 behind a flag that is off by default. Core is the first
user. Nothing is implemented yet.

## Question

The pre-push hook and `verify` already run the affected tests on the tree that gets pushed, but CI
runs them again because receipts are not signed and not bound to a tree (#470). Two earlier
studies, [test-result-reuse](test-result-reuse.md) and [check-result-reuse](check-result-reuse.md),
looked at reuse between *different* local trees and found about 0%. This study looks at the push
itself. The question is how much CI test time was spent on a tree that a passing local verify had
already tested.

## Read-only replay

```sh
node --import tsx scripts/replay-push-reuse.ts --repo /path/to/DiffCI-core --github DiffCI/core \
  --window-since 2026-11-28T16:00:00Z --max-job-calls 50 --cache /tmp/push-reuse
node --import tsx scripts/replay-push-reuse.ts --repo /path/to/DiffCI.com --github DiffCI/DiffCI.com \
  --max-job-calls 125 --cache /tmp/push-reuse
```

The tool reads `<git common dir>/diffci/outcomes.jsonl` and Git objects. It also makes paced,
read-only GitHub API calls for the `ci.yml` push runs on `main` since 2026-11-05 and their job step
timings. It runs no tests and no containers, and it writes nothing under `--repo`.

How the replay counts:

- **Push.** Each CI run counts as one push. Its range runs from the previous run's head to this
  run's head.
- **Covered push.** A push is covered when an outcome with `verification: "passed"` and the
  pushed commit's `tree_sha` was produced before the run started.
- **CI test time.** The total of the steps that run tests:
  - Core: `Test the affected files` in the four `check` matrix legs (Ubuntu and Windows, Node 22
    and 24), plus `Run npm test` in the two `CLI package` jobs.
  - DiffCI.com: `Test` (the full suite) or `Test (DiffCI enforce, selected tests)`.
- **Timing sample.** Every covered push was timed. In Core, every push since the hook was in
  steady use (2026-11-28 16:00 UTC) was also timed. For the remaining pushes, an evenly spaced
  sample was timed, and that sample's mean stands in for the untimed runs. This took 293 job calls
  for Core and 125 for DiffCI.com.

How much CI time a local pass covers depends on what CI runs itself. Core's CI and DiffCI.com's
enforce step already select tests, so a selective local pass covers more of CI's work than its
share of the whole suite. The replay reports three estimates:

| Estimate | Root-suite step | CLI package job |
| --- | --- | --- |
| **Lower** (the issue's approximation) | `tests_selected / tests_available` of the step; all of it for a full run | `outside_suite_tests / CLI test files` |
| **Likely** | All of it, unless the local selection was `none`. CI plans the same pushed range with the same planner. | Same share as Lower. That job always runs the whole CLI suite. |
| **Upper** | All of it | All of it |

## Result

| | Core, whole period | Core since the hook (from 11-28) | DiffCI.com |
| --- | ---: | ---: | ---: |
| Pushes (CI runs) / commits on main | 575 / 755 | 243 / 314 | 562 / 626 |
| Pushes with a passing local verify of the exact tree | 198 (34%) | 191 (79%) | 74 (13%) |
| Of those, local DiffCI version = the CLI CI runs | 168 | 162 | 11 |
| Commits (not only push heads) with such a pass | 227 / 755 (30%) | n/a | 75 / 626 (12%) |
| CI test time (estimated) | 156.1 h | 72.6 h | 10.2 h |
| **Covered, lower estimate** | **14.1%** | **29.2%** | **4.7%** |
| Covered, likely | 23.1% | 48.2% | 6.8% |
| Covered, upper | 37.2% | 78.5% | 6.8% |
| Lower, only CI legs with the local Node major (24) | 7.3% | 15.7% | 4.7% |
| Lower, Node 24 and Windows legs only (the dev machine's OS) | 5.5% | 11.7% | 0% |
| Lower, without full-suite fallbacks | 7.6% | 16.3% | 0.1% |
| Lower, without lockfile changes | 9.8% | 20.4% | 4.2% |
| Lower, same DiffCI version only | 9.8% | 20.2% | 0.9% |
| Strict: same Node and version, no lockfile change (lower also drops fallbacks / likely) | 4.3% / 9.5% | 9.2% / 20.3% | 0% / 0.5% |

Across both repositories over the whole period, the lower estimate is 13.5% (81.1 of 598.9
million ms).

The pre-push hook is what makes a difference. Core's hook has written a `commit-range` outcome on
almost every push since 2026-11-28. Before that, only 7 of 332 pushes were covered. DiffCI.com has
no managed pre-push hook, so its outcomes come from `working-tree`, `paths` and `staged` verifies,
and only 13% of its pushes match a verified tree exactly.

DiffCI.com would gain little even with full coverage. Its covered pushes averaged 34 s of CI test
time, against 70 s for the rest.

DentalPresence is not checked out on this machine and was not measured.

## Where reuse would not apply

These are pushes without a passing verify of the exact tree:

| Reason | Core, all | Core since the hook | DiffCI.com |
| --- | ---: | ---: | ---: |
| Merged on GitHub: pull request merge, squash or rebase, committed by GitHub | 133 | 27 | 0 |
| No verify in the 24 h before the push (no hook run) | 180 | 1 | 63 |
| Edited after the last passing verify (amend, `--no-verify`, or another clone) | 56 | 18 | 417 |
| Same tree verified, but only failed or blocked | 6 | 5 | 0 |
| Rebased after verify: same patch, but `main` moved | 2 | 1 | 8 |

These are covered pushes that a strict receipt policy might still refuse:

- **Full-suite fallback.** 46 of the 198 Core pushes, and 15 of the 74 DiffCI.com pushes. A
  fallback is the strongest receipt, because it ran everything. It is also where most of the
  covered time is, so excluding it halves Core's figure. The usual reasons are "Unknown changed
  file", a changed workspace manifest, and changed CI workflows.
- **Lockfile change.** 27 Core pushes and 1 DiffCI.com push. CI installs from the new lockfile,
  so the dependencies may differ from the verified ones.
- **Different DiffCI version.** 30 Core pushes. Core verifies with its own development build, one
  patch version ahead of the published CLI that CI plans with. On DiffCI.com, 63 of the 74 were
  verified with a different CLI than the pinned one, mostly an older global 0.3.81.
- **`--policy enforce`.** The outcome log does not record the policy, and the local hooks do not
  pass it. On DiffCI.com, enforce applies to CI's own test step, which is the step a receipt would
  replace.
- **Different Node or OS.** Every local pass ran Windows with Node 24. Core's matrix also runs
  Node 22 and Ubuntu. A receipt that covers only matching legs removes about half of the saving.

## Decision

The bar in #470 is about 10% of CI test time.

- **Core passes the bar.** Since the hook was in steady use, the lower estimate is 29% and the
  likely estimate is 48%. Over the whole period, the lower estimate is 14%.
- **The margin shrinks with a stricter policy.** If only legs with the local Node major can reuse
  a receipt, Core is at 16% (lower) and 25% (likely). With same Node, same version and no
  lockfile change, Core is at 20% (likely). With full-suite fallbacks also dropped, it is at 9.2%
  (lower), right on the bar.
- **DiffCI.com is below the bar** at 4.7%. It lacks the hook, and its CI test step is already
  short.

Build #471 (SSH-signed receipts), #472 (signers and policy from the base commit) and #473 (the
Action skips receipted tests, fails open, and reports skip reasons) behind an opt-in flag. Enable
it on Core first, with these defaults:

1. Bind the receipt to the tree, the DiffCI version and the Node major. Reuse a receipt only on CI
   legs that match. OS is a policy option, off by default.
2. Accept full-suite fallback passes. Refuse a receipt when the pushed range changes a lockfile.
3. Fail open. Anything CI cannot verify runs as it does today.

#474 (keyless signing) stays deferred.

Before turning this on for DiffCI.com, install the managed pre-push hook there and rerun this
replay. If DiffCI.com still covers well under 10% of its CI test time, leave the flag off for it.
Rerun the replay on Core after a month with the flag on to compare the realised saving with this
estimate.

## Trial on Core (wired 2026-12-23)

One Core CI entry, `check (windows-latest, 26)`, skips the tests a trusted receipt covers. It was the Node 24
entry; it moved to Node 26 because the maintainer's machine runs 26 and a receipt matches only its own Node
major. The policy and one signer were added to `diffci.json` on 2026-12-24, so receipts count from the next push.

- **Safety net.** The Linux entries run every test on every push, so a test skipped wrongly fails the same push.
  The Windows Node 22 entry runs the affected tests as before.
- **Kept in step by hand.** CI plans with the latest published CLI. The pre-push hook pins a version, so it must
  be reinstalled after each release, or receipts are refused for a different DiffCI version.
- **Readout: about 2027-01-23.** Per push to `main`: whether the receipt was used, why not when it was not, the
  tests skipped, and the test-step time of the Node 26 entry against the Node 22 entry. Count skipped tests that
  failed on Linux. #474 stays deferred until this is read.

## Limits

- The CI test time of untimed uncovered pushes is estimated from a sample: 52 of 52 in Core's
  hook period, 43 of the 332 earlier Core pushes, and 51 of 488 for DiffCI.com.
- Pushes made from other clones, such as agents working outside this checkout, look like "no hook
  run" because their outcome logs are elsewhere.
- Step time includes test-runner start-up, which a skipped step might still spend in part.
