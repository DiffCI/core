# Design: E2E selection from an existing coverage map

Status: design and observe-only prototype (2026-12-19, #359). The prototype is
`src/planner/e2e-coverage-map.ts`. It is reported beside the plan from `diffci plan`
(`analyzeCheckout`) and never changes what runs. No repository has tried it yet; see
[First trial](#first-trial). The CLI `observe` report gets the same field after the next Core pin bump.

## Problem

DiffCI selects tests from the import graph. End-to-end specs (Playwright, Cypress) drive a running app
over HTTP or a browser, so the graph cannot connect a source change to the specs that exercise it. A
change runs every E2E spec or none, depending on how the repository wires them.

Some repositories already measure that link. For example, a nightly E2E run with V8 coverage records
which source files each spec executed. DiffCI can **read** such a map. Building the map is out of scope.
[Producing a map](#producing-a-map-from-playwright) gives a recipe pointer only.

## Map format

The map is versioned JSON. It is committed to the repository or downloaded as a CI artifact.

```json
{
  "schema": "diffci.e2e-coverage-map.v1",
  "measuredAt": "<full commit sha the E2E run measured>",
  "producer": { "tool": "playwright", "version": "1.49.0", "command": "npx playwright test" },
  "specs": ["e2e/login.spec.ts", "e2e/checkout.spec.ts", "e2e/search.spec.ts"],
  "files": {
    "src/auth/session.ts": ["e2e/login.spec.ts", "e2e/checkout.spec.ts"],
    "src/cart/total.ts": [{ "spec": "e2e/checkout.spec.ts", "lines": [[10, 42]] }],
    "src/admin/unused.ts": []
  }
}
```

- `schema` is exact. Another version is refused, so a format change cannot be misread.
- `measuredAt` is the full sha (40 or 64 hex characters) of the tree the run measured.
- `producer.tool` is required. `version` and `command` are optional. They show in `explain` and let a
  trial group maps by producer.
- `specs` is every spec the measuring run executed. It is the universe the map speaks for, and it is
  how `skippedSpecs` is computed.
- `files` maps each source file the run instrumented to the specs that executed it. Each entry is a spec
  path, or `{ spec, lines }` with 1-based inclusive line ranges. **An empty list means "seen, executed by
  no spec". An absent key means "never seen".** The producer must therefore list every instrumented
  file, including files no spec executed. Otherwise every change to such a file runs the full suite.
- Paths are repository-relative with forward slashes. Absolute paths, `..` segments and specs that
  are not in `specs` make the map invalid.

The prototype selects by file. It validates line ranges but does not narrow by them yet. Narrowing
needs the diff's hunks, and a file-level union is always a superset. Line narrowing is a later,
measured step. It can only remove specs, so it needs its own miss study.

Configuration goes in `diffci.json` (or the `diffci` key of `package.json`):

```json
{ "e2eCoverageMap": { "path": "e2e-coverage-map.json", "maxAgeCommits": 50, "maxAgeDays": 3 } }
```

`path` is repository-relative, or absolute for a map downloaded outside the checkout. The limits are
optional. The defaults are 50 commits and 3 days: a nightly map plus a weekend.

## Staleness: fail closed

Each of these conditions means a full E2E run. Its reason is reported.

| Condition | Why |
|---|---|
| No configured map, or the file is missing, unreadable, not JSON, or fails validation | Nothing to read |
| `measuredAt` is missing from the clone | Ancestry cannot be checked. A shallow clone needs the map's commit fetched |
| `measuredAt` is not an ancestor of the base (or the base itself) | The map describes code this change does not build on |
| More than `maxAgeCommits` commits from `measuredAt` to the base | Code merged since the measurement may have moved specs |
| The base's committer time is more than `maxAgeDays` after `measuredAt`'s | The same, by time. Committer times keep replays deterministic, unlike wall-clock time |
| Any changed file is not a key in `files` and not a spec in `specs` | The map never saw it. New files are included. A rename is judged by both names |

The issue rules out guessing coverage for unseen files, for example by using a parent directory's specs
for a new file. If that is ever added, it must be opt-in and listed separately in `explain`.

Changes to a spec itself select that spec. A deleted spec is not run. A deleted source file selects the
specs that executed it.

## Combining with static selection

Static selection is DiffCI's ordinary graph result restricted to the map's specs. Some Playwright specs
import app modules, and #496 discovers specs from Playwright configs. The rules:

- **Union.** `selectedSpecs` = specs from the map plus specs from static selection.
- **Any strategy that cannot decide makes the whole result full.** If the graph falls back
  (`fallbackRequired`), its first fallback reason becomes the full reason. Every map reason above
  also counts.

`decision` is `"map"` only when no reason exists. Otherwise it is `"full"`, and `selectedSpecs` and
`skippedSpecs` are empty.

## Explain output

The result sits beside the plan as `e2eCoverageMap`:

```
decision        "map" | "full"
reasons         why full (empty for "map")
selectedSpecs   the union, when "map"
fromMap         [{ spec, changedFiles }]: which specs came from the map, and which changed files selected each
fromStatic      specs the static selection contributed
uncoveredFiles  changed files the map did not cover
skippedSpecs    the map's specs not selected, when "map"
measuredAt, producer
```

`fromMap` and `uncoveredFiles` are filled even when the decision is full because the map is stale. A
trial can then see what a fresh map would have done. `formatE2eCoverageMapExplain` renders these
fields as lines:

```
E2E coverage map (observe only): would run the full E2E suite
  map measured at aaaaaaaaaaaa by playwright
  full because 1 changed file is not in the map: README.md
  from map: e2e/checkout.spec.ts <- src/auth/session.ts, src/cart/total.ts
  from map: e2e/login.spec.ts <- src/auth/session.ts
  not in map: README.md
```

## Observe only

The field is additive. `analyzeCheckout` returns the same `plan` and `impact` with or without the
configuration, and a test asserts this. Nothing reads `e2eCoverageMap` to decide what runs.
`skippedSpecFailures(selection, failedSpecs)` joins the result with a later full E2E run of the same
change. It returns the skipped specs that failed, and those are the misses a trial counts.

The CLI pins Core by commit, so `observe` cannot import the new module until the next pin bump. At
that point `observe` adds the same object as `result.e2eCoverageMap`, with paths redacted like
`selectedTests`. Until then, the trial uses `diffci plan` output.

## Producing a map from Playwright

This is out of scope to build. One recipe, for a repository that wants to produce a map:

- **Browser-side code.** In Chromium, wrap each test with `page.coverage.startJSCoverage()` and
  `stopJSCoverage()` (Playwright's `Coverage` class). Map the V8 ranges to source files through
  source maps with `v8-to-istanbul` or `monocart-coverage-reports`. Record a file for the spec when any
  of its functions ran.
- **Server-side code.** Start the app server with `NODE_V8_COVERAGE` or the inspector enabled, run specs
  with `workers: 1`, and take coverage between specs (`v8.takeCoverage()` behind a test-only endpoint,
  or `Profiler.takePreciseCoverage` over the inspector). A shared server cannot attribute coverage to
  one spec when specs run in parallel.
- Write `specs` from the run's own spec list, every instrumented file under `files` (empty lists
  included), and `measuredAt` from `git rev-parse HEAD` of the measured checkout.

## First trial

"Done when" has a second part: an observe-only prototype **on one repository**. That part stays open.
No repository with an E2E coverage map is available, and running outside E2E suites to make one is
out of scope here. A trial needs:

- **The repository.** A TypeScript web app with a Playwright suite of at least about 20 specs and an
  E2E job of several minutes, so that selection could matter. A maintainer must be willing to add a
  nightly job. DentalPresence does not qualify (checked 2026-12-23): it has no Playwright or Cypress
  specs, and its `local-e2e` tests are Node tests the import graph already covers. The trial is parked
  until a repository opts in. An outside repository needs the maintainer to ask for this; do not open
  unsolicited PRs.
- **The nightly coverage job.** On the default branch, run the full Playwright suite with the recipe
  above, and upload the map as an artifact (or commit it on a bot branch). `measuredAt` is the nightly
  commit.
- **What to record, per PR or push** (in the existing outcome log or a JSONL beside it):
  - `decision`, `reasons`, `selectedSpecs`, `skippedSpecs`, `fromMap`, `uncoveredFiles`, `measuredAt`;
  - the existing full E2E run's per-spec results for the same head (JUnit or Playwright JSON reporter);
  - `skippedSpecFailures` of the two. These are the misses. Count flaky reruns separately, as with the
    unit-test miss evidence.
- **Readout after about two weeks.** The share of changes where the decision was "map" (stale maps and
  uncovered files drive this). Spec-time saved on those changes. Misses, each investigated. Act only on
  zero unexplained misses, as for other selection changes.

## Limits

- Coverage is a proxy. A spec can depend on a file without executing it: config read at build time,
  CSS, a server route that the spec only reaches through a redirect missing from the measured run.
  Non-code files are usually never seen, so a change to them runs the full suite, which is correct.
  Code that the measured run did not reach through a feature flag is a real blind spot.
- One map describes one configuration (browser, project, feature flags). A suite with several
  Playwright projects needs one map per project, or specs named with their project.
- The ancestry rule ignores changes between `measuredAt` and the base. The commit and day limits bound
  this exposure; they do not remove it.
