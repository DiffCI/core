# The verification receipt (`diffci.verification.v1`)

A verification receipt is DiffCI's record of what ran for one change, and whether it is safe to continue. It sits
next to the [change plan](change-plan.md): the plan is the decision made before anything runs, the receipt is what
happened. It is open, so other tools can read it, show it, or require it.

- Written by `diffci verify`, and by the commands that call it: `diffci agent-stop`, the pre-push hook and the
  MCP `diffci_verify` tool
- Uploaded by the [GitHub Action](github-action-observer.md) with the observation report when `verify` is on
- Read by the Action's merge gate check run, by receipt reuse and by the agent stop hook

The `diffci.observation.v1` report (the analysis before anything ran) and `diffci.gate.v1` are separate documents
and are not specified here yet.

## An example

A real receipt from the Action's fast check on a pull request in a small test repository (DiffCI 0.3.100: three
modules, three test files, one changed file). Trimmed: the test output tails, two of the three lint checks and the
`cost` block are removed.

```json
{
  "schema": "diffci.verification.v1",
  "schema_version": "1",
  "produced_at": "2026-12-16T10:43:22.826Z",
  "diffci_version": "0.3.100",
  "scope": "commit-range",
  "commit_range": {
    "base_sha": "2b564bd3cda5d5946b6f2a724dbcc5124584a9ab",
    "head_sha": "9487b3056cc80fa92f53c63accd1be69fdf94a65",
    "source": "explicit-flags"
  },
  "snapshot": {
    "base_sha": "9487b3056cc80fa92f53c63accd1be69fdf94a65",
    "before_tree_sha": "0b032408336285a7524a968be80cba74892ac37d",
    "unchanged": true,
    "after_base_sha": "9487b3056cc80fa92f53c63accd1be69fdf94a65",
    "after_tree_sha": "0b032408336285a7524a968be80cba74892ac37d"
  },
  "verification": "passed",
  "safe_to_continue": true,
  "reason": "dependency impact; ran 3 gate check(s) first",
  "changed_files": 1,
  "tests_available": 3,
  "tests_selected": 2,
  "selection": "selected",
  "selected_tests": ["src/a.test.js", "src/b.test.js"],
  "selection_reasons": {
    "src/a.test.js": { "reason": "DEPENDENCY", "changed_file": "src/a.js", "source": "static" },
    "src/b.test.js": { "reason": "DEPENDENCY", "changed_file": "src/a.js", "source": "static" }
  },
  "command": "node --test src/a.test.js src/b.test.js",
  "execution": {
    "exitCode": 0, "timedOut": false, "wallMs": 86, "runnerTestCount": 2,
    "testResults": [
      { "file": "src/a.test.js", "status": "passed", "ms": 18 },
      { "file": "src/b.test.js", "status": "passed", "ms": 16 }
    ]
  },
  "checks": [
    { "id": "lint[1]", "kind": "lint", "decision": "RUN", "command": "node --check src/a.js",
      "reason": "part of lint; always run (not yet narrowed)", "origin": "package-gate",
      "status": "passed", "exit_code": 0, "wall_ms": 27 }
  ],
  "analysis": {
    "status": "OBSERVED", "stage": "complete", "mode": "SELECTIVE", "fallback_reasons": [],
    "duration_ms": 531, "graph_confidence": "COMPLETE", "effective_graph_confidence": "COMPLETE"
  },
  "required_actions": []
}
```

## Fields consumers can rely on

| Field | Values | Meaning |
|---|---|---|
| `schema`, `schema_version` | `"diffci.verification.v1"`, `"1"` | Identity. Ignore the receipt if either differs |
| `produced_at` | ISO 8601 | When verification finished |
| `diffci_version` | semver, optional | Which release produced it |
| `scope` | `working-tree`, `commit-range`, `staged`, `paths` | What was verified. |
| `verification` | `passed`, `failed`, `blocked` | Outcome. `blocked` means DiffCI could not verify (timeout, refusal, a tree that changed during the run). It is neither a pass nor a failure |
| `safe_to_continue` | boolean | The one-bit verdict. `true` only after a pass |
| `reason` | string | One line on why, always present |
| `changed_files` | number | Files in the change |
| `tests_available`, `tests_selected` | numbers | The denominator and the count run |
| `selection` | `none`, `selected`, `full` | `selected`: only the listed tests ran. `full`: the full suite ran or was required. `none`: no tests were run, either because the change needed none or because verification was blocked first. Read `verification` and `reason` |
| `selected_tests` | string[] | Present when `selection` is `selected` |
| `selection_reasons` | map | Why each test was selected: the changed file and how DiffCI knows the link (`static` in the example) |
| `command`, `commands` | string, string[] | The command or commands run |
| `execution` | object | Exit code, timings, per-file results and the end of the output |
| `checks` | array | The repository's other gate checks (lint, typecheck, check scripts) and their results |
| `commit_range` | object | `base_sha`, `head_sha` and `source` |
| `snapshot` | object | The tree that was verified. `unchanged: false` means files changed during the run |
| `analysis` | object | `status`, `mode`, `fallback_reasons` (why a full run was needed), graph confidence |
| `required_actions` | string[] | What the user or agent should do next |

Optional fields, present only when relevant: `tests_outside_full_suite`, `timeout`, `failed_gate_check`,
`failure_baseline` (a failed run repeated at the base commit), `enforcement`, `reused_from` (nothing ran; an
earlier pass of this exact tree covers it), `tree_covered_by`, `shard`, `first_pass`, `coverage_added`,
`outside_suite_tests`, `cost`, `queue`, `scoped`, `companion_findings` (advisory), `covered_range`.

## Rules for consumers

A consumer that follows these rules never reads more safety into a receipt than it carries.

1. **Check the identity.** Use the receipt only if `schema` is `diffci.verification.v1`. Then check it describes
   the thing you are gating. On a pull request, the Action verifies GitHub's merge commit (with a default
   checkout), so `commit_range.head_sha` is the merge commit, not the pull request's head commit. Match on
   `snapshot.after_tree_sha` or on the merge commit the run reports. Do not compare it to the pull request's head
   SHA. Otherwise ignore the receipt.
2. **Only `passed` passes.** Treat the change as verified only when `verification` is `"passed"` and
   `safe_to_continue` is `true`. `blocked` means unknown, so run your normal gate.
3. **A changed tree voids the receipt.** If `snapshot.unchanged` is `false`, the receipt does not describe the
   tree that exists now.
4. **Read the denominator.** Show `tests_selected` with `tests_available`, never the first alone. `selection:
   "full"` means no narrowing, and `analysis.fallback_reasons` says why.
5. **Reused is not run.** With `reused_from` present, nothing ran: an earlier pass of the exact tree covers it.
   That is valid for a gate. Count it separately from runs when you report how often DiffCI ran tests.
6. **Advisory fields stay advisory.** `companion_findings` does not change `safe_to_continue`.
7. **Ignore what you don't understand.** Fields may be added within v1. Removing or renaming a field, or changing
   what a value means, requires a new schema name (`diffci.verification.v2`).

## Before you publish a receipt

A receipt carries more than a verdict. `execution` also holds the end of the test and check output
(`stdoutTail`, `stderrTail`), and the receipt lists file paths, test names and timings. On a public repository the
Action uploads it as a workflow artifact that anyone can download, and test output can contain secrets or personal
data that a repository's tests print. Before a surface republishes a receipt (a pull request comment, a badge, a
benchmark), drop the output tails and say that it did. `--redact-paths` replaces file paths with digests, but
check the output tails yourself before relying on it for anything else.

## What a receipt does and doesn't prove

A receipt says what DiffCI ran and saw, on the runner that produced it. It is not signed (except the experimental
signed receipt below). Anyone who can write the file can forge one, so a receipt is evidence for people with access to that run, not proof for a third party. The
Action's merge gate check run is stronger, because GitHub records who posted it.

Don't describe a receipt as proof that the code is correct. It shows which checks and tests ran, on which tree,
and what they returned.

## Showing a receipt on a pull request

Every surface should say the same thing in the same words: factual, short, always with the denominator, quiet when
there is nothing to say, and never a savings claim. The Action's pull request comment and merge gate check run
follow this today.

| Receipt state | What a surface says |
|---|---|
| `passed`, `selection: selected` | `passed`. `Ran {tests_selected} of {tests_available} test files` and the checks that ran |
| `passed`, `selection: full` | `passed`. `Ran the full suite` and the first `fallback_reasons` entry |
| `passed` with `reused_from` | `passed`. `An earlier pass of this exact tree covers it` |
| `failed` | `failed`. The failing check or test and `required_actions` |
| `blocked`, or a change DiffCI could not narrow | `could not verify`. `reason`, and that the repository's own gate decides (the check run is `neutral`) |

## Experimental: signed receipts and push-boundary reuse

> **Experimental.** Off by default and may change or be removed in any release. Nothing here runs unless you
> opt in. Design and measurement: [push-boundary reuse](design/push-boundary-reuse.md) (#470).

The pre-push hook already runs the affected tests on the exact tree that is pushed, and CI runs them again. A
signed receipt lets CI trust that pass.

### Signing (`verify --sign-key`)

`diffci verify --sign-key <ssh private key>` (or `DIFFCI_SIGN_KEY`) turns a passing receipt into a signed
statement, `diffci.signed-receipt.v1`. It binds:

- `tree_sha`, `base_sha` and `head_sha`;
- `tests_passed`, the test files that ran and passed (for a full run, the files the runner reported as passed);
- `command` (as run) and `full_command` (the repository's full test command, as DiffCI infers it);
- `node_version`, `node_major`, `platform` and `diffci_version`;
- `produced_at` and `expires_at` (`--receipt-ttl-hours`, default 24).

The statement is serialised canonically (keys sorted, no whitespace) and signed with
`ssh-keygen -Y sign -n diffci-receipt` (OpenSSH 8.1 or later). Changing any field breaks the signature.
Failing, blocked, sharded, `--redact-paths` runs and runs that ran no test are not signed. The signing outcome is
recorded on the receipt as `signed_receipt`. Without `--sign-key`, receipts are exactly as before.

**Transport.** The statement and its signature are stored as one Git ref per tree,
`refs/diffci/receipts/<tree sha>`. The ref names a commit whose tree holds `receipt.json` and `receipt.json.sig`.
`--push-receipt <remote>` pushes that ref with `git push --no-verify`. The managed pre-push hook exports its remote
as `DIFFCI_PUSH_REMOTE`, so a hook run with `DIFFCI_SIGN_KEY` set pushes the receipt just before the branch. A ref
per tree never conflicts with another push and changes no branch. CI fetches only the ref for the tree it checked
out.

To check a receipt by hand:

```sh
git fetch origin refs/diffci/receipts/<tree>:refs/diffci/receipts/<tree>
git show refs/diffci/receipts/<tree>:receipt.json > receipt.json
git show refs/diffci/receipts/<tree>:receipt.json.sig > receipt.json.sig
ssh-keygen -Y verify -f allowed_signers -I <principal> -n diffci-receipt -s receipt.json.sig < receipt.json
```

### Trust: signers and policy from the base commit

CI trusts a signed receipt only under the `receipts` policy in `diffci.json`, and it reads that file only from the
**base commit** (`git show <base>:diffci.json`): the pull request's base, or the commit the branch pointed at
before a push. It never reads the working tree or the pull request's head, so a pull request that adds its own
key, widens `skippable` or raises `maxAgeHours` gains nothing from it until the change has merged.

```json
{
  "receipts": {
    "signers": [{ "principal": "maintainer@example.com", "key": "ssh-ed25519 AAAA..." }],
    "maxAgeHours": 24,
    "skippable": ["tests/**/*.test.ts"],
    "sameOs": false
  }
}
```

- `signers`: the accepted SSH public keys. The signer's name comes from this list, never from the receipt.
- `maxAgeHours`: the oldest `produced_at` CI accepts (default 24, at most 720), on top of the receipt's own expiry.
- `skippable`: globs of the tests a receipt may cover. Required; with none, nothing is skipped.
- `sameOs`: also require the receipt's platform to match the CI leg's (default false).

A missing or unreadable `diffci.json` on the base, a missing `receipts` key or any invalid value means nothing is
trusted. Every refusal states its reason: unknown signer, expired, too old, policy not found on the base, and so
on.

### Skipping receipted tests in CI (`receipt-skip`)

Behind a flag that is off by default: `diffci receipt-skip --experimental-receipt-skip` (or
`DIFFCI_RECEIPT_SKIP=1`), or the Action input `experimental-receipt-skip: "true"`. It takes the tests CI is about
to run (`--tests '<JSON array>'`, or `--report` with the observation report), fetches
`refs/diffci/receipts/<tree>` for the tree CI checked out, and recomputes the tree, its own DiffCI version, the
leg's Node major and the repository's full test command. It skips only the tests the receipt shows passed on that
identical tree, and writes `tests-to-run` (and `skipped-count`, `receipt-status`) to `GITHUB_OUTPUT`. With the
Action, run its `tests-to-run` output instead of `affected-tests`, and set `node-version` to the Node your tests
run on.

It **fails open**. All the tests run when:

- the flag is off, or `--policy enforce` is set;
- the checkout has uncommitted changes, or there is no base commit;
- the range changes a lockfile (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, ...);
- there is no receipt, or it is unreadable, unsigned, tampered with or signed by a key the base does not trust;
- the base has no usable `receipts` policy;
- the receipt has expired or is older than `maxAgeHours`;
- the tree, the DiffCI version, the Node major, the full test command or (with `sameOs`) the OS differs;
- CI runs the full suite, so there is no per-test list.

A single test runs when it is an always-run test (`ALWAYS_RUN_POLICY`: `alwaysRunTests` in the base or the
checkout, or the observation's reason), when it is outside the base policy's `skippable` globs, or when the receipt
does not list it. Passes from a full-suite run count, for the files the runner reported as passed. A mistake can
only cost a skip, never cause one.

The job summary lists every decision, also on runs that skip nothing:

```text
SKIP tests/foo.test.ts (receipt by maintainer@example.com, tree 1a2b3c4d5e6f)
RUN tests/bar.test.ts (not in the receipt)
RUN tests/baz.test.ts (always-run policy (ALWAYS_RUN_POLICY))
```

When it skips anything, its JSON (`--out`, `--json`) records the receipt it relied on as `reused_from`: signer,
`produced_at`, selection, command, tree, DiffCI and Node versions. A pull request checkout of GitHub's merge commit
has a different tree from the pushed branch, so receipts apply on push runs, or on pull request runs that check out
the head.

## Not implemented yet

Each of these fits within v1 under rule 7. None exists today.

- A published JSON Schema, `diffci.verification.v1.schema.json`, generated from the TypeScript type and shipped
  next to the [gate-plan schema](schemas/diffci.gate-plan.v1.schema.json), with real receipts as fixtures.
- An `agent` field (the agent label the merge gate already computes), counts of the checks and tests actually
  executed, and a `receipt_id` hash so that a comment, a check run and an artifact can cite the same receipt.
- Keyless signing, for example Sigstore or an in-toto statement (#474). SSH signing exists as an experiment
  (above).
- Consistent naming: the observation report uses camelCase and the receipt uses snake_case. A decision for v2.
