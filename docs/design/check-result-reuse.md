# Design: reusing bounded gate-check results across trees

Status: stopped (2026-12-02). The first offline replay is far below the bar for a
production cache. The input model and replay tool remain so a later dataset can be measured
without running repository checks or tests.

## Question

Today `verify` can reuse a whole passing verification only when the snapshot tree is
byte-identical (`reusablePass` in `packages/diffci-cli/src/client/outcome-log.ts`).
Issue #354 proposed a narrower cache for an individual gate check when its inputs have not
changed across trees. The prospective key is the check id, command, Node version, DiffCI
version and an input digest.

Whole-program checks must not enter this experiment. In particular, typecheck and full or
type-aware lint still run on every applicable change. The replay only considers a static
repository script whose imported code and filesystem reads can be bounded, or a concrete
NARROWED ESLint/Prettier command.

## Read-only replay (2026-12-02)

Run:

```sh
node --import tsx scripts/replay-check-reuse.ts \
  --repo /path/to/DiffCI-core \
  --repo /path/to/DiffCI.com \
  --repo /path/to/DentalPresence.in
```

The tool reads only `<git common dir>/diffci/outcomes.jsonl` and Git objects named by each
row's `tree_sha`. It never checks out a historical tree, writes an index, runs a repository
command, runs tests, or contacts the network.

For each terminal check result it reconstructs the gate at that exact tree, accepts only a
bounded input model, and hashes a canonical sorted manifest of input paths, modes and blob
IDs. Package metadata, lockfiles and applicable tool configs are included. A source must be an
actual check pass in an overall passing verification with the same id, command, Node and DiffCI
versions. A newer matching failure, timeout, or untrusted result prevents reuse of an older
pass; reused results never become sources.

All retained snapshot trees resolved during this replay:

| Repository | Resolved trees | Passed-check wall time | Bounded models | Reusable wall time | Saving |
| --- | ---: | ---: | ---: | ---: | ---: |
| Core | 58 / 58 | 224,899 ms | 0 | 0 ms | 0% |
| DiffCI.com | 109 / 109 | 693,006 ms | 0 | 0 ms | 0% |
| DentalPresence | 260 / 260 | 33,689,736 ms | 528 | 22,365 ms | 0.07% |
| **Total** | **427 / 427** | **34,607,641 ms** | **528** | **22,365 ms** | **0.065%** |

DentalPresence accounts for every nonzero candidate. Its largest reasons for not reusing a
passing check were unbounded inputs (32,346,200 ms), no earlier matching pass (825,855 ms), a
historical check no longer discoverable at that tree (234,156 ms), and a same-tree result that
the existing whole-tree mechanism already covers (221,911 ms). The 19 cross-tree candidates
were `check:d1-sql` (13,679 ms), `validate:cloudflare[3]` (7,755 ms), and
`validate:release[2]` (931 ms).

## Decision

Issue #354 did not name a numeric bar. This replay used the approximately 10% local-time bar
from [the earlier test-result-reuse study](test-result-reuse.md) as a deliberately conservative
comparison point, not as a retroactive issue requirement. At 0.065%, check-result reuse misses
that bar by more than two orders of magnitude.

Do **not** build the production check cache, add `status: "reused"` to verification receipts,
or change `--no-reuse` behavior on this evidence. Same-tree `reusablePass` remains unchanged.
Reconsider only after outcome logs contain a materially different pattern of bounded checks
repeated across unrelated edits; rerun the command above first.

## Input-model limits

`src/planner/check-inputs.ts` is intentionally fail-closed. It produces no model for
whole-program checks, unknown commands, hooks, shell constructs, path aliases, computed
imports, root walks, environment access, ambiguous basename reads, symlinks/gitlinks, or tool
configs that load local repository code. Those checks remain ordinary runs in any future cache.
The model's purpose here is measurement, not to broaden the planner's existing skip behavior.
