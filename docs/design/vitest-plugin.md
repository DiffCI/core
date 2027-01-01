# Design: a Vitest plugin that runs only the affected tests

Status: accepted (2026-12-22) on #331. The first slice is written: the Core pieces and the plugin package
(`packages/diffci-vitest`) are marked **Done**. Version 0.1.0 is on npm since 2027-01-01. The Vitest facts below were checked against
vitest.dev on 2026-12-22, when Vitest 5.1.2 was current. A point the docs don't settle is marked **unconfirmed**.

## Goal

```sh
npm i -D @diffci.com/vitest
DIFFCI_AFFECTED=1 vitest run       # or: diffciAffected({ enabled: true }) in vitest.config.ts
```

A Vitest user runs only the test files DiffCI's graph selects for a change, without the DiffCI CLI, an
account, a CI step or anything sent off the machine. Without the opt-in, Vitest behaves exactly as before.

## 1. Integration point

### What Vitest already provides

- `vitest --changed [since]` asks Git for changed files: uncommitted changes, or the diff against a commit or
  branch. It runs every test whose import graph reaches one of them.
- `vitest related <files>` does the same for an explicit list of source files. It follows static imports only
  and explicitly not `import(path)` with a computed path.
- Both rerun a whole project when its setup files, environment, `.env` files or config change. They rerun
  everything when the root config or `package.json` changes, plus anything listed in `forceRerunTriggers`.
- How `--changed` handles dynamic imports is **unconfirmed**; the docs say only that the graph is followed
  "directly or through other modules".

### What this plugin adds

The plugin does not replace these flags. It is for teams that want the same selection locally that DiffCI
gives them in CI, with the same reasons. Concretely, it adds:

1. **Non-module inputs Vitest never sees in a test's import graph.** DiffCI's graph also covers:
   - fixtures read by path (`readFileSync("fixtures/x.json")`, `new URL("./x", import.meta.url)`);
   - `vi.mock` targets that the test never imports;
   - tsconfig `paths` and workspace package `exports`;
   - Vue and Svelte scope.
2. **Lockfile and workflow edits fall back to the full run**, instead of being ignored. These are the edits
   Vitest's list doesn't catch.
3. **Readable reasons.** Each selected test gets a reason, and a full run gets the fallback reason, in the
   same words as `diffci plan` and the receipt.
4. **The same answer as CI.** The selection comes from DiffCI's planner, so a local run and the CI plan agree
   on the same change.

### Mechanism: the `configureVitest` hook

The plugin uses the `configureVitest` plugin hook, available since Vitest 3.1.

- **Why not a wrapper command:** it would be a second CLI, which the issue rules out.
- **Why not a custom flag:** Vitest documents no way for a plugin to add a CLI flag. Opt-in is therefore a
  plugin option or an environment variable.

The hook:

1. Returns early unless the plugin is enabled. This keeps "leave Vitest alone otherwise".
2. Computes the plan for the change (section 2).
3. On a selective plan, narrows the run to the selected files. **Done:** the plugin wraps each project's
   public `TestProject.globTestFiles()` (Vitest 3.1 and later), which every run uses to find test files, and
   drops the files the plan names as skipped. Reporters, coverage, sharding and project handling stay Vitest's.
   Tests prove it on 4.1.12 and 5.1.2. The two routes considered first:
   - **Narrow the run directly** (`vitest.globTestSpecifications` plus `runTestSpecifications`, or
     `runTestFiles` from Vitest 4.1). This is documented for one-off runs but drives the run itself.
   - **Set `vitest.config` filters before globbing.** This is preferred, because Vitest keeps its own
     reporters, coverage and project handling. It is **unconfirmed** that the resolved config can be narrowed
     this way. The first slice must prove it with a test against the minimum supported Vitest version. If it
     can't be proved, fall back to passing the selected file list as CLI filters through the programmatic
     API (`startVitest(filters)`), which keeps reporters and coverage.
4. On a full plan, changes nothing and prints the reason.
5. Watch mode is out of scope for the first slice. When enabled in watch mode, the plugin prints that it is
   inactive and changes nothing.

**Minimum versions:** Vitest 4.1.12 and 5.0.3, the first releases of each line with the fixes for GHSA-82fw-gwwq-j7x9 and
GHSA-qxg6-89mg-rqv8, which Vitest 3 never got (`configureVitest` itself needs 3.1). Node 22.12, Vitest 5's floor, already within Core's
own range.

## 2. Dependencies on Core

The plugin imports `@diffci.com/core`, which is MIT. It does not import the CLI. The CLI's local path
(`working-tree.ts`) builds a plan like this:

1. Snapshot the working tree as an unreachable commit.
2. Analyse the range.
3. Run `ImpactAnalyzer`.
4. Run `DefaultCIPlanner`.

**Already exported** from `src/index.ts`:

- `analyzeGitDelta`
- `buildDependencyGraph`
- `ImpactAnalyzer`
- `DefaultCIPlanner`
- `createTaskRegistry`
- `explain`
- `GraphCache`
- the `ExecutionPlan` type

**Missing:**

- **A working-tree entry point.** `analyzeCheckout` requires a clean checkout at `--head`. A local Vitest
  run needs uncommitted changes. The snapshot code lives in the CLI. The proposal is to move it into Core
  as `analyzeWorkingTree({ repoPath, base })`, with the CLI importing it from there so there is one
  implementation. **Done in Core:** `analyzeWorkingTree({ repoPath, base?, testSelection? })` and
  `src/git/working-tree.ts`. The CLI still uses its own copy, because it gets Core from a pinned commit; it switches
  to Core's at its next pin bump. Until then a test keeps the two copies identical.
- **A test-selection override.** When a gating script already uses `vitest --changed` or `vitest related`,
  Core delegates test selection to the repository (`nativeTestSelection`) and selects nothing itself. The
  plugin is an explicit opt-in, so it asks Core for its own selection with `testSelection: "diffci"`, which
  the repository config already supports. That must be accepted as an option, not only read from
  `diffci.json`. **Done:** `CIPlannerInput.testSelection: "diffci"`. It changes the plan only, never the
  graph, so cached graphs stay valid.
- **Per-test reasons as data.** `explain()` returns text. The plugin needs, for each selected path, the edge
  that reached it. `impact.affectedTests[]` already carries `reasons` and `evidence` (`TestImpact` in
  `src/repo/impact-types.ts`); `TestImpact` and `ImpactReason` only need to be exported from the package
  root. **Done:** they are, with `ImpactEvidence` and `CIPlannerInput`.

## 3. Package layout and release

- **Location:** `packages/diffci-vitest/`, published as `@diffci.com/vitest`.
- **Release files:** every file is listed in `release-files.json`, as for `packages/diffci-cli`.
- **Dependencies:**
  - a `peerDependency` on `vitest ^4.1.12 || ^5.0.3`;
  - a regular dependency on `@diffci.com/core`. Core is not published to npm, so, as in the CLI, it is pinned
    to a Core commit and bundled into the package (`bundleDependencies`).
- **Versioning:** the package's own semver. It starts at 0.x while Vitest's advanced API is still marked
  experimental.
- **Publishing:** npm trusted publishing (OIDC) from a tagged workflow, like the CLI. There is no npm token
  in the repository.

## 4. Multi-project setups

- **One plan for the whole repository.** The plugin computes the plan once, against the Git root. Each
  project's own `globTestFiles()` result is filtered against it, so a file stays in the project Vitest put it in. Vitest's `projects`, and the deprecated
  `workspace` setting (deprecated since 3.2), become a list of `TestProject` objects.
- **Hook calls.** With a plugin in the root config only, Vitest 5 still narrows each inline project (tested).
  The plugin memoizes the plan per process and wraps each project once, so however often the hook runs is
  safe.
- **A project with no selected tests runs none.** This is the same as `--project` filtering. A run that
  narrows to no files passes (`passWithNoTests`), as `vitest --changed` does.
- **Monorepos with Vitest per package**, for example `pnpm -r test`:
  - each package's Vitest process computes the same repository-wide plan. The first slice builds the graph
    in each process; sharing it through `GraphCache` on disk is later work;
  - each process keeps only its own files.
- **Any doubt runs every project.** A config Core cannot read, such as a computed `include` or a project
  defined in code, is already a precise fallback reason in Core's test discovery (`src/repo/test-discovery.ts`). Each project then runs in
  full.

## 5. Testing

- **Synthetic repositories** in `tests/`, run against the minimum (4.1) and current (5.x) Vitest:
  - a selective change;
  - a fixture read by path;
  - a `vi.mock` target;
  - a lockfile fallback;
  - two projects;
  - the plugin disabled, where every test runs;
  - watch mode, where the plugin is inactive.

  Each test asserts which files Vitest actually ran, using a JSON reporter, not only the plan.
- **A real public repository:** [vuejs/core](https://github.com/vuejs/core), a pnpm monorepo with Vitest
  projects and no Turborepo or Nx, so delegation doesn't hide the result. On 2026-12-23 the plugin (Core
  b3a9cc9) ran on 20 recent commits, each applied as an uncommitted change, and then every unit test ran:
  - It narrowed 17 of the 20. The other three change the lockfile, `rollup.config.js` or a CI workflow, and
    ran everything.
  - The 16 narrowed source changes ran 49 to 108 of 185 test files (49% on average) in 48 s instead of 64 s,
    25% less time. The 17th changes only an end-to-end test and needed no unit test.
  - When it ran everything, the plugin took about 5 s longer than plain Vitest.
  - Every full run passed, so these commits could not show whether narrowed runs catch failures. The next
    test does.
- **Injected faults:** on 2026-12-24, one small bug at a time went into 100 vuejs/core source files (a negated
  condition, a swapped operator, a dropped call, a wrong return value or a flipped boolean). Every unit test
  ran, and when one failed, the plugin ran too:
  - 82 of the 100 bugs failed a unit test, and the plugin's run failed on all 82. It selected all 733 test
    files that failed, and ran 81 of 185 files on average.
  - 0 misses in 82 puts the miss rate for bugs like these below about 4% (95% confidence). It does not show
    that the rate is zero. In six of the 82 the plugin ran nearly every test, so those say little.
- **Injected faults, second repository:** the same day, the same test ran on
  [honojs/hono](https://github.com/honojs/hono) (Vitest 5.0.1, 112 test files, some of them in three Vitest
  projects):
  - 88 of the 100 bugs broke a test, and the plugin's run caught all 88. It selected all 311 test files they
    broke, and ran 16 of 112 files on average. For 56 of the 88, only one test file broke.
  - 0 misses in 88 puts the miss rate for bugs like these below about 3% (95% confidence), again not at zero.
  - Two Hono tests are left out of these counts. They need the built package, which this run did not build,
    so they fail without any injected bug.
- **Repeated on the packed 0.1.0 (2027-01-01):** the same bugs in both repositories were all caught again. In each, one
  other test file failed once in a full run and was not selected; run again with and without the bug, it could not be
  tied to it.
- **Not covered by either repository:** new, deleted or renamed files, configuration, non-TypeScript files a
  test reads, tests that read build output, several changes at once, and browser tests.

## First slice

1. **Done.** Move the working-tree snapshot into Core, and export the override and the reason types.
2. **Done.** Write `packages/diffci-vitest` as a plugin that:
   - runs only `vitest run`;
   - narrows the run on a selective plan;
   - prints the reasons, or the fallback reason;
   - changes nothing when the plugin is disabled.
3. **Done.** Add the tests above. The synthetic ones run in CI on Linux and Windows; the vuejs/core and
   honojs/hono runs were made by hand.

Released: version 0.1.0 was published by hand on 2027-01-01, because npm accepts a trusted publisher only for a package
that exists. Later versions are published by `release-vitest.yml` from a `vitest-v<version>` tag.

Later: watch mode, using `onFilterWatchedSpecification`; coverage limited to the selected files; and a
`--base` range for CI.

## Trust rules carried over

- The plugin never selects fewer tests on uncertain evidence. Every Core fallback becomes a full run with
  its reason.
- If the plugin itself fails, for example Git is missing or the analysis throws, it prints the error and
  runs everything. It never runs nothing.
- Nothing leaves the machine. The plugin makes no network calls and sends no telemetry.
