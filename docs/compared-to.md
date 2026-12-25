# Compare DiffCI with focused test and task tools

[DiffCI](using-diffci.md) maps a change to test files and gate checks, gives
evidence for the decision, and keeps a full validation where it cannot safely
narrow it. Its documented full-fallback cases include runner and tool
configuration, package and workspace manifests, lockfiles, and CI workflows.

This is not a ranking. Use a native runner or task tool when its smaller scope
is all you need; combine it with DiffCI when package or job selection and
test-file selection belong at separate layers of the same CI pipeline.

## When your repository already selects its own tests

DiffCI does not select tests for a repository whose own tooling already narrows them by change:

- **Nx, Turborepo and Lerna** select and cache by design, so one counts when a script that runs or gates
  tests (`test`, `ci`, `check`, `verify`, `validate`, `prepush`) calls it. A dependency or a root config file
  (`nx.json`, `turbo.json`, `lerna.json`) on its own does not: a repository that uses Turbo for builds and
  runs plain `vitest run` gets DiffCI's selection.
- **moon** counts in a moon workspace (`.moon/workspace.yml`) when a test-gating script, or a GitHub Actions
  step, runs `moon ci`, `moon check`, or `moon run` of a test task with `--affected` (see below).
- **Bazel** counts in a Bazel workspace (`MODULE.bazel`, `WORKSPACE` or `WORKSPACE.bazel`) whose scripts or
  CI run `bazel test` and no other test runner (see below).
- **Vitest and Jest** narrow only when asked, so they count only when a gating script (`test`, `ci`,
  `check`, `verify`, ...) passes `--changed`, `related`, `--onlyChanged`, `--changedSince` or
  `--findRelatedTests`. A plain `vitest run` or `jest` runs every test, and DiffCI's selection applies.

The plan then reports `testSelection.owner: "REPOSITORY"` with the tool and its evidence, lists the whole
suite as selected, synthesises no test command, and leaves the test task to your tool. Checks (lint,
typecheck, repository scripts), result reuse and red-build prevention are planned as usual. Set
`"testSelection": "diffci"` in `diffci.json` to make DiffCI select anyway, or `"repository"` to hand tests to
the repository whatever it runs.

To get DiffCI's own selection without editing the repository, for example when replaying someone else's
repository, set the environment variable `DIFFCI_TEST_SELECTION=diffci` for `diffci observe` or `verify`.
It works like `"testSelection": "diffci"`. `diffci plan` doesn't read it yet.

## Jest: `--changedSince` and `--onlyChanged`

- **Selects:** [Jest's flags](https://jestjs.io/docs/cli#--changedsince) run
  test suites related to changed files; `--changedSince` scopes changes to a
  ref, while [`--onlyChanged`](https://jestjs.io/docs/cli#--onlychanged) uses
  the working tree.
- **Config, `package.json`, and lockfiles:** [Jest documents](https://jestjs.io/docs/cli#--onlychanged)
  static-dependency selection (and no dynamic `require` support), not a
  dedicated policy for these changes. Keep a normal-suite policy for them where
  they can affect all tests.
- **Use it:** it is the simplest choice for a Jest-only repository with a
  static graph. Pair it with DiffCI when a broader repository needs one
  selection policy across runners and gate checks.

## Vitest: `--changed` and `related`

- **Selects:** [`--changed`](https://vitest.dev/guide/recipes/affected-tests)
  finds tests that import changed files directly or transitively;
  [`vitest related`](https://vitest.dev/guide/recipes/affected-tests) targets
  tests related to explicitly named source files.
- **Config, `package.json`, and lockfiles:** [Vitest reruns broadly](https://vitest.dev/config/changed)
  for config, setup, environment-wide inputs, and `package.json` by default.
  Add a lockfile to [`forceRerunTriggers`](https://vitest.dev/config/forcereruntriggers)
  when it should force the whole suite in your repository.
- **Use it:** prefer it for a Vitest project that wants runner-native behavior;
  pair it with DiffCI for repository-wide gates or another supported runner.

## Nx: `affected`

- **Selects:** [`nx affected`](https://nx.dev/docs/features/ci-features/affected)
  runs affected tasks (usually a project's test task), not individual test
  files, from changed files and declared task inputs.
- **Config, `package.json`, and lockfiles:** [Nx task inputs](https://nx.dev/docs/features/ci-features/affected)
  decide whether config or manifest changes affect a task. Nx treats a lockfile
  change as affecting every task by default; `projectsAffectedByDependencyUpdates: "auto"`
  can narrow that behavior.
- **Checks:** when `diffci verify` plans a gate check that only calls `nx run-many -t <targets>`, it runs
  `nx affected -t <targets> --base=<base commit>` instead, so Nx picks the affected projects. The whole check
  still runs when a changed file is outside every project, when the repository root is itself a project, when
  the script names projects, when a lockfile or global configuration changed, or when Nx is not installed. The
  receipt records Nx's own cache count in `checks[].cached_tasks`.
- **Use it:** prefer Nx when accurate task inputs, project orchestration, and
  caching are the main goal. Pair it with DiffCI inside a selected test task.

## Turborepo: `run --affected` and `--filter`

- **Selects:** [`turbo run --affected`](https://turborepo.dev/docs/reference/run)
  or [`--filter=...[main...HEAD]`](https://turborepo.dev/docs/reference/run)
  selects affected packages and their named tasks, not individual test files.
- **Config, `package.json`, and lockfiles:** [Turborepo's task hashes](https://turborepo.dev/docs/reference/configuration)
  always account for `package.json`, `turbo.json`, and lockfiles; root metadata
  is global, and `globalDependencies` covers shared config. That is cache
  invalidation, so keep it distinct from `--affected` package selection.
- **Checks:** when `diffci verify` plans a gate check that only calls `turbo run <tasks>`, it adds
  `--filter=...[<base commit>]`, so Turborepo runs the tasks of the changed packages and their dependents. The
  whole check still runs when a changed file is outside every workspace package, when a `turbo.json` has a root
  task (`//#lint`) or reads files outside its package, when a lockfile or global configuration changed, or when
  Turborepo is not installed. The receipt records Turborepo's own cache count in `checks[].cached_tasks`.
- **Use it:** prefer Turbo for package-task orchestration and caching; pair it
  with DiffCI inside a selected test task when test-file selection is useful.

## moon: `ci` and `run --affected`

- **Selects:** [`moon ci`](https://moonrepo.dev/docs/commands/ci) runs the tasks affected by the changed
  files, and [`moon run --affected`](https://moonrepo.dev/docs/commands/run) does the same for named
  targets; like Nx and Turborepo it selects tasks, not individual test files.
- **How DiffCI detects it:** only in a moon workspace (`.moon/workspace.yml`), and only from a command that
  runs tests through moon: a test-gating `package.json` script running `moon ci`, `moon check` or
  `moon run … --affected`, or a `run:` step in `.github/workflows/` running `moon ci`, `moon check`, or
  `moon run` of a test-like target (`:test`, `app:test-unit`, `:ci`) with `--affected`. moon is often called
  only from CI, and moon workspaces are not always JavaScript, so workflow steps count. The plan names the
  evidence (`script test: moon run :test --affected`, `workflow ci.yml: moon ci`). A workspace that keeps
  `.moon/` for builds while its tests run plain `vitest run` gets DiffCI's selection. DiffCI does not run
  `moon` or read `.moon/cache`.
- **Use it:** keep moon for task orchestration and caching; DiffCI still plans checks, result reuse and
  red-build prevention. Set `"testSelection": "diffci"` in `diffci.json` if you want DiffCI to select test
  files inside moon's test tasks instead.

## Bazel: `test`

- **Selects:** [`bazel test`](https://bazel.build/docs/user-manual#running-tests) reuses the cached result of
  every test target whose inputs did not change, so the targets that run are the affected ones.
- **How DiffCI detects it:** `MODULE.bazel`, `WORKSPACE` or `WORKSPACE.bazel` at the root, and a test-gating
  `package.json` script or a `run:` step in `.github/workflows/` that runs `bazel test` or `bazel coverage` at the
  root (`bazelisk` and a checked-in `bazelw` or `tools/bazel` count), or `test_targets` in
  `.bazelci/presubmit.yml`. If a workflow or the `test` script also runs
  another test runner, such as `go test` or `vitest`, nobody narrows that suite, so DiffCI's own selection stays.
- **What `diffci verify` runs:** a `package.json` `test` script when there is one, otherwise the `bazel test`
  command CI uses. It is used only when CI has exactly one and every option means the same on any machine: a command
  with `--config=ci` or a remote cache is not run for you, and `verify` says so. DiffCI does not run `bazel query`
  or read BUILD files.
- **Use it:** keep Bazel for tests, caching and remote execution; DiffCI plans checks, result reuse and red-build
  prevention above it.

## Predictive test selection services

This is a separate, model-driven category, so this page makes no product
claims. Evaluate each service's published false-negative policy, training data,
and fallback behavior. Use one where that risk model is acceptable; combine it
with DiffCI only when CI policy permits an additional model-driven filter.
