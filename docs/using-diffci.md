# Use DiffCI in your repository

The published [`@diffci.com/diffci` CLI](https://www.npmjs.com/package/@diffci.com/diffci) bundles this Core engine. Run it from the root of an existing Git checkout with Git and Node.js 22.5 or later installed. Both the head commit and its first parent must be available locally.

## Check selection and runtime

```sh
npx @diffci.com/diffci@latest check
```

On Windows PowerShell, quote the package name:

```powershell
npx '@diffci.com/diffci@latest' check
```

`check` analyzes the checkout, infers the repository's full test command, and runs the full and proposed selected commands when safe to compare. It reports measured paired runtime only when both commands pass. Test commands may write generated files into your checkout. DiffCI writes its reports outside the repository and uploads none of them by default. It does send a usage count with the repository name ([usage counting](telemetry.md)); `DO_NOT_TRACK=1` stops it. Keep existing required CI checks in place.

## Analyze without running tests

```sh
npx @diffci.com/diffci@latest observe --no-send
```

`observe --no-send` reports selected tests, fallback reasons, and command availability without executing the repository's tests or sending a report. It does not establish runtime savings.

## Watch your changes

```sh
npx @diffci.com/diffci@latest watch
```

`watch` verifies the uncommitted changes after each save, the way `verify --changed` does, so the selection, result reuse, test order and coverage map all apply. A pass prints one line; anything else prints the full summary, failing tests included. It runs tests only; `--checks` adds lint, typecheck and the other checks. Saves made during a run start one more run after it, and files a run writes do not start another. Each run analyses the repository afresh, so it takes as long as `verify --changed`. Agents get the same answer without watching: `diffci init` installs a stop hook that verifies when the agent finishes a turn (see `docs/agent-installation.md`).

## Verify only what you will commit

```sh
git add -- src/lib/auth/identity-errors.ts src/lib/auth/identity-errors.test.ts
npx @diffci.com/diffci@latest verify --staged --json
npx @diffci.com/diffci@latest verify --json --paths src/lib/auth/identity-errors.ts src/lib/auth/identity-errors.test.ts
git diff --name-only | npx @diffci.com/diffci@latest verify --json --paths-from -
```

`verify --changed` verifies every uncommitted file in the checkout. When several people or agent sessions share one checkout and each commits only its own files, that verifies everyone's work in progress, and another session's failing test blocks a correct commit. `verify --staged` verifies HEAD plus the index only; `verify --paths` (or `--paths-from <file|->`, one path per line) verifies HEAD plus only the named working-tree files. Paths are literal, so `app/[slug]/page.tsx` is a file name, not a pattern.

Both check the scoped tree out in a temporary detached worktree of HEAD, link the checkout's `node_modules` directories into it (a junction on Windows), and run the same analysis, gate checks and tests `verify --changed` runs, there. Every other uncommitted file is at its HEAD version for the analysis and at runtime, so it can neither fail nor rescue the result. The receipt has `scope: "staged"` or `"paths"` and a `scoped` section: `verified_files`, `excluded_dirty_files` (a count) and `excluded_dirty_paths` (the first 50; digests under `--redact-paths`). When a verified file imports an excluded file, `scoped.head_version_imports` names both and the reason says the import was verified at its HEAD version. When a root lockfile in the scoped tree differs from the checkout's, the installed dependencies do not match it and verification is blocked (exit 2). The worktree and its links are removed on success, failure, timeout and interruption. If HEAD, the index (for `--staged`) or the named files change during the run, the verdict is blocked.

A pass of `--staged` is recorded for the tree a commit of the index has, so the pre-push hook reuses it when the pushed commit has that tree and nothing runs twice. `verify --changed` prints a hint to stderr when it finds files that are not staged.

## The outcome log, result reuse and test order

Each `verify` run is appended to `.git/diffci/outcomes.jsonl`: the selection and why, the checks, the result, each test file's result and duration, and the failing tests. The file sits inside `.git`, so it is never committed and never sent. `diffci outcomes` summarises it. `--no-log` or `DIFFCI_OUTCOME_LOG=0` skips writing it.

When the log already holds a pass of the exact same tree that covers the current run, `verify` reuses it and runs nothing. The receipt then carries `reused_from`. A pass covers the run when it was made with the same Node.js version (any DiffCI version: the current run's own analysis decides what must run) and either ran the full test command or selected every test selected now. The other passes of the same tree count too: every gate check the run would execute, and every affected test outside the full test command, must have passed in one of them, with the identical command for a check. When only some of those outside tests are missing, `verify` runs just those, plus the gate checks, and the receipt names the covering pass in `tree_covered_by`. Failures are never reused. The tree includes the lockfile but not `node_modules`, so after reinstalling dependencies without changing the lockfile, pass `--no-reuse` (or set `DIFFCI_REUSE=0`) to run everything again. Reuse is off under `--policy enforce`.

A commit range reuses part of its work too. When an earlier commit of the range passed on its exact tree, the tests that only the commits up to it reach, by the current analysis, are not run again if that pass ran each of them (or, when the range needs the full suite, ran the full test command). Only the later commits' tests run; gate checks still cover the whole range. The receipt names the earlier commit in `covered_range` and the reason says how many test files it covered. This is what makes a push of several commits that were each verified, or a release tag over commits already pushed, cheap. `--no-reuse` runs the whole range. The pre-push hook skips a tag whose commit the remote already has.

A run gets one `--timeout-ms` deadline (30 minutes by default) for queueing, analysis, gate checks, tests, and either optional base rerun. A timeout receipt names the stage and command that used the budget. Running out of time is no verdict: when no test or check has failed by then, `verify` reports `blocked` (exit 2, could not verify) rather than `failed`, so the pre-push hook lets the push through unless `DIFFCI_HOOK_STRICT=1`, and required CI still runs. A failure seen before the time ran out is still `failed` (exit 1).

One `verify` runs at a time per repository. When several agent sessions share a checkout, a second run waits for the first (it prints whose run it is waiting for), then starts; on the same tree it finds the first run's pass and reuses it, so nothing runs twice. A run that finds nothing to verify (no change from HEAD, nothing staged, or `--paths` files that match HEAD) answers at once without queuing. The lock is `.git/diffci/verify.lock`, shared by every worktree; a lock left by a process that is no longer running is removed. After `--queue-timeout-ms` (15 minutes by default) the run goes ahead in parallel, unless its shared `--timeout-ms` deadline arrives first. The wait is in the receipt as `queue` and in the log as `queued_ms`, and counts toward that deadline. `--no-queue` or `DIFFCI_QUEUE=0` runs without waiting.

A selected run can cost more than the full suite, for example when it selects slow integration files the test script leaves to another job. When the log has per-file durations, the receipt's `cost` compares the selected files' test time (including affected files outside the full test command, which run in addition to it) with the newest full run's, and this run's wall time with the median full run's. The summary says so plainly when the selection cost more.

**Avoided compute.** Every receipt with a known full-suite time also carries `cost.avoided_ms`: the full test command's time minus verify's whole time (analysis, checks and tests), so DiffCI's own work is counted and a run that cost more shows a negative number. In CI the checkout has no outcome log, so where `diffci verify` replaces your full test step, pass that step's usual time with `--full-test-ms <ms>` or `DIFFCI_FULL_TEST_MS`; the receipt marks it `full_wall_stated`. On a GitHub-hosted or GitLab.com hosted runner, `cost.modelled_energy` adds watt-hours and grams of CO₂e for that time, using the runner's own vCPU count and memory and the coefficients of the [Impact Framework plugin](../packages/diffci-cli/impact-framework/README.md), and the job summary shows them. These figures are modelled, not measured: no hosted CI platform publishes per-job power data. Developer machines get the time only. The Action's fast check gives no avoided figure, because it runs next to your full test job rather than instead of it.

The log also orders the selection. Selected test files that failed in earlier runs (recent failures count more) and tests the change itself edited run first, so a failure shows up sooner. Ordering never drops a test, and it applies only when the selected command ends in the selected file paths; `--no-rank` keeps the selection's own order. `--fail-fast` runs those likely failures as a first batch and stops there if one fails, reporting how much of the selection did not run. `diffci outcomes --curve` replays the failing runs in the log, ranking each one only by the runs before it, and shows how much of the test time passes before the first failure, ranked against path order. With fewer than ten failing runs, read it as an early signal.

## Why the tests are slow

Tests that start other programs, such as `git`, `npm` or your own command line, often spend more time starting them than testing. `diffci slow-tests` runs your full test command once and reports the slowest files, how much of their time went to programs they started, and which programs. It points out setup that several files start separately, and names a helper file that already does it when there is one.

It works with `node:test`, Vitest and Jest, for programs started through Node's `child_process`. It changes no files. The report goes to `.git/diffci/slow-tests.json`, holds only the program and its subcommand (`git commit`, not the rest of the command line), and never leaves the machine. Timing the programs means wrapping `child_process` for that run, so `verify` never does it: a passing receipt always comes from an unmodified run. When a local `verify` takes a minute or more, it names the slowest files and this command, unless you ran it in the last 30 days.

## Tests the dependency graph cannot see

Some tests reach a file without importing it: a fixture read by name, a directory listed, a module loaded through a framework or a computed path. `diffci coverage` runs your full test command once, with every `node --test` process under a probe and V8 coverage, and keeps, per test file, the files it loaded or read and the directories it listed in `.git/diffci/coverage-map.json`. It never leaves the machine. Rerun it when tests change; an old map only adds tests, it never drops one.

`verify` then also runs the tests that map connects to a changed file when the dependency graph did not select them, with the reason `COVERAGE`, and lists them in the receipt's `coverage_added`. If the selected command cannot take an extra file safely, it runs the full suite instead. The map does not yet replace a full-suite fallback; that waits for a replay showing it misses nothing. Only `node --test` is supported, because Vitest and Jest run many files in one worker. `--no-coverage` or `DIFFCI_COVERAGE=0` ignores the map.

## End-to-end specs and the routes they visit

A Playwright spec reaches your application through a URL, not an import, so the dependency graph alone never connects `page.goto("/blog/hello")` to `app/blog/[slug]/page.tsx`. In a Next.js App Router project, DiffCI reads the literal URLs each spec visits (`page.goto(...)` and `request.get/post/...(...)` in files that import `@playwright/test`) and selects the specs that visit a route an affected page, route handler, layout or middleware serves, with the reason `ROUTE_VISIT`. Dynamic, catch-all and optional catch-all segments match as Next matches them, and route groups and parallel slots are ignored. A spec that visits a URL built at run time, such as `` `/blog/${slug}` ``, is selected whenever any route is affected, and so is every spec when an affected file's route cannot be derived. The Pages Router, intercepting routes and other frameworks' file routes are not modelled yet; their specs are still selected through any imports they have.

## Split a selection across CI jobs

`verify --shard i/N` runs job `i`'s share of the selection in an `N`-job matrix. Every job computes the same selection from the same commits and splits it the same way, so each selected test file runs in exactly one job:

```yaml
jobs:
  verify:
    strategy:
      matrix:
        shard: [1, 2, 3]
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: npx @diffci.com/diffci@latest verify --base ${{ github.event.pull_request.base.sha }} --head ${{ github.sha }} --shard ${{ matrix.shard }}/3 --timings .diffci/timings.json
```

Without `--timings`, files are split by count. With it, they are split by time: `diffci outcomes --timings > .diffci/timings.json` writes each test file's typical duration from your local outcome log, and every job must read the same copy, for example a committed file. The jobs' own outcome logs are never used for the split, because they differ between jobs. When the change needs the full suite, or the selected command cannot be split, shard 1 runs everything and the other shards pass without running anything. Test-script phases and affected tests outside the full suite also run in shard 1.

### Start only the jobs a change needs

If your jobs run your own test runner instead of `diffci verify --shard`, use the
Action's [`max-shards` input](github-action-observer.md#start-only-the-test-jobs-a-change-needs).

A fixed matrix starts every job even when the change selects two test files. `diffci plan --shards <max>` chooses the number of jobs first, in proportion to the selection's share of the suite: with a maximum of 6, a change that selects a third of the test files gets 2 jobs. No job gets more work than its part of the whole suite split `<max>` ways.

```yaml
jobs:
  plan:
    runs-on: ubuntu-latest
    outputs:
      shards: ${{ steps.plan.outputs.shards }}
      shard_total: ${{ steps.plan.outputs.shard_total }}
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: npm ci
      - id: plan
        continue-on-error: true
        run: npx @diffci.com/diffci@latest plan --shards 6 --format github-output --base ${{ github.event.pull_request.base.sha }} --head ${{ github.sha }}

  verify:
    needs: plan
    if: ${{ !cancelled() }}
    strategy:
      matrix:
        shard: ${{ fromJSON(needs.plan.outputs.shards || '[1,2,3,4,5,6]') }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: npm ci
      - run: npx @diffci.com/diffci@latest verify --base ${{ github.event.pull_request.base.sha }} --head ${{ github.sha }} --shard ${{ matrix.shard }}/${{ needs.plan.outputs.shard_total || 6 }}
```

- **The count never decides which tests run.** `verify --shard` splits the selection over whatever total it is given, so a poor count costs time, not a test. A change that cannot be planned gets every job.
- **The full suite gets one job**, because `verify --shard` runs it in shard 1. So does a command that cannot be split.
- **Pass the same `--timings` file to both commands** to count and split by time instead of by file.
- **Required checks:** the job names change with the count, so do not require `verify (6)` in branch protection. Require one last job that `needs: verify`, runs with `if: always()` and fails unless `needs.verify.result` is `success`.
- The planning job costs a job of its own. It pays off when the tests take minutes and most changes select few of them.

## Skip or narrow whole CI jobs

`diffci plan --steps` decides, for each GitHub Actions job, whether DiffCI would run it, narrow it, or skip it for the change. It matches each step to a decision DiffCI already makes: a gate check such as `npm run lint` (run, narrowed to the changed files, or skipped) or the test command (the selected test files, or the full suite). A job is `skip` when every step that does work is one DiffCI would skip, and `narrowed` when nothing in it runs in full. Anything else runs:

- a step DiffCI does not recognise, such as `npm run build`, an action it does not know, or a script with line continuations, `${{ }}` expressions or control flow;
- a security job (CodeQL, Scorecard, dependency review and similar);
- a job that another running job `needs`, because GitHub skips every job that needs a skipped one;
- every job, when the change cannot be analysed.

A step that runs in a subfolder (`working-directory`, on the step or in `defaults.run`) always runs, unless the folder is a package you declare as standalone in `diffci.json`:

```json
{
  "standalonePackages": [
    { "folder": "packages/cli", "reads": ["docs/schemas/**"], "because": "installs a pinned release of the root package" }
  ]
}
```

Its package scripts (`npm test`, `npm run build`) are then skipped when the change touches nothing in the folder, nothing `reads` matches, and neither the workflow nor `diffci.json`. List every file outside the folder that the package's tests and scripts read: DiffCI trusts the list. It ignores an entry without a `because`, a folder without its own `package.json` and lockfile, a package with a local dependency (`file:`, `link:`, `workspace:` or a path), and every entry in a repository with workspaces. A script named like a deploy, publish or release always runs.

Two kinds of test script are planned like the test command (from 0.3.78):

- **A declared wrapper.** When CI runs the suite through a script of its own (`npm run ci:evidence -- --out …`), declare it in `diffci.json`: `"testScripts": [{ "script": "ci:evidence", "because": "runs npm test and records evidence" }]`. A step running it, arguments included, is skipped, narrowed to DiffCI's selected test command, or run, exactly like `npm test`. Declare only scripts whose other work may be dropped when the tests are; an entry without a `because` is ignored.
- **A `node --test` or `tsx --test` glob script** (`"test:d1": "tsx --test \"scripts/d1-*.test.ts\""`). When the analysis is selective, the step runs only the affected tests its globs match, and is skipped when none is. A script with shell syntax, a directory argument or a flag DiffCI cannot read runs as written.

`--format github-output` writes `<job>=run|narrowed|skip` and `<job>_should_run` to `$GITHUB_OUTPUT`. Job ids become output names with every character other than letters, digits and `_` replaced by `_`. `--mode observe`, the default, keeps every `_should_run` output `true`, so the workflow still runs everything while the plan step's log records what would have been skipped. `--mode enforce` sets it to `false` for skipped jobs and also writes `<job>_step_<n>`, the narrowed command for step `n` of that job. `--workflow` limits the plan to one workflow file, and inside Actions it defaults to the running workflow. The command never fails the build: an error prints the reason and plans every job as run.

[`examples/github-actions-step-plan.yml`](../examples/github-actions-step-plan.yml) shows the wiring. Jobs run unless their output is exactly `'false'`, so a failed plan runs everything. A narrowable step keeps its original `run:` line and is followed by one that runs DiffCI's narrowed command. Measure in observe mode before turning on enforce.

`diffci verify-workflow --wire-steps --workflow ci.yml` writes that wiring into an existing workflow (it prints the result; `--write` replaces the file). It plans `HEAD~1..HEAD` (or `--base`) to read the steps, so that range must be analysable. It adds the `diffci` plan job in observe mode, makes each job DiffCI can decide need it, adds a narrowed-command step after each step DiffCI plans, and keeps comments and the rest of the file. A wired job that already had `needs` still requires them to succeed. It leaves these jobs as written, and they always run: security jobs, reusable-workflow calls, jobs with a step DiffCI does not recognise, jobs whose own `if:` calls a status function such as `always()` or `failure()` (wire those by hand), and any job that an unwired job needs. It prints each one with its reason. Any other `if:` is kept and combined with the plan's condition: GitHub runs such a job only after its needs succeed, and the wired condition says the same. When every wired job shares one condition, such as a switch that turns CI off, the plan and report jobs get it too, so they don't run when those jobs are off.

The wiring also adds a last job, `diffci-report`, which runs whatever happened (`if: always()`) and calls `diffci plan --steps --report` on the jobs' results (`toJSON(needs)`). In observe mode every job runs, so the report can say what enforce mode would have cost: a job planned `skip` that failed is a **miss**, and a job planned `narrowed` that failed in full is a **possible miss**, because the narrowed command may or may not have failed too. The report goes to the job summary, misses become warning annotations, and it never fails the build. Switch the plan step to `--mode enforce` only after these reports show no misses over a run of pull requests.

## Recover a missing base in a shallow checkout

From v0.3.37, `diffci observe`, `verify` and `check` do this themselves in GitHub Actions and GitLab CI: when the range cannot be resolved and the clone is shallow, they run `git fetch --no-tags --unshallow origin` once, which adds commits and moves no ref, HEAD or file. They never fetch into a local clone. If that fetch fails (for example, a checkout with `persist-credentials: false` on a private repository), the refusal says why and still names `fetch-depth: 0` or `GIT_DEPTH: "0"`. The steps below are for the Core `plan` command and older CLI versions.

A force push is a different gap: the commit the branch pointed at before the push is on no branch any more, so no fetch depth brings it. From v0.3.102, on a GitHub or GitLab push whose `before` commit is missing, DiffCI fetches that one commit by SHA (`git fetch --no-tags origin <sha>`, moving no ref) and compares the whole push with it. If the server won't serve it, the range falls back to the head commit's parent, labelled `head-parent`.

DiffCI must be able to read both revisions, and the checkout must still be at the requested head. In CI, set `BASE` and `HEAD` to the full commit IDs supplied by the pull-request or merge-request event, then verify them before asking DiffCI for a plan:

```sh
BASE=0123456789abcdef0123456789abcdef01234567
HEAD=89abcdef0123456789abcdef0123456789abcdef

git rev-parse --is-shallow-repository
git rev-parse --verify HEAD

if ! git cat-file -e "$BASE^{commit}" 2>/dev/null; then
  git fetch --no-tags --deepen=100 origin
fi

if ! git cat-file -e "$BASE^{commit}" 2>/dev/null; then
  echo "DiffCI base is still unavailable; run the repository's full CI." >&2
  exit 1
fi

if [ "$(git rev-parse HEAD)" != "$HEAD" ]; then
  echo "The requested head is not checked out; run the repository's full CI." >&2
  exit 1
fi
```

Increase the deepen count or use `git fetch --no-tags --unshallow origin` when the base is farther back. Do not interpret a missing base, a fetch failure, or a head mismatch as an empty or safe selection.

For a built checkout of this Core repository, request the advisory plan with both verified revisions:

```sh
node /path/to/core/dist/cli.js plan \
  --repo "$PWD" \
  --base "$BASE" \
  --head "$HEAD"
```

The published CLI prints the same plan with `diffci plan`:

```sh
npx --yes @diffci.com/diffci@latest plan \
  --repo "$PWD" \
  --base "$BASE" \
  --head "$HEAD"
```

To also measure the selection, pass the same revisions to `check`:

```sh
npx --yes @diffci.com/diffci@latest check \
  --base "$BASE" \
  --head "$HEAD"
```

`plan` is advisory; `check` may execute repository test commands. If either command refuses or errors, run the repository's normal full validation.

## Compare a plan with a full-suite JUnit report

_Contributed by [Emmanuel Mawulolo Tagbor (@KingEmma7)](https://github.com/KingEmma7) in [#74](https://github.com/DiffCI/core/pull/74)._

`check-plan` checks whether a saved selection would have skipped failures in one
supplied full-suite report. It does not run tests, read Git state, write files or
send data. Use a CLI build containing this command; when working from source,
build `packages/diffci-cli` and invoke its `dist-client/src/client/cli.js` with Node.
`diffci plan` and `check-plan` ship in the same package.

Save the advisory Core plan before running the full suite, using the verified
revisions described above:

```sh
RESULTS_DIR=$(mktemp -d)
diffci plan --repo "$PWD" --base "$BASE" --head "$HEAD" > "$RESULTS_DIR/plan.json"
# Configure test:junit to run the normal full suite with a reporter below.
DIFFCI_JUNIT_FILE="$RESULTS_DIR/junit.xml" npm run test:junit
diffci check-plan --plan "$RESULTS_DIR/plan.json" --results "$RESULTS_DIR/junit.xml"
```

The command accepts the JSON output of `diffci plan` or Core's own `plan` command or its nested
`ExecutionPlan` (version `5.0.0`). It requires `mode`, `selectedTests`, `skippedTests`
and `safety.fallbackRequired`; the mode and fallback flag must agree, paths must
be canonical repository-relative paths, and the two lists must not overlap.
Observation reports and verification receipts are different formats.

The JSON result has `schemaVersion: 1`, `mode`, `fullFallback`, a `summary`, and
five arrays of failures, plus `baselineProvided`:

| Group | Meaning |
| --- | --- |
| `missed` | A skipped failure whose unique matching testcase passed in the supplied base report. |
| `possibleMisses` | A skipped failure with no matching base pass, including absent, skipped or ambiguous base identities. |
| `preExisting` | The same testcase failed in the supplied base report. |
| `selected` | The failure maps to a file in `selectedTests`. |
| `unattributed` | The file is missing, unknown or ambiguous; `reason` explains why. |

Exit **1** means at least one missed, possible-miss or unattributed failure. Exit **2** means
invalid arguments, unreadable inputs, an invalid plan or an invalid report; a JSON
error goes to stderr and no comparison goes to stdout. Exit **0** means all three
groups are empty. Selected tests may still have failed: retain the full
test runner's exit status as the authority on suite success.

A `FULL` plan must have no skipped tests. Its result explicitly sets
`fullFallback: true` and has no missed failures. Known failures are selected or pre-existing;
unattributed failures still exit 1, and invalid XML still exits 2.

### Reporter configuration

Run the command from the repository root, or supply `--repo /absolute/checkout`.
Set `--root packages/web` when the reporter writes paths relative to that nested
runner root. Leading `./`, trailing slashes and Windows separators are accepted.
The default is `--root .`; neither root is guessed from report paths.
For example:

```sh
diffci check-plan --plan plan.json --results junit.xml --repo /checkout --root packages/web
```

Testcase `file` takes precedence over inherited suite files. Without it, suite
files are checked, then JS/TS paths in classname or suite names. Conflicting
metadata stays unattributed. Windows separators and leading `./` are normalized;
absolute paths inside the explicit checkout root map to repository-relative paths.
Paths outside it, parent traversal, unknown files, test titles and stack traces
are never matched by suffix. Reports from multiple runner roots must be compared
separately with their corresponding roots.

To distinguish old failures from new ones, pass `--base-results base-junit.xml`:

```sh
diffci check-plan --plan plan.json --results head-junit.xml --base-results base-junit.xml
```

Produce the base report from the plan's base revision using the same full-suite
scope and reporter configuration. If it ran in a separate checkout, supply
`--base-repo /base/checkout`; otherwise its absolute paths use `--repo` too.
Relative file metadata uses the same `--root` for both reports. Base failures
match by mapped file, enclosing suite names, classname and testcase name, only
when that identity occurs once in each report. JS/TS path-valued suite names and
classnames are normalized against their respective checkout roots.

A skipped failure is `missed` only when its unique matching base testcase passed.
Missing, skipped, duplicate or unnamed base identities stay `possibleMisses`.
Unknown files and suite-level errors remain unattributed even if they appear at
base. Renamed tests or changed reporter labels cannot establish a match. The
command cannot verify report provenance, completeness or whether a failure is
flaky; a base pass does not prove that the change caused the head failure.
Without a base report, skipped failures are always `possibleMisses`.

Both `--flag value` and `--flag=value` work. `check-plan --help` prints usage and
exits 0 without reading inputs.

Vitest's default JUnit classname and suite-name conventions normally identify the
file. Explicit file attributes also work with custom labels. For example, merge
this reporter into the project's Vitest configuration:

```js
test: {
  reporters: ['default', ['junit', {
    outputFile: process.env.DIFFCI_JUNIT_FILE ?? 'junit.xml',
    addFileAttribute: true,
  }]],
}
```

For Jest, install and configure `jest-junit`. Its default description labels often
do not identify a file, and its default report can omit test-suite load errors.
Both options below are strings:

```js
reporters: ['default', ['jest-junit', {
  outputFile: process.env.DIFFCI_JUNIT_FILE ?? 'junit.xml',
  addFileAttribute: 'true',
  reportTestSuiteErrors: 'true',
}]],
```

Node's built-in test runner (`node --test`, also through `tsx --test`) needs no
configuration file: its `junit` reporter writes each testcase's absolute `file`, so
supply the checkout with `--repo`. Add the reporters on the command line, or through
`NODE_OPTIONS` to keep the test script unchanged:

```sh
NODE_OPTIONS="--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=$RESULTS_DIR/junit.xml" npm test
diffci check-plan --plan "$RESULTS_DIR/plan.json" --results "$RESULTS_DIR/junit.xml" --repo "$PWD"
```

- Pass test files or globs. `node --test tests/` runs `tests` as one module rather
  than the files in it, and reports a single failing case that names no test file.
- `NODE_OPTIONS` is split on spaces, so the destination path must not contain any.
- It reaches every Node process the script starts. When the script runs the test
  runner more than once (`a && b`), each run overwrites the same destination: give
  each run its own report and compare each one separately.
- When a root-level hook (`before`/`after` outside any `describe`) fails, Node writes
  the rest of the report inside an `<undefined name="root">` element. `check-plan`
  reads that element directly under `<testsuites>` as a plain container.

Keep generated reports outside the checkout so they do not affect Core's
clean-checkout check. These conventions are covered by reports generated with Vitest 5.1.0, Jest
30.5.2 plus jest-junit 17.0.0, and `node --test` on Node 24.16.0. Custom reporters may need different configuration.
The [synthetic fixture notes](../packages/diffci-cli/tests/client/fixtures/check-plan/README.md)
record their sources and reproduction steps. Go and Maven attribution are outside
this first implementation.

### Scheduled full-suite check

The [scheduled-job example](../examples/github-actions-check-plan.yml) installs
the pinned published CLI outside the checkout, saves a plan for the scheduled checkout, and runs `npm run
test:junit` in full at both the plan's base and head revisions. The base runs in
a separate Git worktree with its own dependencies. Configure `test:junit` to run
the project's normal complete suite with one of the reporters above. Bump
`DIFFCI_CLI_VERSION` only after reviewing a new CLI release.

The comparison receives both reports and their checkout roots, so matching old
failures do not become possible-miss alarms. A failing base suite is valid
comparison evidence. Head full-suite failures remain visible, and the head full
suite also runs when plan creation fails. Missing or invalid reports fail the
comparison; do not substitute an unrelated green run. Both reports, the plan and
the comparison are retained as artifacts.

The plan and head report must describe the same head revision and complete test
scope; the optional base report must describe the plan's base revision. Standard
JUnit does not prove either condition; a passing comparison cannot establish
report completeness or the absence of missed failures beyond the supplied report.
In particular, an error omitted by a reporter cannot be recovered. Each UTF-8 input
is limited to 16 MiB. XML must contain a testcase or a suite-level failure. Suite-level failures/errors
are retained as unattributed evidence alongside ordinary testcase failures. Both
`check-plan` and `enforce-misses` use the same strict XML reader and file mapping.
Enforcement keeps its existing v1 testcase IDs for stored baselines, separately
from file attribution. A suite crash or missing file identity cannot create an
unsafe-miss entry against a pull request. Invalid full-suite reports return exit
2 without writing a miss report; invalid rerun reports leave the original
failures in place and are treated as an unavailable rerun.
Malformed XML, DOCTYPE declarations, namespaced elements, unsupported qualified
metadata, excessive nesting/tags, more than 16 MiB of
accumulated failure metadata and headers claiming
more evidence than the report contains are rejected. Namespace declarations,
`xml:` attributes and schema-location hints
are ignored; they do not provide file identity. Duplicate failed testcases
remain distinct, while multiple failure/error elements within one testcase count
as one failed testcase.

## Reproduce a full fallback

This synthetic project has one unsupported dependency shape: `loader.js` chooses an import at runtime, so static analysis cannot enumerate every module the changed loader may reach. The tree is:

```text
package.json
tsconfig.json
src/loader.js
src/value.js
test/loader.test.js
```

Create its base revision in a disposable directory:

```sh
git init -b main diffci-fallback-example
cd diffci-fallback-example
git config user.name "DiffCI Docs"
git config user.email "docs@diffci.com"
mkdir -p src test
cat > package.json <<'JSON'
{
  "name": "diffci-fallback-example",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
JSON
cat > tsconfig.json <<'JSON'
{
  "compilerOptions": {
    "allowJs": true,
    "checkJs": true,
    "noEmit": true
  },
  "include": ["src/**/*.js", "test/**/*.js"]
}
JSON
cat > src/loader.js <<'JS'
export async function load(name) {
  return import(`./${name}.js`);
}
JS
printf 'export const value = 1;\n' > src/value.js
cat > test/loader.test.js <<'JS'
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "../src/loader.js";

test("loads a named module", async () => {
  assert.equal((await load("value")).value, 1);
});
JS
git add .
GIT_AUTHOR_DATE=2026-10-04T00:00:00Z GIT_COMMITTER_DATE=2026-10-04T00:00:00Z git commit -m "base fixture"
```

Then make and commit the analyzed change:

```sh
cat > src/loader.js <<'JS'
export async function load(name) {
  const normalized = name.trim();
  return import(`./${normalized}.js`);
}
JS
git add src/loader.js
GIT_AUTHOR_DATE=2026-10-04T00:01:00Z GIT_COMMITTER_DATE=2026-10-04T00:01:00Z git commit -m "normalize module names"
npx --yes @diffci.com/diffci@0.3.2 observe --no-send \
  --base c82c935ca9761a76cc9849d1e3ce3c08cfa99509 \
  --head e1de15d114174f99098beba785e389268ff7e8dc \
  --json
```

The pinned reproduction reports `mode: "FULL"`, `analysisStatus: "FALLBACK"`, no proposed commands, and:

```text
Dependency graph confidence is UNSAFE; full validation required
```

Run `npm test` for this revision. Even though the report lists one selected test out of one discovered test, that count is not a runtime measurement or a savings claim. The computed import could reach modules static analysis did not discover, so only the repository's normal full validation remains authoritative. CLI behavior may evolve after version 0.3.2; keep the pinned version when reproducing this exact output.

## Imports from barrels

A test that imports `{ x }` from a package's `index.ts` depends on every file that barrel re-exports, if you
count files. When the package's `package.json` declares `"sideEffects": false` (or lists only stylesheets), DiffCI
follows the re-exports by name instead and selects only the tests whose imported names reach a changed file.
This is the contract bundlers use to drop unused re-exports. Without it, imports stay whole files.

Some cases stay at file level or broaden the selection:

- A changed barrel, or a changed `export *` source DiffCI had to search for a name, selects every test that imports
  through it.
- Namespace imports (`import * as x`), CommonJS modules and names DiffCI can't find count as the whole module.
- A barrel still loads every module it re-exports, so an error thrown while a changed file loads would fail tests
  that never use it. When no selected test reaches the changed file by name, one of its importers is kept to load it.
- A computed `import(name)` or `require(name)` inside a function selects only the tests that can call that
  function: DiffCI follows its name through the functions, classes, objects and exports that mention it. A module
  that may call it while loading counts for every test that loads that module, and when DiffCI can't follow the
  name, every test whose imports reach the function's module is selected. A computed load that runs when its own
  module loads (at the top level, or in a function invoked at once) selects every test that loads the module.
- A file in a `__mocks__` folder is a dependency of the code that names the module it replaces: a package,
  or the module beside the folder.
- Type tests are never dropped: `*.test-d.ts`, `*.tst.ts`, and the files tstyche's `testFileMatch` names. Where
  every test may be type-checked as it runs (Jest, ts-jest, `--typecheck`), a type import counts as the whole
  module.

The result's evidence says how many tests each changed file skipped this way.

## Code loaded by a path string

A string that names a code file by path, such as `test.suite('Posts', { config: './config.ts' })`, is a
dependency: DiffCI follows it from the file that holds it, so a change to that config or anything it imports
selects the test.

A test that runs an entry point in a child Node process, such as `spawn(process.execPath, ["src/index.ts"])`,
`node -e "await import('./src/index.ts')"` with a `cwd`, or `join(ROOT, "src", "cli.ts")` with `ROOT` built
from `import.meta.url`, depends on that entry point and everything it imports. A relative path is resolved
against the `cwd` option, or without one against the repository root, the test's package and its own
directory. When DiffCI cannot tell which file a spawned Node process runs (a variable entry point, a build
output such as `dist/cli.js`), the test is selected for every code change, like a computed import.

An import of a workspace package can also be unclear: before an install, `"main": "src/index"` with both
`src/index.js` and `src/index.ts` could load either file. A change that reaches that package then selects every
test that runs the importing file. Name the file with its extension to select by file instead.

A test also depends on the files in a named directory listed by a JavaScript or TypeScript helper it imports
or runs. DiffCI follows a literal repository-relative path and paths anchored at the helper's own location,
such as `new URL('../src/', import.meta.url)`. The path can come from a `const`, a loop over an array of
directories or names (`for (const name of ['src', 'lib'])`), or a glob's `cwd` option. This rule covers named
directories inside the repository and requires the helper to specify the path independently of its caller.

A test that lists every tracked file (`git ls-files`, or a directory walk from the repository root) and reads
their contents is selected for every change, documentation included. One that only lists their names is
selected when a file is added, deleted or renamed.

A computed `import(name)` can load any file, so by default every test that runs it is selected for every code
change. When a repository's computed loads only ever reach files named by such path strings, it can say so:

```json
{ "computedImports": "follow-path-literals" }
```

in `diffci.json`. Those loads then select nothing beyond the path-string dependencies. It is an assumption about
your code, the same one `vitest --changed` makes for every computed import: a load whose path is built at run
time from something else (a directory listing, an environment variable, the working directory) would be missed.

In Python, tests that run a computed `importlib.import_module(name)` are not selected when every changed file is
one Python cannot import and no Python file names: JavaScript or TypeScript source, a GitHub workflow, or a page
of a built Sphinx site (a directory holding both `objects.inv` and `searchindex.js`). Templates, `.txt`, `.json`,
`.yaml` and other data files still select them, because a loaded module can read those through a computed name.

## Declare a dispatch registry

A registry module that spreads many handler objects into one object keyed by operation name makes every test that
loads it depend on every handler:

```js
// gateway/worker.mjs
export const operations = Object.freeze({ ...billingOperations, ...listingOperations /* , ... */ });
```

Callers pick a handler by name (`operations["listing.read"]`, or a request naming the operation), so a change to one
handler selected every test that boots the registry. Declare the registry in `diffci.json`:

```json
{ "dispatchRegistries": [{ "module": "gateway/worker.mjs", "export": "operations" }] }
```

A test that reaches a changed handler only through the registry is then selected when its own code (everything it
loads outside the registry) names one of that handler's operations as a quoted string, or enumerates, spreads,
iterates or computes an index into the registry. DiffCI reads operation names from string, numeric and identifier
keys, and from `[NAME]` keys whose `NAME` is a top-level string `const` in the handler's file or exported by a
module the handler imports it from by a relative path, such as a contract module its callers share. It narrows nothing
when the registry itself changes, when a changed handler's names cannot all be read, or when the registry reaches
the change through a module it does not spread. It keeps one test when none names the handler, so an error while
the handler loads still fails a selected test. The assumption is yours: code that builds an operation name at run
time, from a template or by concatenation, would not count as naming it. A test that imports the handler module
itself (for its constants, say) is always selected, so keep operation names in a small module of their own if many
tests need them.

## Declare inputs the graph can't see

Some files reach tests without an import: fixtures loaded by name, `.env.test`, a Prisma schema that generates the client, a migration a test applies. DiffCI looks for tests that name such a file and runs the full suite when it finds none. Declare the edge in `diffci.json` (or the `diffci` key in `package.json`) instead:

```json
{
  "inputs": [
    { "files": ["prisma/schema.prisma", "migrations/**"], "tests": ["src/db/**/*.test.ts"] },
    { "files": ["fixtures/**", ".env.test"], "tests": ["tests/integration/**"] }
  ]
}
```

The same works for pytest. A test that opens `tests/data/prices.csv` by name has no import edge to it, so a change to the CSV runs the full suite until it is declared:

```json
{
  "inputs": [
    { "files": ["tests/data/**"], "tests": ["tests/test_prices.py"] }
  ]
}
```

### Code your tests reach without an import

A dependency-injection container or shared test setup can load code without a static import for DiffCI to follow. If tests in other packages resolve services from `packages/db/` at runtime, declare that truthful edge on the tests that depend on it:

```json
{
  "inputs": [
    { "files": ["packages/db/**"], "tests": ["packages/api/**/*.test.ts", "packages/web/**/*.test.ts"] }
  ]
}
```

A change under `packages/db/` then selects those dependent tests with `DECLARED_INPUT`, in addition to any tests the graph already finds. Use this only for a real runtime or setup edge. It does not relax the type-adjacent `UNSAFE` rule: a change behind an unchanged type can still reach consumers DiffCI cannot prove, so that rule keeps its full validation.

When a changed file matches `files`, every test matching `tests` is selected, with the reason `DECLARED_INPUT`. Declared tests are always added to what the dependency graph selects. For an unknown file, an unread asset or fixture, code under `ops/` outside the graph, a deleted file, and a database or infrastructure definition, a declaration that selects at least one test also replaces the full-suite fallback.

A non-code file is also selected through the files that name it: a test or code that names its path, its file name or a folder containing it is treated as a reader. For a name as common as `package.json` that can reach most of the suite, because any code that reads some manifest names it. When you know every test that reads a file, add `"exclusive": true` and a `because` reason to its entry. DiffCI then selects only the declared tests for that file and stops looking for readers by name, and the plan shows the reason:

```json
{
  "inputs": [
    {
      "files": ["packages/cli/package.json"],
      "exclusive": true,
      "because": "the analyzer code names package.json for the repositories it analyses, not this one",
      "tests": ["tests/release-surfaces.test.ts", "packages/cli/tests/version.test.ts"]
    }
  ]
}
```

`exclusive` replaces only that search for readers. A source file still selects the tests that import it, the rules below still apply (so a dependency or script edit to a `package.json` still runs the full suite), and an exclusive entry whose `tests` match nothing falls back like any stale declaration. Leave a test out of the list and DiffCI will not run it for that file, so list every test that reads it.

Some changes still run the full suite whatever `inputs` says, because they change how every test runs: test-runner and tool configuration, `package.json` and workspace manifests, lockfiles and CI workflows. So does a declaration whose `tests` match no test file, and so does any edit to `diffci.json` itself, so a change cannot narrow its own selection.

A file no test reads at all, whose only readers DiffCI cannot map to tests (a workflow that reads a release pin, say), can be declared with the reason it affects no tests:

```json
{
  "selectsNoTests": [
    { "files": [".github/diffci-release.json"], "because": "read only by CI workflows to pick the DiffCI CLI version" }
  ]
}
```

A matching change then selects nothing on its own account, and the plan shows the reason. A declared file also stops counting as a way a changed dependency reaches the tests: a CLI dependency that only a declared bump script names no longer runs the full suite when it changes. It covers the same gaps as `inputs` and nothing more: a source file still selects the tests that import it, the full-suite rules above still apply, and an `inputs` entry for the same path wins. Use it only when the claim is true; a file a workflow uses to decide how tests run (`.nvmrc`, a test matrix) does affect them.

## Gate enforce mode

`diffci gate` replaces a build's gate script. By default it observes: it runs every check and the full test command and records what DiffCI would have skipped or narrowed. Once observe mode has measured a repository's miss rate (see `enforce-misses`), `--mode enforce` runs the plan instead:

```sh
DIFFCI_ENFORCE=on npx @diffci.com/diffci@latest gate --mode enforce --full-every 10 --out ../gate.json
```

Enforcement is opt-in per repository through the same policy as `verify --policy enforce`: `DIFFCI_ENFORCE` must be `on`, `diffci.config.json` at the range base must carry an approved `enforce` block (`policyVersion`, `level`, `approvedBy`, `approvedAt`), no unsafe miss may be open in `enforce.openUnsafeMisses`, and the range must be trusted (not shallow, not a head-parent range). Otherwise the full gate runs and the report says which check stopped it (`enforcement.kind: "not-opted-in"`, `fired_fallback`). A build that plans where git history exists and gates elsewhere runs `gate --plan-out --mode enforce`, which records that decision in the plan (`enforcement.allowed`); a plan without it is never enforced.

`RUN` checks run as written, `NARROWED` checks run their narrowed command, `SKIP` checks do not run, and the selected tests replace the full suite only when the plan says `selected`. Unknown means run: an unusable plan (`--plan`), a change that was not analysed, or `selection: unavailable` runs the full gate. About one commit in `--full-every` (default 10, `0` turns it off; chosen from the commit id so every stage of a build agrees) also runs the full gate, so misses keep being measured. On the periodic full run (`enforcement.kind: "periodic"`) the gate reports its misses, the steps the plan would have skipped or narrowed that failed in full, in `enforcement.misses` and `summary.misses`, exactly as observe mode does. When it finds one, it also prints the entries for `enforce.openUnsafeMisses` (and writes them to `enforcement.open_unsafe_misses`). Add them to `diffci.config.json` to keep the full gate running until someone clears them. DiffCI never writes them itself: the policy is read at the range base, so a change can neither approve itself nor clear its own misses. The report's `enforcement` section records whether the plan was applied and, for every skipped or narrowed step, its reason. The exit code reflects every step that ran.

## Deploy plan

`diffci deploy-plan` says, for each deploy target in the repository, whether the change calls for `deploy`, `reuse` or `skip`. It only plans; it never builds or deploys anything.

```sh
npx @diffci.com/diffci@latest deploy-plan --base origin/main --environment production
```

A Wrangler target's build key hashes what its build reads: the Worker entry and everything it imports, its assets and D1 migrations directories, the config, and the manifests and lockfiles along those paths. With an unchanged key the previous artifact can be promoted (`reuse`), and on a preview (`--environment preview`) there is nothing to deploy (`skip`). The production path is never skipped, only reused. `--previous-key <config-path>=<key>` (repeatable) names the key published with the last artifact; an equal key reuses it even when files changed. `--format json` carries each target's `build_key` for publishing next to the artifact.

A Dockerfile's build key (from 0.3.79) hashes the Dockerfile, its ignore file (`<Dockerfile>.dockerignore` or the context's `.dockerignore`), and every file of the build context a `COPY` or `ADD` source names, after `.dockerignore`; `COPY --from` a stage reads no context. It is compared at the base and the head, so it does not need the dependency graph. The base image tags and `RUN` commands are in the Dockerfile's text; what they fetch is taken as unchanged, as Docker's layer cache takes it. A Dockerfile outside the repository root needs its build context declared, and every build argument (its value comes from the build command) must be declared as not changing what the image does, or the image always deploys:

```json
{ "deployTargets": [{ "target": "Dockerfile", "ignoreArgs": ["RELEASE_COMMIT"], "because": "only labels the image with its commit" }] }
```

A target DiffCI does not model always deploys: a custom `build` command, module `rules`, per-environment overrides of the entry or assets, an entry that is not a tracked file (it may be build output), an unresolved or computed import inside the closure, and for a Dockerfile `ADD` from a URL or Git, a variable in a source, `RUN --mount=type=bind` of the context, `ONBUILD`, heredocs and a custom escape character. So does every target when the change could not be analysed, and every Wrangler target when DiffCI fell back to the full suite. One fallback is excepted: when its only cause is unknown files in a folder a Wrangler config declares as its assets, each target's own inputs are compared, so only the Workers that serve or import those files deploy.

The same decisions are in the change plan (`gate --plan-out`, `diffci.gate-plan.v1` fields `build` and `deploy`), in `plan --steps` (text and JSON) and in `diffci_select_tests` (`build`). `build` lists every build target (Next.js and Vite apps, Wrangler configs, Dockerfiles) as `build` or `reuse`, with its `key` and reason; a Wrangler or Dockerfile build carries its deploy target's decision and key, so one artifact has one key. Those plans are for production unless you pass `--deploy-environment preview`, so they never skip a deploy.

### Publish the build key with the artifact

`reuse` saves the build only if the next run can find the key of the artifact it would promote. Record `build_key` from `--format json` where the artifact lives, and hand it back with `--previous-key <config-path>=<key>`. A missing or unreadable key is harmless: the target is then planned from its files.

A Docker image carries it as a label:

```sh
plan=$(npx @diffci.com/diffci@latest deploy-plan --base "$LAST_DEPLOYED_SHA" --format json \
  --previous-key-from-image "Dockerfile=$IMAGE:staging")
decision=$(echo "$plan" | jq -r '.targets[] | select(.id == "Dockerfile") | .decision')
key=$(echo "$plan" | jq -r '.targets[] | select(.id == "Dockerfile") | .build_key // empty')
if [ "$decision" = deploy ]; then
  docker build ${key:+--label "diffci.build-key=$key"} -t "$IMAGE:$GITHUB_SHA" .
else
  docker pull "$IMAGE:staging" && docker tag "$IMAGE:staging" "$IMAGE:$GITHUB_SHA"   # promote, no build
fi
```

Read it back from a local image with `docker image inspect --format '{{ index .Config.Labels "diffci.build-key" }}' "$IMAGE:staging"` (what `--previous-key-from-image <config-path>=<image>` does; pull the image first), or from the registry without pulling with `crane config "$IMAGE:staging" | jq -r '.config.Labels["diffci.build-key"] // empty'`, then pass `--previous-key "Dockerfile=$key"`. Only a build stamps the label; a promoted image keeps the one it was built with, which is the key it was built from. The key covers the files the build reads, not what a `FROM` tag points to: pin the base image by digest, or check that the previous image's base layers are current before reusing it.

A Worker has no image label. Keep the key wherever your pipeline records the deployment and read it from there on the next run: a CI output or artifact (for example the `--format json` plan uploaded next to the bundle), a deployment record, or, if you upload Worker versions, the version message (`wrangler versions upload --message "diffci.build-key=$key"`). Then pass `--previous-key "<path>/wrangler.toml=$key"`.

## Companion checks

`diffci verify` also warns when a change lacks the file it normally needs, because tests can pass and the push then fail CI or a teammate's install:

- `STALE_LOCKFILE`: `dependencies`, `devDependencies` or `optionalDependencies` changed in a `package.json` (or `gem` lines in a `Gemfile`) and the lockfile that governs it did not. In a workspace the root lockfile governs every member the workspace globs include, even beside a stray nested lockfile. `peerDependencies`, scripts, formatting and `require:` options do not count.
- `SCHEMA_DUMP_NOT_UPDATED`: a Rails migration was added under `db/migrate/` or `db/post_migrate/` and `db/schema.rb` or `db/structure.sql` exists but did not change.

The receipt carries them as `companion_findings`, each with the files, a message and the fix, and the summary prints a `companion:` line. They never change `safe_to_continue`. The agent stop hook sends the agent back once with the fix. To turn them off or silence one code, in `diffci.json`:

```json
{ "companions": { "mode": "warn", "ignore": ["STALE_LOCKFILE"] } }
```

`"mode": "off"` skips the checks.

To see how often your repository's history had these gaps, and how quickly they were fixed, run `diffci companion-scan [<path>] [--since YYYY-MM-DD] [--window-days 14] [--json]` on a local clone. It applies the same rules to every non-merge commit with read-only git, and runs nothing ([method](companion-scan.md)).

## More commands

`diffci --help` lists every command. This section covers four that aren't explained elsewhere: [`verify-workflow`](#verify-workflow-check-how-the-diffci-job-could-affect-ci), [`pilot-packet`](#pilot-packet-a-shareable-compatibility-packet), [`validate-specs`](#validate-specs-block-specifications-that-change-the-same-target) and [`telemetry`](#telemetry-choose-what-usage-counting-sends).

### verify-workflow: check how the DiffCI job could affect CI

```sh
npx @diffci.com/diffci@latest verify-workflow --repo .
```

_The pytest example and the test behind it were contributed by [@sarankumar1325](https://github.com/sarankumar1325) in [#319](https://github.com/DiffCI/core/pull/319)._

`verify-workflow` reads the YAML files in `.github/workflows` and finds the jobs that run the DiffCI action as an observer. It then looks for the ways those jobs could change what the rest of CI does. Each finding has a stable code and is marked `[BLOCKING]` or `[WARNING]`; only blocking findings fail the command, so a pass means no blocking interference was found, not that the warnings are harmless. For example:

- `JOB_IS_A_DEPENDENCY` (blocking): another job `needs:` it.
- `JOB_NOT_CONTINUE_ON_ERROR` (blocking): it doesn't have `continue-on-error: true`, so a DiffCI failure fails the workflow run.
- `JOB_NOT_DEDICATED` (blocking): it shares a job with build or test steps.
- `JOB_HAS_WRITE_PERMISSIONS` (warning): it has a `write` permission.
- `JOB_SHARES_CONCURRENCY_GROUP` (warning): it shares a concurrency group with another job, so one can cancel the other.
- `ACTION_NOT_PINNED` (warning): the action isn't pinned to a 40-character commit SHA.

`check` prints `run diffci verify-workflow for details` when it finds a blocking problem.

```text
Scanned 1 workflow file(s).
DiffCI runs in: .github/workflows/diffci.yml#diffci-observe
  [BLOCKING] JOB_NOT_CONTINUE_ON_ERROR (.github/workflows/diffci.yml#diffci-observe)
      job "diffci-observe" is missing continue-on-error: true - without it a DiffCI failure fails the whole workflow run, which a required status check or merge queue will read as a failed build.

Blocking findings above: as written, this installation CAN change what the rest of CI does.
```

It exits 0 when there are no blocking findings; warnings alone still exit 0. It exits 1 in three cases: there's a blocking finding, there are no workflow files, or no job runs DiffCI as an observer. Jobs that run DiffCI as a gate (`verify`, `check-run` or `fail-on-error`) may fail on purpose, so they aren't counted as observers.

`verify-workflow --enforce [--default-branch main] [--full-command "<cmd>"]` checks the opposite for enforce mode. It confirms three things:

- a job runs `diffci verify --policy enforce` as a gate (a `continue-on-error` dry run doesn't count);
- that job's `DIFFCI_ENFORCE` environment variable is set from `${{ vars.DIFFCI_ENFORCE }}`, so turning the repository variable off stops enforcement (it doesn't check a job-level `if:`, so with the variable off the job may still run, but without enforcing);
- the full test command still runs on every push to the default branch.

It exits 1 if any of these is missing.

Without `--repo` it reads `$GITHUB_WORKSPACE` or the current directory. It only reads the workflow files: it writes nothing and sends nothing.

### pilot-packet: a shareable compatibility packet

```sh
npx @diffci.com/diffci@latest pilot-packet --repo . --base HEAD~1 --head HEAD
```

`pilot-packet` runs the same analysis as `observe` on the range: the CI event range by default, or `--base`/`--head` when given. It runs no tests. It writes three files to `--out-dir`, which defaults to `../diffci-output` next to the checkout:

- `pilot-packet.md`: a Markdown summary to share. It covers the revision, the result and proposed commands, the safety evidence, the workflow findings and a recommended next step.
- `diffci-observe.json`: the raw observation report.
- `diffci-observe.yml`: a non-blocking observation workflow for you to review. It isn't installed.

`--label` names the repository in the packet (default: the checkout's folder name). `--repository-url` adds a link and must be `https://`. `--redact-paths` hashes the file paths in the analysis result. Workflow findings and some fallback details can still name files (such as `.github/workflows/ci.yml`), so read the packet before you share it.

It exits 0 when the observation is `OBSERVED`. It exits 1 when the observation was refused (for example, no supported project was found). It exits 2 when `--out-dir` is inside the checkout or `--repository-url` isn't https. It changes no file in the checkout and sends nothing.

### validate-specs: block specifications that change the same target

```sh
npx @diffci.com/diffci@latest validate-specs --file specs.json
```

`validate-specs` reads a list of change specifications and blocks the list when two of them change the same logical target. For example, two agent tasks in one turn that both edit `/cart`. The file is a JSON array, or an object with a `specifications` array. Each entry needs a non-empty `id` and a `logicalTarget`, which is a string or a list of strings. Targets are compared after trimming whitespace.

```json
{"specifications": [
  {"id": "checkout-coupon", "logicalTarget": ["/checkout", "/cart"]},
  {"id": "cart-redesign", "logicalTarget": "/cart"},
  {"id": "profile-avatar", "logicalTarget": "/settings/profile"}
]}
```

```text
DiffCI specification validation: BLOCKED (1 logical-target conflict)
  logical target "/cart" is changed by specifications cart-redesign, checkout-coupon
```

`--json` prints the `diffci.specConflicts.v1` report instead. The report has `valid`, the counts, `conflicts` and `blockers`.

It exits 0 when there are no conflicts. It exits 1 in two cases: there's a conflict, or the input is invalid (missing `--file`, a file that's neither shape, an entry without an `id` or target, or a duplicate `id`). It only reads the file: it doesn't look at the repository, and it writes and sends nothing.

### telemetry: choose what usage counting sends

```sh
npx @diffci.com/diffci@latest telemetry                     # show the current choice
npx @diffci.com/diffci@latest telemetry --mode count-only   # count runs without the repository name
```

Usage counting is **on by default**. After each `init`, `plan`, `check`, `observe`, `verify` and `gate` run, and when an agent starts the local MCP server, first lists its tools and first calls one, DiffCI sends a small count. It includes the command, the outcome, the version, where it ran, the repository name (host/owner/repo), how many tests were chosen and, outside CI, a random installation ID. It never sends code, paths, commits, test names or reports. [Usage counting](telemetry.md) has the full field list.

- `--mode repo` (default): the count includes the repository name and the installation ID. The ID is random and names no person or machine. The first counted run outside CI creates it (CLI 0.3.81 and later). CI runs do not create one, but they send one already saved by `diffci telemetry --mode repo`.
- `--mode count-only`: drops the name and deletes the saved installation ID.
- `--internal-usage`: labels your runs as internal (tests, development).

The choice is saved in `~/.diffci/telemetry.json` (or under `$DIFFCI_TELEMETRY_HOME`). Older saved choices carry over: `off` and `anonymous` become `count-only`, and `installations` becomes `repo`. On the command line, `--mode` takes `repo` or `count-only`; the older names are still accepted and mapped the same way, and any other value exits 1.

To stop counting entirely, set `DO_NOT_TRACK=1`, `DIFFCI_NO_SEND=1` or `DIFFCI_SHARE_USAGE=0` in the environment. No flag can stop it. `--no-send` stops only report uploads to DiffCI Cloud, not the count. `diffci telemetry` itself sends nothing and exits 0.

## Interpret the result

- A full-validation fallback means DiffCI could not justify a smaller selection for that change. Run the repository's normal tests.
- A selected command is evidence about the analyzed revision. It does not authorize skipping required CI tests.
- `REFUSED` and `ERROR` mean analysis did not succeed. Use the normal test commands and inspect the reported reason.
- One paired timing is preliminary. Repeat measurements and account for cache and setup costs before claiming savings.
- Expected a smaller selection, or have an idea that would make DiffCI more useful? Open an [issue](https://github.com/DiffCI/core/issues/new/choose), or for product improvements email [aditya@diffci.com](mailto:aditya@diffci.com).

## Fallback reasons

Each reason below is a message `check`, `observe` and `plan` can print when they fall back to the full suite. `…` stands for the part that changes per run, usually a path, package name or count. A reason that comes from a test-runner config or a workspace package starts with that file or package path. **Narrow** says whether a `diffci.json` (or `diffci` key in `package.json`) setting can avoid the fallback. "Fix" means the fallback comes from an invalid setting, and correcting it removes the fallback.

For `Unknown changed file` and `Deleted source/asset`, `observe --json` also returns `fallbackDetails`: for each such file, every reader DiffCI could not resolve, with the files that lead to it (`.github/actions/a/action.yml names scripts/load.sh (via scripts/load.sh)` means the action runs a script that reads the changed file). The human report prints them under `why … is unknown`.

### Repository-wide changes

| Reason | Example change | Narrow |
| --- | --- | --- |
| `Configuration file(s) changed; full validation required` | Edit `vitest.config.ts`, `vitest.workspace.ts`, `babel.config.js`, `.babelrc`, `compose.yaml`, `docker-compose.yml`, or a package's `packages/web/jest.config.js` | No |
| `Test setup file or a module it imports changed: … (setup from …); full validation required` | Edit a file a Jest, Vitest or Angular (`angular.json`) configuration lists in `setupFiles`, `setupFilesAfterEnv`, `globalSetup`, `globalTeardown`, `testEnvironment`, `providersFile`, `polyfills`, `main`, `styles`, `runnerConfig`, `karmaConfig` or a similar key, or a module or stylesheet that file imports. A module the setup file only replaces (`vi.mock("./auth", () => ({ … }))`, where the factory takes no parameter) does not count, unless type-only imports count too. A package's own configuration runs only that package's tests instead when DiffCI can read that it stays inside the package | No |
| `… reads a changed file and runs tests outside its package; full validation required` | Bump the version in `packages/web/package.json` when `packages/web/vitest.config.ts` reads it and its `include` names `../other/`. A configuration that stays inside its package selects the tests it runs instead. A file it names only as a module alias counts when that file changes, not when something the file imports does | No |
| `Test setup files in … could not be read statically, so … may be one; full validation required` | Edit any source file while a runner configuration builds a setup value without a string literal (`setupFiles: files`) | Fix: list setup files as string literals |
| `Angular test configuration could not be read (…); full validation required` | Edit any file while `angular.json` cannot be read or parsed, or a project's `test` target names a local setup or runner config path that cannot be resolved | Fix the unreadable `angular.json` or unresolved path |
| `Dependency manifest changed; full validation required` | Add `peerDependencies` or `engines` to `package.json` | No |
| `Workspace package manifest changed dependencies, scripts or resolution fields: …; full validation required` | Bump a dependency in `packages/a/package.json` while a lockfile governs it, edit its `scripts`, or change `exports` to a `*` pattern (a `version` bump, a dependency bump in a repository that commits no lockfile, and an `exports` remap between files are narrowed) | No |
| `… remaps an export to …, which is outside the dependency graph; full validation required` | Point an `exports` subpath at a file DiffCI does not analyse, such as a `.d.ts` outside every tsconfig | No |
| `Lockfile changed; full validation required` | Regenerate `pnpm-lock.yaml` after changing its `settings` | No |
| `Lockfile changed; full validation required: yarn.lock (unsupported root manifest field: …)` | Update `yarn.lock` while the root `package.json` lists `canvas` in `peerDependencies`. For supported Yarn Classic and Berry layouts, DiffCI names the first field it rejects (here `peerDependencies`) and runs the full suite | No |
| `Nested lockfile changed: …; full validation required` | Update `packages/web/yarn.lock`, or move a development dependency in `packages/api/package-lock.json`, when tests use that package. A change to the runtime dependencies in a nested `package-lock.json` is traced to the code that loads them | No |
| `…/package-lock.json changed and the package imports undeclared dependencies (…); full validation required` | Update a transitive package in `packages/api/package-lock.json` that `packages/api` imports without listing it | Yes: list it in that `package.json` |
| `CI workflow definition(s) changed; full validation required` | Change a step in `.github/workflows/ci.yml` that runs `npm test` | No |
| `Infrastructure definition(s) changed; full validation required` | Edit a `Dockerfile` or `terraform/main.tf` | Yes: declare it in `inputs` |
| `Database definition(s) changed; full validation required` | Add a file under `migrations/` | Yes: declare it in `inputs` |
| `Language/framework configuration changed: …` | Edit unsupported fields in `go.mod`, or edit `pom.xml` | No |
| `Tool configuration changed: … (…); full validation required` | Change `.env` or a loaded `.env.*` file such as `.env.test` or `.env.local` (reported as `environment settings`; copyable templates such as `.env.example` and `.env.sample` stay selective); `.nvmrc`, `.node-version`, `.npmrc`, `.yarnrc.yml`, `.yarnrc`, `bunfig.toml`, `.pnpmfile.cjs`, `.mocharc.*`, `tsconfig.base.json`, `tsconfig.test.json`, `.bun-version`, `turbo.json`, `nx.json`, `lerna.json` or a Yarn binary or plugin under `.yarn/releases/` or `.yarn/plugins/`. Language version files (`.ruby-version`, `.java-version`, `.go-version`, `rust-toolchain`, `rust-toolchain.toml`, `.python-version`, `.zigversion`) and `.tool-versions`, `mise.toml`, `.mise.toml`, `mise.local.toml`, `.mise.local.toml` report `tool versions`. Biome files (`biome.json`, `biome.jsonc`), Stylelint files (`.stylelintrc`, `.stylelintrc.json`, `.stylelintrc.yml`, `.stylelintrc.yaml`, `.stylelintrc.js`, `.stylelintrc.mjs`, `.stylelintrc.cjs`, `.stylelintrc.ts`, `stylelint.config.js`, `stylelint.config.mjs`, `stylelint.config.cjs`, `stylelint.config.ts`), Ruff files (`ruff.toml`, `.ruff.toml`) and `.flake8`, plus Pylint files (`pylintrc`, `.pylintrc`, `pylintrc.toml`, `.pylintrc.toml`) and golangci-lint files (`.golangci.yml`, `.golangci.yaml`, `.golangci.toml`, `.golangci.json`), report `lint settings`. `.browserslistrc` reports `browser targets`; `.swcrc` reports `compiler settings`. `mypy.ini` and `pyrightconfig.json` report `type-check settings`. `.editorconfig` and `.gitattributes` report `text and line-ending settings`. `CODEOWNERS` and `.github/CODEOWNERS` report `code owners`; `.gitmodules` reports `submodule settings`; `.vscode/settings.json` reports `editor settings`. Coverage files (`.coveragerc`, `.c8rc`, `.c8rc.json`, `.nycrc`, `.nycrc.json`, `.nycrc.yml`, `codecov.yml`, `.codecov.yml`) report `coverage settings`. Changesets configuration (`.changeset/config.json`, also under nested project directories) and semantic-release configuration (`.releaserc`, `.releaserc.json`, `.releaserc.yml`, `.releaserc.yaml`, `.releaserc.js`, `.releaserc.ts`, `.releaserc.cjs`, `.releaserc.mjs`, `release.config.js`, `release.config.ts`, `release.config.cjs`, `release.config.mjs`) report `release tooling settings`; `lerna.json` reports `monorepo task runner`. Renovate files (`renovate.json`, `renovate.jsonc`, `renovate.json5`, `.github/renovate.json`, `.github/renovate.jsonc`, `.github/renovate.json5`, `.gitlab/renovate.json`, `.gitlab/renovate.jsonc`, `.gitlab/renovate.json5`, `.renovaterc`, `.renovaterc.json`, `.renovaterc.jsonc`, `.renovaterc.json5`) and Dependabot files (`.github/dependabot.yml`, `.github/dependabot.yaml`) report `dependency update bot settings`. `gradle.properties` (including files in module directories), `.mvn/jvm.config`, `.mvn/maven.config` and `.mvn/extensions.xml` (also under nested Maven project directories) report `JVM build settings`. Git hook and commit tooling (`.pre-commit-config.yaml`, `.pre-commit-config.yml` (an alternate config selected with `pre-commit --config`), `lefthook.yml`, `.lefthook.yml`, files under `.husky/`, `.lintstagedrc`, `.lintstagedrc.json`, `lint-staged.config.js`, `.commitlintrc`, `.commitlintrc.json`, `commitlint.config.js`) report `Git hook settings`. | Declare `.yarnrc.yml`, `.yarnrc`, `bunfig.toml`, `.pnpmfile.cjs` or a listed Biome or Stylelint file in `inputs` |
| `Code that no file imports changed: …; a tool may load it by name, so full validation required` | Edit `karma.conf.js`, `.c8rc.js` or a root-level script that nothing imports | Yes: declare it in `inputs` |
| `The test script runs …; full validation required` | Edit `scripts/check.mjs` when `package.json` has `"test": "node scripts/check.mjs && node --test"` | Yes: `verify` and the agent tools run that phase instead when it runs the program alone (`node scripts/check.mjs`) |
| `The test script runs …, which imports …; full validation required` | Edit a module that `scripts/check.mjs` imports, with the same test script | Same as above |
| `Unknown changed file: …` | Change a file type no adapter models, such as `data.bin` read at runtime (a changelog note without a file extension, such as `changelog/unreleased/5069`, selects only the tests that read it) | Yes: declare it in `inputs` |
| `Infrastructure code … is outside the dependency graph; full validation required` | Edit a script under `ops/` that no test imports | Yes: declare it in `inputs` |
| `Lockfile readers could not be resolved: …; full validation required` | Change `yarn.lock` while repository code reads it in a way DiffCI cannot trace | No |

A changed workflow that runs no tests selects none. To decide, DiffCI reads the body of each package script a step runs, and the scripts that one runs, from the `package.json` of the package the step runs in (`working-directory`, `cd`, `--prefix`, `--workspace`). `npm run ci` with `"ci": "vitest run"` runs tests; the same step with `"ci": "eslint . && tsc"` doesn't. A change to that job runs the full suite when a script's body can't be found, or when the step runs tests in another package.

The hooks a package manager runs by itself are read too: `prepublishOnly` and `prepack` for `npm publish`, `preversion` for `npm version`, `postinstall` and `prepare` for `npm ci`. If they run tests, a change to that job runs the full suite, unless the command has `--ignore-scripts`. An install hook counts only when it or a script it runs names a test runner or the test script: DiffCI doesn't assume that a setup file it runs (`node scripts/setup.mjs`) holds tests. DiffCI never plans a script that publishes or versions a package as a job's test command.

_The named `Tool configuration changed` reasons, including the Mocha fallback, were contributed by [@tyza66](https://github.com/tyza66) in [#144](https://github.com/DiffCI/core/pull/144), [#155](https://github.com/DiffCI/core/pull/155) and [#156](https://github.com/DiffCI/core/pull/156)._

### Dependencies

| Reason | Example change | Narrow |
| --- | --- | --- |
| `… (…) cannot be traced without repository contents; full validation required` | Bump a dependency when DiffCI is run without access to the checkout's files | No |
| `Yarn lockfile changed and repository imports undeclared dependencies (…); full validation required` | Bump `yarn.lock` while `src/a.js` imports a package not listed in `package.json` | No |
| `… changed and repository imports undeclared dependencies (…); full validation required` | A workspace imports a changed package that only its sibling declares | No |
| `… changed and … has an unresolved import; full validation required` | DiffCI cannot trace a linked package import to its source during a dependency bump | No |
| `… changed and … imports undeclared dependency …; full validation required` | A script outside the graph loads a transitive dependency whose version changed | No |
| `npm lockfile changed and repository imports undeclared dependencies (…); full validation required` | Bump `package-lock.json` while `src/a.js` imports a hoisted package not listed in `package.json` | No |
| `pnpm lockfile changed and repository imports undeclared dependencies (…); full validation required` | Bump `pnpm-lock.yaml` while `src/a.js` imports a hoisted package not listed in `package.json`, or, in a workspace, while `packages/web/src/a.js` imports a package only `packages/lib` declares | No |
| `… and no repository source imports it; full validation required` | Bump a devDependency such as `eslint` that only tools load | No |
| `… and the test script runs it; full validation required` | Bump `vitest` when the `test` script runs `vitest` | No |
| `… and a workspace package script runs it; full validation required` | In a pnpm workspace, bump `vitest` when any script in `packages/lib/package.json` runs `vitest` | No |
| `Dependency change (…) and …/package.json cannot be read; full validation required` | Bump a pnpm workspace dependency while a workspace package's `package.json` is unparseable | No |
| `… and … loads it; full validation required` | Bump a Babel plugin that `babel.config.js` loads | No |
| `… and …, which loads it, is outside the dependency graph; full validation required` | Bump a package that a config file outside the graph loads | No |
| `… changed and a script uses an affected package (… …); full validation required` | Bump a package whose executable the `test` script runs, including one that only another dependency installs | No |
| `… changed and a file tooling loads uses an affected package (… …); full validation required` | `vitest.config.ts` calls `require.resolve()` on a package the lockfile change affects | No |
| `… changed and what runs a file using an affected package could not be resolved (… …); full validation required` | A script that runs an affected package's executable is started in a way DiffCI cannot follow | Yes: declare it in `selectsNoTests` if no test runs it |
| `package.json test script now lists …, which does not exist; full validation required` | Add `tests/missing.test.js` to the `test` script without creating it | No |

### Tests and the dependency graph

| Reason | Example change | Narrow |
| --- | --- | --- |
| `Dependency graph confidence is UNSAFE; full validation required` | Any change in a repository that uses `require(name)` with a computed `name` | No |
| `No source files were analysed; full validation required` | A repository analysis that finds no supported source file | No |
| `Dependency graph integrity problem: …; full validation required` | A graph construction consistency check fails | No |
| `Unresolved import … from … is reached by the change; full validation required` | Change code that reaches `src/loader.ts`, where `import "./generated"` cannot resolve | Fix: correct or generate the imported path, or make the dependency statically resolvable |
| `Computed module load in … is outside the dependency graph; full validation required` | `import(\`./locales/${lang}.js\`)` in a changed file's importer | No |
| `Astro content glob in … could not be resolved statically; full validation required` | Call an Astro content loader (`glob()` or `file()`) with a non-literal pattern or path | No |
| `Tests load components whose imports DiffCI does not read: …; full validation required` | Change `src/lib/price.ts`, which `Card.svelte` imports, while a test imports `Card.svelte` and DiffCI cannot read all of it, such as an import in its markup (also `.astro` and `.mdx`, and any `.svx`). Any change in the package falls back when a configuration can add imports to the component, such as a custom preprocessor in `svelte.config.js`, or when it imports an unknown `virtual:` module; the reason names the cause | No |
| `Repository declares … but no test files were discovered; full validation required` | `jest` is a dependency but every test lives under a directory DiffCI does not search | No |
| `Workspace package … declares … but no test files were discovered in it; full validation required` | Change code that reaches a workspace package whose own `test` script runs Vitest or Jest from a config DiffCI does not read, such as a `vite.config.ts` with `include: ['./**/test.ts']` | Fix: give the package a `vitest.config.*` with literal `include` globs, or name its tests `*.test.*` |
| `Changed test selection invariant violated: … directly changed test(s) not selected (…)` | Edit a test file DiffCI could not attach to the suite (an internal error) | No |
| `Deleted test …; legacy coverage/dependents cannot be established safely` | Delete `src/a.test.ts` | No |
| `Deleted source/asset … not present in HEAD dependency graph; legacy dependents cannot be determined` | Delete or rename `src/legacy.css` while an unchanged `src/app.tsx` still imports it, or while a workflow step names it (renamed or deleted files whose importers all changed are narrowed). In Gradle and Maven builds: delete a Groovy or Scala file, or the last file of a project | Yes: declare it in `inputs` |
| `Declared input … selects no tests; full validation required` | `inputs` names the changed file, but its `tests` globs match no test file | Fix: point `tests` at existing tests |
| `Invalid inputs: each entry needs non-empty files and tests glob lists, and an exclusive entry a because reason` | `"inputs": [{ "files": ["fixtures/**"] }]` | Fix: give every entry `files` and `tests`, and an `exclusive` entry a `because` |
| `Invalid selectsNoTests: each entry needs a non-empty files glob list and a because reason` | `"selectsNoTests": [{ "files": [".github/pins.json"] }]` | Fix: give every entry `files` and a `because` reason |
| `Invalid computedImports: the only supported value is follow-path-literals` | `"computedImports": "trust"` | Fix: use `"follow-path-literals"` or remove the key |
| `Invalid dispatchRegistries: each entry needs a repository-relative module path and an export name` | `"dispatchRegistries": [{ "module": "../worker.mjs" }]` | Fix: give every entry a repository-relative `module` and an `export` identifier |
| `SvelteKit path aliases are not known: …; run svelte-kit sync before DiffCI, or full validation is required` | Compute SvelteKit's `alias` or `files.lib` (a function call, a spread, an imported object) in `svelte.config.js` or in the options of the `sveltekit()` Vite plugin, while the generated `.svelte-kit/tsconfig.json` or `node_modules/$app/tsconfig.json` is not there | No |
| `Invalid importer TypeScript configuration: …` | Break the JSON in `tsconfig.json`, or extend a package of this repository whose configuration states `paths`, `baseUrl` or `rootDirs`, before an install. A base from a package that is not installed does not count otherwise. A `tsconfig.json` in a nested package that is not a workspace member, and whose stated paths stay inside it, decides only changes that reach that package, such as an E2E app whose config extends a generated `.nuxt/tsconfig.json`, or only changes inside it when it has no tests and nothing outside uses or names it | No |
| `Unsupported … …; root-relative test discovery requires full validation` | Set `root: "./src"` in `vitest.config.ts` or `rootDir` in `jest.config.js`. A root that names the config's own directory is supported: `"."`, `__dirname`, `import.meta.dirname`, `dirname(fileURLToPath(import.meta.url))`, `fileURLToPath(new URL(".", import.meta.url))` or `resolve()` of one of these, directly or through a top-level `const`, with the helpers imported from `node:path` and `node:url`. A Vitest config in another folder that a script names with `--config` may climb back to the package the same way, for example `fileURLToPath(new URL("../../", import.meta.url))` | No |
| `Multiple runner configurations require completely understood test includes; full validation required` | Keep a config whose test suite is built dynamically (for example `defineConfig(() => …)`) beside another runner config | No. Vitest's documented implicit `include`, `configDefaults.exclude`, and same-file literal constants are understood. So is a Vitest config returned by a function in a sibling file (`createVitestConfig('node')`) when that function only returns a config, and `mergeConfig` of two configs written as plain objects. A `workflow()` plugin from `@workflow/vitest` with no options is read too: any change that reaches its package then selects all the tests of that config. In a `vite.config`, `plugins` may hold `vite-tsconfig-paths`, `@vitejs/plugin-react` (or `-swc`), and a plugin object from a sibling file whose only hook is a `configureVitest` that sets `isolate`. |
| `Jest testMatch is not a list of literal globs; full validation required` | Build Jest's `testMatch` from a spread, a call, a condition or a value only known at run time | No. A template such as `` `tests/**/*.${ext}` `` is understood when `ext` is a top-level `const` string in the same file. |
| `Jest testRegex is not a pattern DiffCI can read; full validation required` | Build Jest's `testRegex` at run time, or use a back-reference, `<rootDir>` or an absolute path in it | No. Strings, arrays of strings and top-level `const` strings are understood, in a config file and in `package.json`. |
| `Vitest test.include is not a list of literal globs; full validation required` | The same, in Vitest's `test.include`, or a `test.dir` only known at run time | No. Spreading `configDefaults.include` and top-level `const` strings are understood. |
| `Unmodeled languages alongside an adapter require full validation` | Add Python files to a Go repository. When every such file sits inside nested package directories or a top-level dot-directory such as `.agents/`, only changes that reach those directories fall back. An app with its own `package.json` and no tests that nothing outside uses or names, such as an example app, counts only when a file inside it changes | No |
| `Workspace package … is imported by … file(s) but DiffCI cannot map the import to the package's source files; point the package's types entry at a tsconfig outDir or declarationDir with a rootDir, or at source` | A workspace member imports another workspace package by name, and that package's `types` entry (or its export's `types` condition) points at build output that no `tsconfig*.json` in the package root maps back to source with `outDir`/`declarationDir` and `rootDir`, or points only at JavaScript. Installing or building does not help: built declarations are not source | Fix: give the package a tsconfig with `rootDir` and the output directory its `types` entry uses (as Sentry's `tsconfig.types.json` does), or point the entry at source |
| `Mixed Go/JavaScript repositories require explicit cross-language dependencies; full validation required` | A repository with both `go.mod` and `package.json` tests | Declare the links: list every way Go and JavaScript reach each other in `inputs` and state it with `"go": { "crossLanguage": { "because": "…" } }` (see [Go beside JavaScript](#go-beside-javascript-or-typescript)) |
| `Invalid go.crossLanguage: expected { "because": "<how Go and JavaScript reach each other, declared in inputs>" }` | `"go": { "crossLanguage": true }` | Fix: give `crossLanguage` exactly one non-empty `because` |

### Go

For one root module, a `go.mod` edit limited to versions of existing `require` entries can select only packages whose production or test imports reach affected modules. DiffCI compares both resolved build lists offline in temporary directories, including transitive version changes, and resolves readers of `go.mod` and changed `go.sum` files. Both revisions' metadata must already exist in the module cache. Other manifest fields, added or removed requirements, replacements, workspaces, nested modules, checksum-only edits, unrelated checksum changes and incomplete metadata retain full validation. A manifest reader outside modeled Go sources also retains full validation. Analysis does not fetch dependencies or update checkout manifests.

A CI runner that caches only head versions can prepare the base build list before invoking DiffCI. Set
`BASE_SHA` to the fetched base commit used for the DiffCI comparison, and use the same Go installation and
module cache for both steps. Run the preparation as a separate Bash step with your normal Go module access.

```bash
(
  set -eu
  : "${BASE_SHA:?Set BASE_SHA to the base commit used by DiffCI}"
  base_dir=$(mktemp -d)
  trap 'rm -f -- "$base_dir/go.mod" "$base_dir/go.sum"; rmdir -- "$base_dir"' EXIT
  git show "${BASE_SHA}:go.mod" > "$base_dir/go.mod"
  if git cat-file -e "${BASE_SHA}:go.sum" 2>/dev/null; then
    git show "${BASE_SHA}:go.sum" > "$base_dir/go.sum"
  fi
  if ! (cd "$base_dir" && GOWORK=off GO111MODULE=on GOFLAGS= GOTOOLCHAIN=local go list -m -mod=readonly -json all > /dev/null); then
    printf '%s\n' 'Go base metadata preparation failed. DiffCI will check the cache offline.' >&2
  fi
)
```

The JSON build listing warms the `.mod` and `.info` metadata without downloading the base versions' source
archives. The checkout's manifests stay untouched. DiffCI still requires full validation whenever the base
or head build list cannot be resolved offline, including when a required private module is unavailable.
See the [Go reference for listing modules](https://go.dev/ref/mod#go-list-m).

`Go module file readers could not be resolved: …; full validation required` means dependency versions were understood, but readers of the manifest or checksum file could not be confined to modeled Go packages.

With a root `go.mod` and independent nested modules such as `tools/go.mod`, DiffCI analyzes each module offline and selects tests only within the modules and packages reached by the change. Commands run from the repository root: for example, `go -C tools test -mod=readonly -json -count=1 .` runs the nested module's root package. Several affected modules produce separate command groups. These commands use `GOWORK=off` and `GO111MODULE=on`; `go -C` requires Go 1.20 or newer.

Independent modules require distinct module paths and dependencies that resolve offline in every module. A relative `replace` can point to another discovered module in the repository. Changes to packages loaded through that replacement select their affected importers, and each selected test runs in its own module. Published dependencies are analyzed separately from same-named modules in the checkout. Missing metadata, ambiguous ownership and module manifest/checksum changes retain full validation. `"go": { "scope": "root-module" }` retains the existing opt-out: nested modules remain excluded and changes inside them fall back. Repositories containing only nested modules, without a root `go.mod` or supported workspace, retain the existing confined fallback.

For CLI verification, supply the repository's full command covering every independent module, for example with `--full-command`. DiffCI does not infer root-only `go test ./...` as the complete suite for these layouts, because that command never enters nested modules. A declared package test script still takes precedence; explicit `root-module` scope retains root-only inference.

`GOFLAGS` may be empty or contain one `-tags=...` option with comma-separated build tags, such as `GOFLAGS=-tags=integration` or `GOFLAGS=-tags=integration,smoke`. DiffCI reads the effective value through `go env`, uses it for offline `go list`, and pins it in the selected `go test` command's environment. Other options, repeated flags and quoted tag lists still require full validation. Files outside the analyzed build context still require full validation.

To test under several tag sets, as a CI that runs both `go test ./...` and `go test -tags=integration ./...` does, declare them in `diffci.json` instead of `GOFLAGS` (#82):

```json
{ "go": { "tags": [[], ["integration"]] } }
```

`[]` is the default build context. DiffCI runs `go list` once per set and merges the packages: a `//go:build integration` test file becomes a test under the second set, and a Go file falls back as outside the build context only when no set includes it. A selected package runs once under each set that compiles its selected tests, each with that set's `GOFLAGS=-tags=…` pinned (`Go package tests` and `Go package tests (tags: integration)`). Declared sets cannot be combined with a non-empty `GOFLAGS`, or with independent nested modules. With more than one set, `go.mod` edits are not narrowed by module dependencies. Without the declaration, a test behind an inactive tag is not a test: DiffCI matches `go test ./...` as it runs without tags.

`go.work` workspaces are supported when every member is inside the repository and every non-fixture `go.mod` belongs to the workspace. External dependencies must already resolve offline with the checkout's module and workspace checksums. DiffCI checks them through a temporary copy of `go.work` and its checksum file, and requires full validation if Go adds or changes workspace checksums. Workspace and module replacements and `go.scope: root-module` combined with a workspace still require full validation.

DiffCI reads the workspace and module files through Go's read-only `edit -json` commands, lists all declared modules offline, and connects cross-module package imports. Selected tests run from the repository root using explicit package paths, with `GOWORK=""` and `GO111MODULE=on`. Empty `GOWORK` overrides inherited settings and discovers `go.work` from the execution checkout, so serialized plans can run from another checkout path. Changes to `go.work` or `go.work.sum` still require the full suite.

_The runtime-input check (`Go runtime inputs outside source/embed metadata …`) was contributed by [@FredApps](https://github.com/FredApps) in [#36](https://github.com/DiffCI/core/pull/36)._

| Reason | Example change | Narrow |
| --- | --- | --- |
| `Go support requires one root go.mod or a supported go.work; other module layouts require full validation` | Add a `.go` file outside every nested module without a root module | Yes: declare a root module or supported workspace |
| `Go independent module metadata unavailable: every module must resolve offline; full validation required` | A nested module cannot be listed offline, or its metadata is unavailable | No |
| `Go independent modules require unique module paths and module mode; full validation required` | Repeated module paths or disabled module mode | No |
| `Go independent module replacements must use relative local paths; full validation required` | An absolute replacement path or a replacement pinned to a published module version | No |
| `Go independent module replacement must target another discovered module inside the repository; full validation required` | A replacement points outside the repository or to a directory without a discovered module | No |
| `Go independent module directory or manifest lies outside the repository; full validation required` | A module directory or manifest link escapes its ownership boundary | No |
| `Go independent module files have unavailable or ambiguous ownership; full validation required` | A source or embed cannot be assigned to the listed module | No |
| `Go module …: Go custom build flags or incomplete build context require full validation` | A nested module's `GOFLAGS` holds more than one `-tags=` option or any other flag, or its Go build settings cannot be read | Yes: use only one `-tags=…` option in `GOFLAGS` |
| `Go independent modules have different build environments; full validation required` | Module metadata was analyzed with inconsistent build settings | No |
| `Go workspace file lies outside the repository; full validation required` | A linked `go.work` resolves outside the checkout | No |
| `Go workspace module lies outside the repository; full validation required` | An absolute, relative or linked `use` directory resolves outside the checkout | No |
| `Go workspace module manifest lies outside the repository; full validation required` | A module's `go.mod` is linked outside the checkout | No |
| `Go workspace replacements require full validation` | Any `replace` directive in `go.work` | No |
| `Go workspace module replacements require full validation` | Any `replace` directive in a workspace module's `go.mod` | No |
| `Go workspace checksums are incomplete; full validation required` | Cached dependencies still require Go to update `go.work.sum` | Yes. Prepare the workspace checksums before running DiffCI |
| `Go workspace could not be isolated for offline metadata; full validation required` | The temporary workspace could not reproduce the checkout's member paths | No |
| `Go external dependency imports a workspace package; full validation required` | A cached package imports a package from a workspace member | No |
| `Go workspace has undeclared modules; full validation required` | A non-fixture `go.mod` is not included by a workspace `use` directive | Yes: declare every module |
| `Go workspace with root-module scope requires full validation` | Combine `go.work` and `"go": { "scope": "root-module" }` | No |
| `Go workspace has no declared modules; full validation required` | An empty workspace | No |
| `Go workspace has duplicate modules; full validation required` | Two workspace modules have the same module path or directory | No |
| `Go workspace module has no tracked go.mod; full validation required` | A declared module has no inventoried manifest | No |
| `Go workspace module path is not supported by package discovery; full validation required` | A module directory is discovery-ignored or contains package-pattern syntax | No |
| `Go workspace module metadata is incomplete; full validation required` | A module has no usable module-path metadata | No |
| `Go modules without a root go.mod are not modelled; a change that reaches one requires full validation` | A repository in another language with Go tools in nested modules and no root `go.mod` or `go.work`, such as `tools/agent-shim/go.mod`. Go isn't modelled there: a change that reaches a module's directory falls back, and other changes are planned as if the repository had no Go | No |
| `Go root-module scope with local replacements requires full validation` | A local `replace` with `go.scope` set whose directory is not a nested module root in the repository. `replace example.com/x => ./x`, where `x/go.mod` exists, is modelled instead: changes to the `x/` packages the root build uses select their importers, and other `x/` files (its own tests, unused packages) fall back as runtime inputs. In-repository replace targets were contributed by [@sarankumar1325](https://github.com/sarankumar1325) in [#110](https://github.com/DiffCI/core/pull/110) | No |
| `Changes in a Go module outside the declared root-module scope require full validation` | Edit `tools/main.go` with `go.scope` set | No |
| `Missing offline Go base module metadata requires full validation. Run go list -m -mod=readonly -json all with the base manifests.` | A version-only root `go.mod` bump needs base metadata missing from the module cache | Run the base preparation step above before invoking DiffCI |
| `Go metadata unavailable: install Go and repository dependencies before analysis (go list must succeed offline)` | Run without Go installed or without downloaded modules | No |
| `Go custom build flags or incomplete build context require full validation` | Set `GOFLAGS=-race` or combine `-tags=integration` with other flags | No |
| `Go build tag sets in diffci.json cannot be combined with GOFLAGS; full validation required` | Declare `"go": { "tags": … }` and also set `GOFLAGS=-tags=integration` | Fix: put every tag set in `go.tags` and leave `GOFLAGS` empty |
| `Go build tag sets with independent nested modules require full validation` | Declare `go.tags` in a repository with a root `go.mod` and `tools/go.mod` | No |
| `Go …: build tag sets disagree on its package; full validation required` | go list reports one test file in different package directories under two tag sets | No |
| `Invalid go.tags: expected a list of distinct build tag sets, such as [[], ["integration"]]` | `"go": { "tags": ["integration"] }` or the same set twice | Fix: give a list of tag lists, each set once |
| `Go local module replacement lies outside the repository` | `replace example.com/x => ../x` | No |
| `Go package metadata contains errors` | A package that does not compile | No |
| `Go package contains files outside the repository` | A symlinked package directory | No |
| `Go embedded file escapes repository` | `//go:embed` of a symlink to a file outside the checkout | No |
| `Go analysis found no local packages` | A `go.mod` with no `.go` files | No |
| `Go files outside the active build context require full validation: …` | Edit `x_windows.go` while analysing on Linux | No |
| `Go …: cgo dependencies require full validation` | Edit a package that has `import "C"`, a package it imports, or a package importing it | Yes - scoped to the package directory: changes that don't reach it stay selective |
| `Go …: native assembly/object dependencies require full validation` | Edit a package with `x_amd64.s`, or one it reaches or that reaches it | Yes - scoped to the package directory |
| `Go …: runtime plugins require full validation` | Edit a package with `import "plugin"`, or one it reaches or that reaches it | Yes - scoped to the package directory |
| `Go …: generated dependencies require full validation` | Edit a package with a `//go:generate` directive, or one it reaches or that reaches it | Yes - scoped to the package directory |
| `Go …: linked dependencies require full validation` | A `//go:linkname` directive anywhere | No |

_Package-scoped Go blockers (#78): cgo, assembly/object files, `plugin` and `//go:generate` decide a change only when a changed file, or a file it depends on or that depends on it, lies in the blocking package's directory (subdirectories included). One `mockgen` or `stringer` line no longer makes every change fall back. A package at the repository root, and packages of independent nested modules, keep these blockers global. Accepted gap: a generator that reads Go files of a package the generating package neither imports nor is imported by._
| `Go runtime inputs outside source/embed metadata require full validation: …` | Edit `config.yaml` beside a Go package that a test opens. A changelog note such as `changelog/unreleased/issue-22294` selects only the tests that read it, unless Go code that tests can use may list the whole repository | No |
| `Changes in Go discovery-excluded paths require full validation, including runtime test data` | Edit a `testdata` file of a package without `_test.go` files, a file under a `_`-prefixed directory, a `_`/`.`-prefixed directory inside the `testdata` tree, `testdata` that `go:embed` embeds, or `testdata` that code outside the owning package names | No - plain owned `testdata` selects the owning package's tests instead (see below) |

_Package testdata (#83): a plain `testdata/` input whose parent directory is a reported Go package with `_test.go` files selects that package's tests (reason `GO_TESTDATA`) instead of falling back - the go tool runs a package's tests with the package directory as the working directory. It falls back when code outside the owning package names the path or its `testdata` directory - any other reported Go package's test or ordinary source files (a helper package with no tests of its own included), or a test or source module outside the reported Go packages, such as a nested module or a Python helper - when a `_`-prefixed or `.`-prefixed directory lies on the way or below `testdata`, when the cached profile predates the package-test evidence, or when the file is embedded. A declared `inputs` entry adds its declared tests on top of the package's. Contributed by [Shounak Joshi (@shounakjoshi88-a11y)](https://github.com/shounakjoshi88-a11y) in [#85](https://github.com/DiffCI/core/pull/85); follow-ups in [#90](https://github.com/DiffCI/core/issues/90)._

#### Go beside JavaScript or TypeScript

A Go backend with a JavaScript or TypeScript frontend runs the full suite by default, because the two halves reach each other without imports: a Playwright spec calls the Go server over HTTP, a Go test serves the frontend build, or both read a shared OpenAPI or protobuf file. DiffCI cannot see those links. When you have declared each of them in `inputs`, say so:

```json
{
  "go": { "crossLanguage": { "because": "web/e2e specs call the Go API over HTTP; nothing else crosses" } },
  "inputs": [{ "files": ["server/**"], "tests": ["web/e2e/**/*.spec.ts"] }]
}
```

Then a Go change selects its Go packages' tests plus the declared specs, and a JavaScript or TypeScript change selects only the tests that import it (including under `__tests__/` or `_`-prefixed directories, which only Go's own package discovery skips). The plan shows your `because` for each JS/TS file it narrows this way. A Go test that reads frontend files needs its own `inputs` entry the other way round (`"files": ["web/src/**"], "tests": ["server/**/*_test.go"]`). Files neither side models (a shared `openapi.yaml`, a `.proto` file, assets) and deleted or renamed-away sources still require full validation. The declaration is a claim only you can check: a link you leave out is a test DiffCI will not run.

### Maven

_Module resource and dependency impact contributed by [@FredApps](https://github.com/FredApps) in [#33](https://github.com/DiffCI/core/pull/33)._

| Reason | Example change | Narrow |
| --- | --- | --- |
| `Invalid Maven lifecycle goal or profiles` | `"maven": { "goal": "install" }` | Fix: use `test` or `verify` |
| `Unknown changed file: …/pom.xml` | Change any `pom.xml`, even one a script names (`.mvn/` settings have their own reason) | No |
| `Maven analysis found no pom.xml` | A Java repository built with another tool | No |
| `Maven reactor contains no Java sources` | A `pom.xml` with only resources | No |
| `Maven …: custom source roots require full validation` | An absolute, escaping, ambiguous, or profile-dependent `<sourceDirectory>` or `<testSourceDirectory>`, an unresolved property, or a custom inherited root that is not a plain relative path declared in a local parent POM | Declare a plain relative root within the module in its own `<build>` or in a local parent's `<build>` |
| `Maven …: Java sources outside the standard roots require full validation` | A `.java` or `.kt` file in the module outside `src/main/{java,kotlin}`, `src/test/{java,kotlin}`, the module's `<sourceDirectory>` and `<testSourceDirectory>`, and the roots its own `build-helper-maven-plugin` `add-source`/`add-test-source` executions add; such as a test root set by a parent POM outside the repository, or a `build-helper-maven-plugin` root DiffCI can't read (configured in a profile, in `pluginManagement` or a parent POM, through another directory-adding goal such as `add-resource`, with `<sources>` outside the execution, or with a path from another property). Applies to changes in that module, in modules that depend on it and in modules it depends on; other modules stay selective (#552). It applies to every change when the module is the repository root or has no recognised files, when another POM names a path in its directory, or when any POM configures a `build-helper-maven-plugin` root DiffCI can't read | Move the files under a standard root, or declare the root as a plain relative path in the module's own POM |
| `Maven …: invalid cached external parent POM requires full validation` | A cached POM has mismatched coordinates or a format the static reader cannot verify | Restore the matching parent POM with Maven |
| `Maven …: missing external parent POM shares a reactor group; full validation required` | A missing parent's group matches a reactor group or shares its dotted prefix | Make the parent POM available in the local Maven repository |
| `Maven …: external parent configures additional source roots; full validation required` | An external parent configures `build-helper-maven-plugin` to change the source inventory | No |
| `Maven …: cyclic parent POM inheritance requires full validation` | A parent chain repeats the same POM | Fix the parent chain |
| `Maven …: unresolved dependency coordinates require full validation` | A dependency `groupId` or `artifactId` uses a property DiffCI cannot resolve, such as an undefined property, a profile value, `env.*`, or the deprecated unprefixed `${version}` | Define the property in the POM chain or as `-Dname=value` in `.mvn/maven.config` |

_DiffCI resolves plain relative `<sourceDirectory>` and `<testSourceDirectory>` paths inherited from a local parent against each child module's directory (#543). A module's own declaration can also start with `${project.basedir}/` or `${basedir}/`. DiffCI reads `build-helper-maven-plugin` executions in the module's own `<build><plugins>` (#89). `add-test-source` roots (`src/it/java`) hold tests named as Surefire or Failsafe expect, and `add-source` roots hold main sources. Goals that add no directory (`parse-version`, `reserve-network-port`, ...) are ignored._

_Modules without checked-in sources: when a module holds only sources its build generates, or only bundles dependencies, a module that depends on it is linked to the modules behind it. Entries in `<dependencyManagement>` alone add no such link._

_Properties (#89): `${…}` in a dependency's `groupId` or `artifactId` resolves as Maven interpolates the module's model: `-D` entries of `.mvn/maven.config` first, then `project.groupId`/`artifactId`/`version` and `project.parent.*`, then `<properties>` from the module up its parent chain (the nearest wins). DiffCI reads cached fixed-release parents without invoking Maven. It uses the default local repository when settings are absent or readable without a `localRepository` override, or the repository set by `-Dmaven.repo.local` in `.mvn/maven.config`. The graph records whether each external parent was read or missing. A missing parent requires full validation when its group matches a reactor group or one is a dotted prefix of the other. Unresolved coordinates and unverified source roots also require full validation. Graphs that consult external parents are not cached. `-D` flags passed on CI's own command line can't be seen. Dependency versions do not affect in-repository edges._

#### Maven and Gradle together

A repository can commit a root `pom.xml` beside `settings.gradle(.kts)`. DiffCI then reads the GitHub workflows and analyzes only the build whose tests they run. The other build's files still require full validation when they change.

It needs a plain command from the repository root, such as `./mvnw -B verify` or `./gradlew build`. Everything runs in full when the workflows run both builds' tests or neither's, and when DiffCI can't rule the other build out: a script, Makefile, `package.json` or Dockerfile names it, a task or Maven phase is computed or unknown, a workflow uses an action or an outside reusable workflow DiffCI doesn't know, or another CI system's configuration names it or names neither build. Compiling or publishing with the other build (`./gradlew assemble`, `mvn deploy -DskipTests`) is fine.

### Gradle

_Experimental ([#68](https://github.com/DiffCI/core/issues/68)): the Gradle adapter maps files to the subprojects `settings.gradle(.kts)` includes and follows project dependencies declared in each build file's own `dependencies { }` block (`implementation project(':core')`, `api(project(":core"))`, `testImplementation(testFixtures(project(":core")))`, `implementation(projects.core)`, any configuration, transitively). It plans `./gradlew :a:test :b:test --continue` through the committed wrapper for the projects whose tests are selected (`:test` for the root project). A changed build file, settings file, `gradle.properties`, version catalog or wrapper requires full validation, whatever else names the file. A deleted or moved Java, Kotlin or resource file selects the tests of the project it was in and of its dependents. A recognized resource such as `application-jpa.yaml` can select tests through its owning project. An unmodeled resource such as `console-appender.xml` requires full validation. Analysis reads build files statically and trusts simple forms._

When a project applies `java-test-fixtures` as a standalone declaration in a simple leading `plugins` block, DiffCI treats `src/testFixtures/{java,kotlin}` as input to that project's tests and its dependents' tests. The test tasks still come from the usual `src/test` roots. A top-level `apply plugin: "java-test-fixtures"` counts too. `groovy`, applied either way, makes `src/{main,test}/groovy` part of the project, though a changed `.groovy` file itself still requires full validation. `src/jmh` and `src/jcstress` sources are inputs of their project, and `test` never runs them: a change to one runs that project's tests and its dependents'.

DiffCI reads a script plugin applied from a literal path in the repository, such as `apply from: "${rootDir}/publishing.gradle"`. One that only configures publishing, signing or similar tasks adds no blocker; a change to the script requires full validation. Words that can reach other projects, such as `gradle`, `rootProject` and `configure`, count only where they can: not in an import, a literal plugin id or URL, `tasks.named("docs").configure`, a configuration file such as `rootProject.file('config/checkstyle.xml')`, or a `gradle.taskGraph.whenReady` block that changes no task's files or properties (#627). A dependency whose project path is computed, such as `coreProjects.each { jacocoAggregation(project(":${it.name}")) }`, counts as a dependency on every project. `constraints` in a platform link no projects. A project without files passes its dependencies on to the projects that depend on it.

Folders that a build file's `sourceSets` block adds to a known source set are read when every statement in the block is a plain literal: `test.java.srcDirs += "src/common/java"`, `getByName("debug") { assets.srcDirs("schemas") }` or `androidTest.assets.srcDirs += files("$projectDir/schemas")`, for `java`, `kotlin`, `res`, `assets` and `resources` (#623). Each folder must lie inside the project and hold committed files. The exception is `test.resources.srcDir '../media/src/test/resources'`, another project's committed `src/main/resources` or `src/test/resources`: it counts as a dependency on that project (#627). A Java or Kotlin folder under `src/` without any counts as empty when nothing suggests that a build fills it: no `.gitignore` rule may cover it, it isn't a submodule, and no other part of a build file, script or workflow names it. Files in it then count as files of that source set.

Other custom `sourceSets` with literal directories inside the project, and JVM sources in other directories, require full validation only for changes in that project, in projects that depend on it and in projects it depends on (#544). They apply to every change when the project is the root project or has no recognised files, or when another build file names a path in its directory.

**Android** ([#586](https://github.com/DiffCI/core/issues/586), [public replay](research/2027-01-02-android-replay.md)): a project is an Android project when its own build file applies `com.android.application`, `com.android.library` or `com.android.dynamic-feature` by a literal id or a `libs.plugins` alias from `gradle/libs.versions.toml`. DiffCI then reads:

- **Source sets.** `src/debug`, `src/release`, and the build types and product flavours that the build file or a script it applies declares literally, alone or combined (`src/free`, `src/freeDebug`, `src/testFree`). A source set that no literal declaration explains requires full validation for its project.
- **Resources.** A change to `res/`, `assets/`, `resources/`, `aidl/` or `AndroidManifest.xml` in one of those source sets, including a deletion, selects the tests of its project and of the projects that depend on it.
- **Instrumented tests.** `src/androidTest` needs a device or emulator. DiffCI reports affected ones outside the unit tests (`testsOutsideFullSuite`), never as selected, skipped or covered, and plans no command for them. Keep their CI job running. Everything in a `com.android.test` project, such as a macrobenchmark, counts as instrumented tests of its `targetProjectPath`.
- **The test task.** When the GitHub workflows run a variant task such as `testDebugUnitTest` or `:app:testFreeDebugUnitTest`, DiffCI runs the same task for that project. It uses `test`, which runs every variant, when CI also runs `test`, `check` or `build`, when the variant is computed (`test${{ matrix.variant }}UnitTest`), when a build file turns variants off, or when a project has test sources that the variant task doesn't compile. Scripts that a workflow calls are not read.

Kotlin Multiplatform projects are not modelled, and DiffCI doesn't choose between instrumented tests.

A [public replay of 18 SPOT Server commit ranges](https://github.com/DiffCI/core/issues/68#issuecomment-7951733664) produced Gradle test commands for all six source-only ranges. Five of those plans selected a subset of test projects. The file counts include helper classes under `src/test`, which accounted for 11 of the 32 files in the largest plan. A [12-range SpotBugs replay](https://github.com/DiffCI/core/issues/68#issuecomment-7951441919) required full validation throughout because the build uses convention plugins and custom source sets. Both replays measured plans only. Check your own plans before relying on the adapter.

| Reason | Example change | Narrow |
| --- | --- | --- |
| `Gradle analysis found no settings.gradle or settings.gradle.kts` | A single build file with no settings file | Add a `settings.gradle(.kts)` |
| `Gradle and Maven builds in one repository require full validation` | A `pom.xml` at the root beside `settings.gradle(.kts)`, when the GitHub workflows don't plainly run the tests of only one of them | Run one build's tests from a workflow (`./mvnw verify` or `./gradlew check`) and remove the other's. See [both builds](#maven-and-gradle-together) |
| `Gradle build contains no Java or Kotlin sources` | Settings that include only resource or Groovy projects | No |
| `Gradle …: included builds require full validation` | `includeBuild("build-logic")` or `includeFlat` | No |
| `Gradle …: dynamic project layout requires full validation` | Includes built in a loop, condition or directory scan, a custom `projectDir` or `buildFileName` | List every project in plain `include(":a", ":b")` calls in the default layout |
| `Gradle …: include with a computed project name requires full validation` | `include(":$name")` or `include(modules)` | Use string literals |
| `Gradle …: unsupported project name … requires full validation` | `include("../core")` | Use a `:`-separated project path |
| `Gradle buildSrc or build-logic convention plugins require full validation` | A `buildSrc/` or `build-logic/` directory | No |
| `Gradle …: custom sourceSets require full validation` | A `sourceSets` block that isn't made only of literal additions to known source sets: a loop, a condition, a variable, a replaced default folder (`srcDirs = ["gen"]`), a new source set, or a folder without committed files. Confined to the project and the projects connected to it when every directory is a literal inside the project. Reading a source set (`from sourceSets.main.allSource`) is not custom | Add folders with string literals: `main { java.srcDir("gen") }` |
| `Gradle …: computed Android product flavours require full validation` | `productFlavors` filled by a loop or with a computed name. Confined like custom `sourceSets` | Declare each flavour with a literal name |
| `Gradle …: native code (NDK or CMake) requires full validation` | `externalNativeBuild`, a `CMakeLists.txt` or an `Android.mk` in an Android project. Confined like custom `sourceSets` | No |
| `Gradle …: a computed com.android.test targetProjectPath requires full validation` | A `com.android.test` project whose target isn't a literal project path in settings. Confined like custom `sourceSets` | Write `targetProjectPath = ":app"` |
| `Gradle …: script plugins require full validation` | `apply from:` with a computed or remote path, a relative path inside `subprojects {}` or `configure(...)`, or a script that names source sets, other projects or another script | Apply a committed script by a literal path, and keep source sets and project dependencies in build files |
| `Gradle …: a project reference outside a plain dependencies declaration requires full validation` | `project(":x")` in `subprojects {}`, `allprojects {}` or `configure(...)`, under a condition, spread over several lines, or two on one line | Declare each project dependency on its own line in the project's own top-level `dependencies { }` block |
| `Gradle …: dependency on a project settings does not include requires full validation` | `implementation(project(":missing"))` or an accessor such as `projects.missing` that matches no included project | Include the project in settings, or fix the path |
| `Gradle …: evaluationDependsOn requires full validation` | `evaluationDependsOn(":core")` | No |
| `Gradle …: JVM sources outside src/{main,test}/{java,kotlin} require full validation` | Groovy sources without the `groovy` plugin, Scala sources, a `src/integrationTest/java` root, or Java in a directory settings doesn't include. Confined to the project and the projects connected to it, except in the root project | Move the files under a default source set |

### Elixir

_In progress ([#590](https://github.com/DiffCI/core/issues/590)): the Elixir adapter detects a single Mix project (`mix.exs`), finds its ExUnit test files (`test/**/*_test.exs`), maps `defmodule` declarations (including nested and test modules), and links files by module references (`alias`, `import`, `require`, `use`, structs, and remote calls), but isn't registered yet, so Elixir repositories don't use it today. These are the reasons it will report. Elixir and Mix are never executed._

| Reason | Example change | Narrow |
| --- | --- | --- |
| `Elixir analysis found no mix.exs` | A repository without a `mix.exs` outside `deps/`, `_build/`, or `.elixir_ls/` | No |
| `Elixir Mix project outside the repository root (…) is not yet supported; full validation required` | A Mix project in a subdirectory such as `backend/mix.exs` beside a JavaScript app | Not yet: only a root `mix.exs` is handled |
| `Elixir Mix project contains no test/**/*_test.exs test files; full validation required` | A root `mix.exs` with no `test/**/*_test.exs` files | Add ExUnit tests under `test/` |
| `Elixir …: dynamic or unreadable defmodule name requires full validation` | `defmodule unquote(name) do` | Use a literal module name |
| `Elixir …: defmodule nested in an unparenthesized do: requires full validation` | `defmodule Outer, do: defmodule Inner, do: nil` | Put the body in parentheses, or use a `do … end` block |
| `Elixir …: dynamic or unreadable module reference requires full validation` | `alias unquote(mod)` or `use unquote(mod)` | Use a literal module name |
| `Elixir …: unresolved project module … requires full validation` | Reference to a module under a project namespace (such as `App.Missing`) that no file defines | Define the module or fix the name |
| `Elixir dependency analysis is not yet implemented; full validation required` | Any root Mix project until `mix test` commands and remaining fallback rules land | Not yet: later steps of #590 finish the adapter |

### Python

DiffCI recognises a Python project by a root `pyproject.toml`, `setup.py`, `setup.cfg`, `pytest.toml`, `.pytest.toml`, `pytest.ini`, `.pytest.ini`, `tox.ini` or `conftest.py`, or, when the root has no pytest configuration, a subdirectory that has one (such as `api/pytest.ini` beside a TypeScript app). A test under such a directory follows that directory's pytest settings, as pytest does when it is given the test's path. Parsing uses the `python3` on PATH, so an interpreter older than the project's `requires-python` can fail on newer syntax (`Python file could not be parsed`). A changed project file such as `pyproject.toml` or `requirements.txt` falls back under `Configuration file(s) changed`.

DiffCI also recognises Django from a `manage.py` that imports `django.core.management`, even when the only other file is `requirements.txt`. Other signals include setting `DJANGO_SETTINGS_MODULE` through `environ` in `manage.py`, `wsgi.py`, `asgi.py`, `celery.py`, `conftest.py` or `runtests.py` and active pytest-django settings such as `DJANGO_SETTINGS_MODULE` or `addopts = --ds=shop.settings` in `pytest.ini`.

Inside a detected Django project, DiffCI follows literal `ROOT_URLCONF` and Django `include("shop.urls")` targets, the containing module of a `MIDDLEWARE` class or function, and installed apps. For example, `"shop"` in `INSTALLED_APPS` reaches `shop/__init__.py`, `shop/apps.py` and `shop/models.py` or `shop/models/__init__.py` when present. `"shop.apps.ShopConfig"` names the configuration class in `shop/apps.py`. DiffCI reads literal lists and tuples, including concatenation with `+` and additions with `+=`. For `include(("shop.urls", "shop"), namespace="shop")`, only `shop.urls` names a module. DiffCI searches a nested project's own directories first and then the repository root for shared apps.

`AUTH_USER_MODEL = "accounts.User"` refers to the models of an installed app whose label is `accounts`. DiffCI uses the last part of the app name or a literal `AppConfig.label`. It leaves ambiguous labels unresolved. Lists built from names, unpacking, `append()`, `extend()`, conditional settings, dynamic URL targets and configuration classes outside `apps.py` can still hide dependencies.

To narrow the advisory list for a change to `settings.py`, declare settings that only your project reads. Give each entry the repository-relative module, the setting names and a reason in `diffci.json`. For example, a shop can declare its own feature flag.

```json
{
  "django": {
    "projectSettings": [
      {
        "module": "config/settings.py",
        "names": ["MY_FLAG"],
        "because": "Only our shop views and tests read this flag"
      }
    ]
  }
}
```

When `MY_FLAG = False` changes to `MY_FLAG = True`, DiffCI follows `settings.MY_FLAG` and `getattr(settings, "MY_FLAG", False)` through imports of `django.conf.settings`, including aliases. It also treats a `settings` argument (the pytest-django fixture) and a name imported as `from shop.conf import settings` (a possible re-export) as settings objects. It keeps tests that import the module directly. Tests and shared readers outside any known project or installed app can belong to any backend. The evidence includes the declared reason. DiffCI compares syntax at both revisions without running the module or reporting the values.

The declaration covers ownership only. A Django setting such as `LOGIN_URL` can affect the whole project even when declared. An undeclared name may be read by an installed package. Another module that imports `settings.py` and assigns uppercase names may derive further settings. In all three cases, DiffCI keeps the project's Python tests and any Python tests outside known projects. The same applies to stale declarations, missing readers, dynamic access such as `getattr(settings, name)`, computed or dependent assignments, wildcard imports, split settings packages and ambiguous modules.

For each installed app it can locate, DiffCI connects files in the app's `templates/`, `static/` and `fixtures/` directories to that app. For example, changing `shop/templates/shop/item.html` reaches tests that import `shop.views` through `shop/__init__.py`. Changes to a shared app's assets at the repository root reach the nested Django projects that install the app, even when the last file in an asset directory is deleted. The containing app directory determines ownership even when two apps use the same template name. Tests that open a fixture by its path can also be affected without importing the app.

Two known gaps in the advisory list are indirect access such as `globals()['MY_FLAG']` inside `settings.py` and a fixture opened by a helper module that the test imports. Django still requires full validation for execution.

These edges describe app ownership. DiffCI does not determine which template wins a lookup, evaluate custom loaders or resolve additional directories configured outside an app. Some pytest-django projects that previously received selective plans now require full validation. When `backend/manage.py` or a pytest-django configuration identifies a nested project, changes that reach `backend/` require full validation. An unrelated change in a sibling app can still narrow. A root project or a standalone settings declaration with no clear project boundary requires full validation across the repository.

In a Django project with a conventional `manage.py`, DiffCI also discovers `test*.py` modules such as `shop/tests.py` and `billing/tests/testTotals.py`. For the default Django runner, `plan.djangoAdvisory.groups` shows how to run the affected modules. For example, a group for `backend/shop/tests.py` has `cwd` set to `backend` and may show `python manage.py test shop.tests`. Each group records the affected `paths`, the detected Python `executable` and its `args`. Sibling projects get separate groups, even when their module names match.

These groups are advisory. DiffCI still plans the full suite, skips no tests and leaves executable commands empty. If any affected test has an unknown runner or label, the whole advisory has empty `groups` and a `refusalReason`. Any additional fallback reason beyond Django project detection also withholds the advisory, including an untraced file changed alongside Python code. The same applies when a change reaches a URL configuration, a template tag library, an `apps.py` (whose `ready()` can load signal handlers) or a module the settings name by string, such as middleware, a context processor or an authentication backend. A test can run these through Django's test client without importing them. DiffCI starts from the settings module `manage.py` names and follows settings imports to shared modules elsewhere in the repository. It withholds the advisory for a computed or missing settings module, a computed `ROOT_URLCONF`, an `include()` of a computed name or a wildcard import of settings from an installed package. Unsupported cases include a custom `TEST_RUNNER`, a replacement `management/commands/test.py`, a `load_tests` hook, pytest usage (including Poetry, Pipfile and requirements declarations), a standalone test function, a package missing `__init__.py`, a module shadowed by a package or a selection that also includes tests outside Django. DiffCI checks paths and source syntax without importing the project. A label does not prove that the module loads or that every test will run.

For a package under a custom source directory, DiffCI reads literal setuptools `package-dir` and package discovery `where` settings in `pyproject.toml` and `setup.cfg`, plus literal `setup(package_dir=...)` mappings in `setup.py`. Paths are relative to the packaging file. For example, `package-dir = { "" = "py" }` under `[tool.setuptools]` lets `import shop` reach `py/shop/__init__.py`. If an import is found under none of these directories, DiffCI looks for it in the rest of the repository: a change to any file the import could name selects the tests that reach the importer. If only the package is found and the imported module is missing from it, changes reaching that package's directory or the importer's directory require full validation. You can declare the root in pytest's `pythonpath` when the build computes it dynamically.

A changed file that only packaging files name (`pyproject.toml`, `setup.py`, `setup.cfg` or `Cargo.toml`) falls back with `Unknown changed file`: they show what goes into the package, not who uses it. A C, C++ or CUDA source built by `setup.py` selects the extension's importers only when its source list is literal and something imports the extension. With `glob(...)`, or a library loaded by path such as `torch.ops.load_library(...)`, it falls back too.

The same holds when only the file's folder is named, by a linter or coverage config or by a script no test runs. A folder counts when a test or the code it imports names it, or when a test runs the script that does.

When a change to `uv.toml`, `poetry.toml`, `pdm.toml` or `hatch.toml` already requires the full suite, DiffCI reports `Tool configuration changed: Python packaging settings`. For `.coveragerc`, it reports `Tool configuration changed: coverage settings`.

| Reason | Example change | Narrow |
| --- | --- | --- |
| `Django project detected in … requires full validation` | A change to `backend/shop/models.py` in a project with `backend/manage.py` | No |
| `Django settings change in … requires full validation (…)` | A change to `LOGIN_URL` or a setting read by a computed name | No |
| `Invalid django.projectSettings: each entry needs a repository-relative settings.py module, uppercase names and a because reason` | A declaration without `because` | Supply the module, names and reason |
| `Ambiguous Django app label … for AUTH_USER_MODEL in … requires full validation` | Two installed apps use the label `accounts` | No |
| `Python file could not be parsed (…): …` | A `.py` file with a syntax error | Fix: make the file parse |
| `Python computed import in …; full validation required` | `importlib.import_module(name)` with a name built at run time | No |
| `Unresolved relative import in …: ……` | `from .gone import x` after deleting `gone.py` | No |
| `Unresolved first-party Python import in …: …` | `import shop.generated` where `shop/generated.py` is created by a build step | No. A missing module imported inside `try` is expected when the handler catches `ImportError`, or `Exception` without raising, and no file in the repository looks like the module's source |
| `pytest configuration DiffCI cannot read: …` | `python_files` set to something other than a string or list in `pyproject.toml` | Fix: use a literal string or list |
| `pytest configuration DiffCI cannot read: …` | A `pytest.toml` or `[tool.pytest]` key that isn't a list of strings, both `[tool.pytest]` and `[tool.pytest.ini_options]` in one `pyproject.toml`, or options above the `[pytest]` table in `pytest.toml`; a quoted or dotted key, or a table header with spaces or quotes inside the brackets; or a `pytest.toml`, `.pytest.toml` or `[tool.pytest]` next to another pytest config that pytest before 9 would read instead | Fix: use a list of strings, keep one table, and put options under `[pytest]` (pytest 9 rejects all three); write bare keys and `[pytest]` / `[tool.pytest]` headers; keep a single pytest config file |
| `pytest configuration DiffCI cannot read: …/…` | The same problems in a nested project's pytest configuration, such as `api/pyproject.toml` in a repository whose root has its own; the reason names the project directory | Fix: as above, in that project's file |
| `Python unittest module … builds its suite with load_tests, which pytest does not run; full validation required` | Any change in a repository whose CI runs `python -m unittest suite`, where `suite.py` defines `load_tests` | Fix: use plain `unittest.TestCase` classes, which pytest collects |
| `Python analysis found no Python files` | Project files with every `.py` file inside a virtual environment | No |

_Reading pytest configuration the way pytest does was improved by [@sarankumar1325](https://github.com/sarankumar1325): `pytest.ini` wins even when empty, and `.pytest.ini` is read ([#314](https://github.com/DiffCI/core/pull/314)); `pyproject.toml` lists are read as TOML strings ([#315](https://github.com/DiffCI/core/pull/315)); `tox.ini` and `setup.cfg` settings are covered by tests ([#316](https://github.com/DiffCI/core/pull/316))._

### Vue

These appear only for Vue and Nuxt repositories, most of them only after `vue` is set in `diffci.json`.

| Reason | Example change | Narrow |
| --- | --- | --- |
| `Invalid Vue package/suite scope` | `"vue": { "packageRoot": "../web" }` | Fix: a package-relative path and `vitest.config.*` |
| `Nuxt implicit routes and auto-imports require a dedicated framework adapter` | Any change in a repository whose root depends on `nuxt`, or whose nested Nuxt config uses layers, a parent path or a computed path | No |
| `Nuxt implicit routes and auto-imports require a dedicated framework adapter: …` | A change that reaches a nested Nuxt app, such as an E2E test application. When the app has no tests and nothing outside it uses or names it, such as an example app, only a change inside it | No |
| `Changes outside the declared Vue package require full validation` | Edit `server/` when `vue.packageRoot` is `web` | No |
| `Vue suite configuration or shared setup dependency changed; full validation required` | Edit `web/vitest.setup.ts` | No |
| `Vue dependency crosses the declared package boundary: … -> …` | `web/` imports `../shared/x.ts` | No |
| `Vue asset or macro dependency crosses the declared package boundary` | A component loads an asset from outside `web/` | No |
| `Resolved implementation cannot be included in the scoped source inventory: …` | An import resolves to a file DiffCI cannot read: in an excluded folder, over 5 MB or past the parse budget. A file with a syntax error, such as a fixture broken on purpose, does not count: the tests that load it run on every code change, and other changes still narrow (with `vue` set it still counts) | No |
| `Unresolved Vue dependencies require full validation: …` | `import X from "@/missing.vue"` in a file some test loads. When every importer sits inside nested package directories, only changes that reach those packages fall back | No |
| `Unresolved dependencies in the declared Vue suite require full validation` | The same, with `vue` set | No |
| `Triple-slash file references in the scoped suite require full validation: …` | `/// <reference path="./globals.d.ts" />` in the suite | No |
| `Vue …: component parse failed` | A `.vue` file with invalid markup | No |
| `Vue …: custom blocks require a framework plugin` | An `<i18n>` block | No |
| `Vue …: external SFC blocks are not yet modeled` | `<script src="./x.ts">` | No |
| `Vue …: glob imports require bundler dependency expansion` | `import.meta.glob("./pages/*.vue")` | No |
| `Vue …: template compilation failed` | A template the compiler rejects | No |
| `Vue …: runtime component/directive resolution requires full validation` | A globally registered component used without an import | No |
| `Vue …: external or preprocessed template requires full validation` | `<template lang="pug">` | No |
| `Vue …: style imports or URLs require full validation` | `@import "./theme.css"` in `<style>` | No |
| `Vue scope requires a literal default Vitest configuration` | `export default defineConfig(async () => …)` | No |
| `Vue scoped config contains unmodeled configuration composition` | `mergeConfig(base, …)` in the suite's config | No |
| `Vue scoped Vitest config has an unsupported plugin or config helper` | Add a plugin other than `@vitejs/plugin-vue` | No |
| `Vue scope supports only the default Vue compiler plugin` | Pass options to `vue()` | No |
| `Vue scoped Vitest config overrides its package boundary` | Set `root` or `dir` in the suite's config | No |
| `Vue scoped setup paths must be literal package-local files` | `setupFiles: [process.env.SETUP]` | No |
| `Vue scoped setup path escapes or is missing from the package` | `setupFiles: ["../setup.ts"]` | No |
| `Vue typecheck configuration must be literal` | `typecheck: options` | No |
| `Vue typecheck configuration is not fully modeled` | Set `typecheck.checker` | No |
| `Vue typecheck enabled flag must be literal` | `typecheck: { enabled: isCI }` | No |
| `Custom Vue type-test discovery requires full validation` | Set `typecheck.include` | No |
| `Enabled Vue type checking has no discovered type suites` | `typecheck: { enabled: true }` with no `*.test-d.ts` files | No |

### Path-baseline comparison

Core's path-rule baseline planners (`src/planner/path-baseline.ts` and `src/research/baseline/`) are used to compare DiffCI against simple path rules. Their reasons describe that comparison, not DiffCI's own plan.

| Reason | Example change | Narrow |
| --- | --- | --- |
| `config/dependency change triggers full fallback` | Edit `package.json` | No |
| `workflow change triggers full fallback` | Edit `.github/workflows/ci.yml` | No |
| `database change triggers full fallback` | Add a migration | No |
| `infrastructure change triggers full fallback` | Edit a `Dockerfile` | No |
| `unscopable changed paths` | Edit a file at the repository root | No |
| `scoping produced an empty selection` | Edit `src/x/a.ts` when no test lives under `src/x` | No |
| `config/dependency/workflow/infrastructure/database change triggers full fallback` | Any of the above (research baseline) | No |
| `no matching path rules` | A change no path rule covers (research baseline) | No |

`npm test` checks that every reason in `src/` is listed here (`node scripts/fallback-reasons.mjs` prints them).

For supported languages and setup limits, see [What is included](../README.md#what-is-included). For the published CLI and source boundary, see [the release boundary](release-boundary.md#published-cli-source-archive).

### Rust adapter safety

Maintainer: [@FredApps](https://github.com/FredApps).

Rust support is experimental. Cargo workspaces and single crates support conservative crate-level selection. Commands require verified evidence for plain `cargo test`, or for plain `cargo nextest run` (with `cargo test --doc` for the doctests nextest does not run; nextest installed by `taiki-e/install-action` with `tool: nextest` or `cargo install cargo-nextest`); wrappers and unmodeled execution contexts remain advisory. Toolchain and cache actions (`dtolnay/rust-toolchain`, `actions-rust-lang/setup-rust-toolchain`, `Swatinem/rust-cache`, `actions/cache`), `rustup` steps (also chained with `&&`, with toolchain names from a matrix of plain words), `cargo build`/`check`/`clippy`/`fmt`/`doc` steps, `RUSTFLAGS`/`RUSTDOCFLAGS` set only to `-Dwarnings`, and `CARGO_TERM_*` settings count as ordinary CI. `cargo test --workspace` (or `--all`) counts as plain `cargo test` only when plain `cargo test` already tests every member: a single crate, or a virtual workspace without `default-members`. Metadata unions all features and target-platform dependencies, including dev-dependencies. Feature-conditional source stays crate-granular. A target with `required-features` keeps its package whole in a selected command (`-p name`, never `--test name`), so Cargo runs or skips it exactly as the full `cargo test` does. Locked registry and Git dependencies, including their build scripts and procedural macros, do not block selection: a root `Cargo.lock` change selects the local crates whose resolved dependency closure changed, their dependents, and Rust code that names `Cargo.lock`. A root `Cargo.toml` edit that only moves dependency pins (`rev`, `tag`, `branch` or `version` in `[workspace.dependencies]` or `[patch.*]`) is handled the same way; any other root manifest edit, a lockfile format change or a nested `Cargo.lock` keeps the full suite. A workspace crate with a build script, code that runs Cargo or rustc, or code that climbs out of its crate directory (`.parent()`, `.ancestors()`, `PathBuf::pop` or a formatted `..` path) is treated as depending on every workspace crate, so it runs for any Rust change while other crates still narrow. Looking for files beside the running program (`current_exe()`, then `../Resources`) is not such a climb while it stays within two directories of the program, inside Cargo's target directory. A literal path in Rust code that reaches another crate becomes a dependency on that crate. A local path package inside the repository that is not a workspace member (an excluded or vendored crate) is an unmodelled boundary: a change to it keeps the full suite, dependencies through it are followed, and a member that reaches one whose code could read other crates' files (a build script, path literals, includes, climbing out of its directory, running Cargo) depends on every workspace crate. Whether or not a member reaches it, such a package's build scripts and code that reads documentation make documentation changes keep the full suite, and code that runs other programs counts as Rust code that starts external programs. A local path package outside the repository keeps the repository-wide fallback. Only the crates plain `cargo test` covers (the root package, `default-members`, or every member of a virtual workspace) are test targets; other members stay sources whose changes reach their tested dependents. In a Cargo-only repository, a Python helper script or a C/C++ source is confined to the crate that contains it (or its top-level directory outside every crate): a change that reaches that crate keeps the full suite, and other changes still narrow. In a virtual workspace, a changed file outside every Cargo package (a packaging or release script, its data) is never built or run by Cargo: it selects the Rust sources whose string literals name it (by path, a directory above it, its file name, or its top-level directory) and their dependents, or no Rust tests when nothing names it. Files in hidden top-level directories (`.github`, `.cargo`, `.config`), deleted files, and every such file while a workspace build script declares no inputs keep the full suite. JavaScript, Go, Java and other files that another engine could test, Python test files, files in a root package, and any repository whose Rust code starts external programs (other than Cargo, rustc or the package's own binaries) keep the repository-wide fallback. When dependency declarations request features, Cargo resolves features for each tested crate alone and with its dependents (`cargo tree`), and a selected command must give every package the features the full `cargo test` gives it. When the selected crates alone would build a shared dependency with fewer features, the command adds the tested crates of the smallest set Cargo resolved with the full run's features (it runs more tests than selected, and fewer than the full run); without such a set the plan stays advisory.

| Reason | Meaning / next step |
| --- | --- |
| `Rust support requires a Cargo workspace or crate at the repository root`<br>`Ambiguous Cargo workspace package names require full validation`<br>`Rust package … has an unavailable or external manifest`<br>`Rust file has no verified Cargo package: …`<br>`Rust target …/… has an unavailable, external or differently owned source`<br>`Unsupported Cargo target kind: …/…`<br>`Multiple Cargo test targets share a source path: …`<br>`Cargo metadata found no supported test targets`<br>`Invalid or incomplete Cargo metadata requires full validation`<br>`Rust support requires a root Cargo.toml`<br>`Cargo metadata unavailable: install Rust and repository dependencies; offline, locked metadata must succeed` | Cargo ownership or dependency evidence is incomplete; retain the full suite. Check the root manifest, target paths and offline metadata. |
| `Rust code without a root Cargo.toml is not modelled; a change that reaches … requires full validation` | A repository in another language with crates or a Cargo workspace only in subdirectories (such as `desktop/desk/Cargo.toml` or `rust/Cargo.toml`) or stray `.rs` files in subdirectories and no root `Cargo.toml`. Each top-most Cargo root is confined to its directory, plus the directories its manifests and Rust code name outside it (path dependencies, `include_str!`, build-script paths); a stray `.rs` file outside every Cargo root is confined to its own directory, plus any directories it names outside it via `..` paths. A change inside them, a change the dependency graph connects to them (code importing a binding package in the crate), a build file outside that names the crate directory (a `package.json` script, `setup.py`, Makefile) or Cargo configuration or a toolchain file in a parent directory falls back; other changes are planned as if the repository had no Rust. A stray `.rs` file at the repository root or under `.github/` keeps `Rust support requires a root Cargo.toml` for the whole repository. |
| `Cargo manifests outside workspace membership require full validation: …`<br>`Cargo packages share a manifest; ownership is ambiguous` | Cargo package ownership is incomplete or ambiguous; retain the full suite. |
| `Custom Cargo configuration requires full validation`<br>`Cargo dependency resolution is missing or incomplete; full validation required`<br>`Local Cargo path dependencies outside the workspace require full validation: …`<br>`Rust computed includes or path attributes require full validation: …`<br>`Rust include outside its crate or unavailable requires full validation: …`<br>`Custom Cargo configuration or compiler environment requires full validation`<br>`Mixed Rust/language repositories require explicit cross-language dependencies; full validation required`<br>`Rust runtime inputs outside crate metadata or workspace configuration require full validation: …`<br>`Rust include code with a non-Rust extension requires full validation: …`<br>`Cargo target with a non-Rust extension requires full validation: …`<br>`Cargo feature resolution is unavailable; full validation required`<br>`Cargo metadata without default workspace members requires full validation; use Cargo 1.71 or later`<br>`Incomplete Rust source inventory or symlinked inputs require full validation` | Cargo ownership, build context or dependency evidence is incomplete; retain the full suite. |
| `Cargo package … has no unambiguous package specification; full validation required` | A dependency has the same name and version as a workspace member, so `cargo test -p` can't tell them apart; retain the full suite. A member that only shares its name is passed to Cargo as `name@version`. |

### Zig

A Zig package with `build.zig` at the repository root is read statically; DiffCI never runs `zig`. The selection unit is a test compilation (`b.addTest`) that a declared step runs, never a single `test` block. A change selects the test compilations whose root module reaches the changed file through literal `@import("file.zig")`, named modules wired with `b.addModule`, `b.createModule`, `.imports` or `addImport`, and `@embedFile`. Each selected test runs through `zig build <step>` when a step runs only that test, through `zig test <root file>` when its module imports no named modules, or else through the smallest declared step that runs it. Local `.path` dependencies in `build.zig.zon` are read the same way and their own tests run with `zig build --build-file <dir>/build.zig <step>`; `.url` dependencies are external.

`build.zig` is code, so only literal statements are read: `b.standardTargetOptions(.{})`, `b.standardOptimizeOption(.{})`, `b.addModule`, `b.createModule`, `b.addTest`, `b.addExecutable` and the library variants, `addImport`, `b.addRunArtifact`, `b.installArtifact`, `b.step`, `dependOn`, `b.dependency(...).module(...)` and the `if (b.args) |args| run.addArgs(args)` boilerplate. A change to `build.zig`, `build.zig.zon` or `.zigversion` is a configuration change and runs the full suite.

| Reason | Meaning / next step |
| --- | --- |
| `Zig build is not statically readable; full validation required: …` | `build.zig` (or a local dependency's) has a statement DiffCI does not read: a loop or condition, a helper function, an assignment such as `t.filters = ...`, C sources or system libraries, build options, a computed path or an unknown call. The detail after the colon names it. Retain the full suite. |
| `Zig …: @import("…") names no module its build declares; full validation required`<br>`Zig …: @import("…") names no file in the repository; full validation required`<br>`Zig …: @embedFile("…") names no file in the repository; full validation required`<br>`Zig …: an @import or @embedFile without a literal path requires full validation`<br>`Zig … could not be read; full validation required`<br>`Zig analysis found no module sources in build.zig; full validation required` | A module's import graph is incomplete, for example `@import("build_options")` from `b.addOptions`. Retain the full suite. |
| `Zig runtime inputs outside the build.zig module graph require full validation: …` | A changed file that is neither a Zig source of a declared module nor a file one embeds or imports, and not documentation. A Zig test can open any file at run time. |
| `Mixed Zig/language repositories require explicit cross-language dependencies; full validation required` | A root Zig package beside JavaScript, TypeScript, Python, Go, Rust, Java or C# code. |
| `Zig packages without a root build.zig are not modelled; a change that reaches one requires full validation` | A repository in another language with a Zig package in a subdirectory, such as `native/build.zig`. Each top-most package is confined to its directory: a change that reaches it falls back, and other changes are planned as if the repository had no Zig. |
| `Zig package outside the root build's local dependencies is not modelled; a change that reaches it requires full validation` | A `build.zig` below the root package that is not one of its `.path` dependencies, such as an example. A change that reaches its directory falls back. |

### Deno

A repository with a root `deno.json` or `deno.jsonc` and no root `package.json` is analysed as a Deno project, without a `tsconfig.json`. DiffCI reads the files statically: it never runs Deno and never downloads a remote module.

**Tests** are the files `deno test` collects: `*_test`, `*.test` and `test` with a JavaScript or TypeScript extension, and every script below `__tests__/`. Literal `test.include`, `test.exclude` and top-level `exclude` entries are honoured, including globs and a later `!` entry. Files the test task names replace `test.include`, and its `--ignore` replaces the excludes, as in Deno.

**Imports** resolve through `imports` and `scopes` in `deno.json`, an `importMap` file, and the names and `exports` of `workspace` members. A member's own `imports` win inside it. `jsr:`, `npm:`, `node:` and `https:` are external. Type-only imports count, because `deno test` type-checks. So do `@deno-types`, `<reference types>`, `import.meta.resolve("…")`, workers and programs started with `Deno.Command`.

**The command** is the repository's own `test` task with the selected files in place of its paths. With `"test": "deno test --allow-read --parallel"`, DiffCI runs `deno test --allow-read --parallel src/a_test.ts`. The full suite is `deno task test`.

| Reason | Meaning / next step |
| --- | --- |
| `Deno test task: …; full validation required` | There is no `test` task, so the permissions are unknown, or it cannot be narrowed: it uses `--doc`, `--shard`, `--changed`, `--coverage-threshold`, `--config`, shell syntax such as `&&`, `dependencies`, or a flag DiffCI does not know. Keep `test` a plain `deno test` with the permissions CI uses and put the rest in another task. |
| `Deno … changed: …; full validation required` | A `deno.json`, `deno.jsonc`, import map or `deno.lock` changed. These decide how every module resolves. A change of only `version` in `deno.json` selects the tests that read the file instead, unless the code, an import map or `deno.lock` imports the package through `jsr:`, which depends on the version. |
| `Deno setting … could not be read; full validation required`<br>`Deno setting … is deprecated and not read; full validation required`<br>`The import map … named by … could not be read; full validation required` | A test pattern that is not a literal path in the repository, `test.files`, or an import map at a URL or with a syntax error. |
| `The workspace members in … could not be read; full validation required`<br>`Workspace member … has no Deno configuration DiffCI can find; full validation required`<br>`The linked package … in … could not be read; full validation required` | A `workspace`, `links` or `patch` entry names a directory DiffCI cannot read. |
| `…, which every test loads, could not be resolved from …; full validation required` | A `--preload` module or a local `compilerOptions.types` file is missing. |
| `The repository has both package.json and deno.json with Deno tests, and a file can belong to either runner; full validation required` | Mixed Deno and Node repositories are not split yet. A `deno.json` that declares no tests, for publishing to JSR or formatting, does not cause this. |
| `… makes … a Node package inside a Deno project, and a file can belong to either runner; full validation required`<br>`… is a separate Deno configuration outside the root workspace; full validation required` | Only changes that reach that directory fall back. |

An import DiffCI cannot resolve runs the full suite for a change that reaches it. The tests behind a computed `import(name)`, or a `Deno.Command` whose program is computed, run for every code change. A file a test reads at run time through a computed path is not seen.

A workflow that installs Deno and then only formats, lints, type-checks or publishes needs no tests. One that runs `deno test`, `deno task` or any other code runs the full suite when its job changes.

[The public replay](research/2027-01-01-deno-oak-replay.md) checks the selection against Deno's own module graph in four repositories.

### Blood

Support for [Blood](https://github.com/anomalyco/blood) is experimental: the language is pre-alpha and changes often. DiffCI reads a root `workspace.blood` or `package.blood` statically and never runs `blood`. The selection unit is a package. Blood has no import statements, so a change to a source file selects the tests of the package that owns it and of every package that depends on it through `deps`, directly or not. `test_deps` count for the tests of the package that declares them only, and a change to a test file (`*_tests.blood`, `*_test.blood`, `*_spec.blood`, `tests.blood`, `tests/`) stays in its package. Both `test "…"` and `prop "…"` count as tests, and sources can use either extension the compiler accepts, `.blood` or `.🩸`. The selected packages run in one command, `blood test pkg/csv/ apps/report/`; a selected root package runs a bare `blood test`.

**Pin the compiler.** Compilers before 0.0.26 accept a reference to a package the manifest doesn't declare, so the manifests don't show every dependency. DiffCI selects only when the root manifest pins 0.0.26 or newer: run `blood toolchain use X.Y.Z`, which writes `toolchain: "X.Y.Z"`. If CI sets `BLOOD_TOOLCHAIN` to an older version, DiffCI can't see it.

A change to any `package.blood`, the root `workspace.blood` or `package.lock` is a configuration change and runs the full suite.

| Reason | Meaning / next step |
| --- | --- |
| `Blood … must pin compiler … or newer (found …), because older ones accept references to undeclared packages; full validation required` | The root manifest has no `toolchain`, or one older than 0.0.26. Pin 0.0.26 or newer with `blood toolchain use X.Y.Z`. |
| `Blood … could not be read: …; full validation required` | A manifest has syntax or a value DiffCI doesn't read, a member without a `package.blood`, or a `src` outside its package. The detail after the colon names it. Retain the full suite. |
| `Blood …: dependency … names no package in the workspace; full validation required`<br>`Blood package name … is declared by … and …; full validation required`<br>`Blood analysis found no sources in the workspace's packages; full validation required` | The package graph is incomplete. Retain the full suite. |
| `Blood runtime inputs outside the workspace's package sources require full validation: …` | A changed file that no package compiles (data, C sources, an `unloaded` file, a deleted source) and that isn't documentation. A Blood test can open any file at run time. |
| `Mixed Blood/language repositories require explicit cross-language dependencies; full validation required` | A root Blood workspace beside JavaScript, TypeScript, Python, Go, Rust, Java, C# or Zig code. |
| `Blood packages without a root workspace.blood or package.blood are not modelled; a change that reaches one requires full validation`<br>`Blood package outside the root workspace is not modelled; a change that reaches it requires full validation` | A Blood package in a repository of another language, or one the workspace doesn't list, such as an example. A change that reaches its directory falls back; other changes are planned without it. |

A test that opens a `.blood` source of another package is followed when it names the path in a plain string. A path computed at run time isn't seen.

### No runnable command

Sometimes DiffCI selects tests but can't write a command that runs only those tests. Then `check` prints `no command: <reason>`, the job summary prints `No runnable command: <reason>`, and Core's plan reports `commandSynthesis.status: "UNAVAILABLE"` with the reason. The selection is still reported. Run the repository's full test command for that change. `…` stands for a path.

| Reason | Example cause | What to do |
| --- | --- | --- |
| `Workspace routing requires non-overlapping declared npm or pnpm packages` | A Yarn or Bun workspace, or one workspace package nested inside another | Run the full suite |
| `A selected test has no verified workspace owner` | A test file inside a workspace package that the package's test discovery doesn't list | Run the full suite. Check the package's test config includes the file |
| `A selected root test has no runner` | A test outside every workspace package that the root suite doesn't claim | Run the full suite |
| `Workspace test scripts require a single declared Vitest phase without lifecycle hooks or discovery blind spots` | A package `test` script like `lint && vitest run` or `vitest --coverage`, a `pretest`/`posttest` script, or a runner other than Vitest. Calls to the package's other scripts are followed, so `pnpm test:node && pnpm test:edge` is understood when both only run Vitest. A package that also declares another runner, such as Playwright, is understood when every Vitest run in its `test` script names a configuration (`--config`) whose `include` DiffCI can read. A package like this does not cause the refusal when the root `test` script plainly runs every package (`pnpm -r test`, `turbo test`): its own `test` script then runs in full, or not at all when the root leaves it out (`--filter=!e2e`) | Run the full suite, or make the package's `test` script run only Vitest |
| `The selected tests of … cannot be given to node --test` | A package without a `test` script runs these tests with `node --test` in another script, and their paths are too long for one command or hold characters that `node --test` reads as a pattern | Run the full suite, or shorten the test paths |
| `A workspace test script names a Vitest configuration DiffCI did not discover` | `vitest run --config vitest.e2e.config.ts` where that file is missing or has no `include` | Run the full suite. Check the config file path |
| `A workspace test script runs several Vitest configurations, one of which DiffCI did not discover` | `vitest run && vitest run --config vitest.edge.config.ts` in a package with no `vitest.config.*` or `vite.config.*` for the first command | Run the full suite, or name a configuration in each command |
| `Vitest projects must be statically declared inline in one configuration` | `test.projects` built from a variable or spread, a path in it that cannot be resolved or read, or projects spread over several configs. Paths and globs such as `packages/*` are read | Run the full suite, or list the projects inline in one config |
| `Vitest configurations beside projects require completely understood test includes` | A Vitest configuration beside `test.projects` has a dynamic or unreadable `include` | Run the full suite, or make every configuration's test `include` literal |
| `Jest project could not be statically read; full validation required` | A directory or config file that Jest `projects` names uses a preset, a spread or computed settings. Only changes that reach its directory are affected | Run the full suite, or write that project's `testMatch` as literal globs |
| `Vitest project could not be statically read; full validation required` | The configuration of a project named by path cannot be read (only changes that reach its directory are affected), or a local `project()` helper does not plainly merge its literal name, directory and config arguments into the returned Vitest project, or conditionally changes its test directory or include globs | Run the full suite for that project, or use a literal `mergeConfig({ test: { name, dir } }, config)` helper shape |
| `Workspace test path exceeds the safe command length` | A single test path over 3000 characters | Run the full suite |
| `No workspace runtime suite can be safely narrowed; full validation is required` | Every selected suite is non-isolated or only type tests remain | Run the full suite |
| `Scoped Vitest execution requires pnpm and verified package test paths` | A Vue-scoped package with npm or Yarn, or a selected file its suite doesn't list | Run the full suite |
| `Python test files require pytest discovery by the Python adapter` | A selected `.py` file that pytest discovery didn't report | Run the full suite. Check pytest collects the file |
| `Go test files require verified package metadata` | A selected `_test.go` file with no package from `go list` | Run the full suite |
| `Invalid Go package target` | A Go package path outside the module or containing `..` | Run the full suite |
| `Go test files require verified module ownership` | A selected test lacks valid independent-module ownership | Run the full suite |
| `Go test files require verified build tag set metadata` | A selected test has no recorded tag set under declared `go.tags`, as in a profile cached before the declaration | Run the full suite, or re-analyse |
| `Go package target lies outside its owning module` | The recorded package target disagrees with the selected test's module | Run the full suite |
| `Zig test roots require a statically read build.zig step` | A selected `.zig` test root with no step recorded by the Zig adapter | Run the full suite |
| `… has no test task DiffCI can repeat for selected files` | A Deno project whose `test` task is missing or not a plain `deno test` | Run the full suite |
| `Selected files are not tests deno test collects` | A selected file is outside the Deno project's test patterns | Run the full suite |
| `deno test cannot be given … literally` | A test path contains `*` or `?`, or starts with `-` | Run the full suite |
| `Blood test files require verified package metadata` | A selected `.blood` test file with no package recorded by the Blood adapter | Run the full suite |
| `Invalid Blood package directory` | A recorded package directory that starts with `-` or contains `..` | Run the full suite |
| `Invalid Zig test target` | A recorded Zig step, package or file that starts with `-` or contains `..` | Run the full suite |
| `Maven test files require verified reactor module metadata` | A selected `.java`/`.kt` test with no reactor module | Run the full suite |
| `Mixed Maven/JavaScript selective execution requires separate CI jobs` | Selected Java tests and JavaScript tests in one change | Run each toolchain's tests in its own job, or run the full suite |
| `Invalid Maven reactor module target` | A module path that is absolute or contains `..` | Run the full suite |
| `Gradle test files require verified subproject metadata` | Selected `.java`/`.kt` tests where only some have a Gradle project recorded by the Gradle adapter | Run the full suite |
| `Mixed Gradle/JavaScript selective execution requires separate CI jobs` | Selected Gradle tests and JavaScript tests in one change | Run each toolchain's tests in its own job, or run the full suite |
| `Gradle test commands require the Gradle wrapper (gradlew) at the repository root` | A Gradle build without a committed `gradlew` | Commit the wrapper (`gradle wrapper`), or run the full suite |
| `Android instrumented tests need a device or emulator; run their connected task, such as connectedDebugAndroidTest` | A selection that holds files from `src/androidTest` | Run that task on a device or emulator |
| `Invalid Gradle test task` | A recorded Gradle test task that isn't a plain `test…` name | Run the full suite |
| `Invalid Gradle project target` | A recorded project path that isn't `:` or `:name(:name)*` | Run the full suite |
| `Non-isolated or ambiguous Vitest isolation requires full validation` | `test: { isolate: false }`, `poolOptions.threads.isolate: false`, or an `isolate` value that isn't the literal `true` | Run the full suite. Test files share state, so a subset isn't safe |
| `Selected test has no declared Vitest project` | A selected file that no inline Vitest project includes | Run the full suite, or add the file's glob to a project |
| `Vitest project selection exceeds the safe command length` | A single test path over 3000 characters in a project | Run the full suite |
| `Repository declares no recognised test framework; DiffCI cannot construct a command that would run a subset of its tests` | No test framework dependency and no test runner config | Run the full suite |
| `No framework claims the remaining selected tests` | Tests that no config includes, and no framework to fall back to | Run the full suite |
| `Selected tests are outside the default runner configuration` | A selected file that the default config excludes or doesn't include | Run the full suite. Check the config's `include` and `exclude` |
| `The runner reads test paths as patterns and cannot be given … literally` | A test path with glob or regex characters, such as `[id].test.ts`, for a runner that reads paths as patterns | Run the full suite |
| `The test script runs ng test in a way DiffCI cannot repeat for selected files` | An Angular `test` script with a quoted value, an environment assignment or its own `--include` (`cross-env TZ=UTC ng test`) | Run the full suite, or make the script a plain `ng test` with its options |
| `Angular project … runs its tests with …, which DiffCI cannot narrow` | A `test` target in `angular.json` with a builder other than Angular's Vitest or Karma builder (`@angular-builders/jest:run`) | Run the full suite |
| `The Angular workspace in … is not at the repository root, where DiffCI runs its commands` | `web/angular.json` | Run the full suite |
| `Angular project … has no source root or name DiffCI can use` | A project in `angular.json` without `sourceRoot` | Run the full suite, or add `sourceRoot` |
| `The test target of Angular project … may not run …` | A selected test that the target's `include` or `exclude` leaves out | Run the full suite |
| `ng test reads --include as a pattern and cannot be given … literally` | An Angular test path with glob characters, such as `[id].spec.ts` | Run the full suite, or rename the file |
| `Mixed Rust selective execution requires separate CI jobs` | A change selects Rust test targets and tests in another language together | Run the full suite, or run each language's tests in its own CI job |
| `Rust tests require verified plain cargo test invocation evidence` | CI runs `cargo nextest` with a profile, filterset, partition or archive, a wrapper script or `cargo test` with flags, or no workflow or `package.json` shows how tests run | Run the full suite. See [Rust adapter safety](#rust-adapter-safety) for the steps DiffCI can reproduce |
| `Rust test wrappers, scripts and Cargo options require full validation` | A `package.json` script such as `cargo test --all-features` or a `pretest` step around `cargo test` | Run the full suite, or make the `test` script a plain `cargo test` |
| `Rust tests require verified Cargo package and target metadata` | A selected Rust file that Cargo metadata doesn't report as a test target, for example in a profile cached before Rust support | Run the full suite. Re-run the analysis with Cargo installed |
| `Invalid Cargo package or test target` | A package or target name that isn't a plain Cargo name, or a target kind other than lib, bin, test, bench or example | Run the full suite |
| `Rust tests require verified Cargo feature resolution` | A profile without Cargo's feature resolution, for example one cached by an older DiffCI | Run the full suite. Re-run the analysis with Cargo installed |
| `Selected Cargo crates would build … with different features than the full cargo test; full validation required` | Testing a crate without the dependent that turns on one of its features, so `cargo test -p` would build it differently. `…` is a package | Run the full suite |

`npm test` checks that every literal reason in `src/planner/test-command.ts` and `src/planner/rust-command.ts` is listed here (`node scripts/fallback-reasons.mjs --no-command` prints them).

_Documented by [@sarankumar1325](https://github.com/sarankumar1325) in [#150](https://github.com/DiffCI/core/pull/150); the isolation refusal is covered for a root Vitest config by his tests in [#149](https://github.com/DiffCI/core/pull/149)._
