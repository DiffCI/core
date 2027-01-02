/**
 * Phase 02 (2026-08-26): the client-side observation, run against a real repository on disk.
 *
 * This is the only test in the suite that exercises what a third-party repository actually installs:
 * a real git repository, a real TypeScript program, the real engine, and the report that would be the
 * only thing leaving that runner. The three properties asserted are the three that the seven-day
 * criterion depends on - it produces a verdict, it refuses instead of guessing, and it leaves the
 * checkout exactly as it found it.
 */
import { strict as assert } from "node:assert";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { analysisHeapLimitMb, comparatorTestsInSuite, isInsideRepository, observe, rustHandoffCounts, separateProjectReason } from "../../src/client/observe.js";
import { validateObservationReport, worktreeChangeSuspected } from "../../src/client/report.js";
import { formatJobSummary } from "../../src/client/job-summary.js";

/**
 * `ts.findConfigFile()` walks UPWARD. A fixture repository underneath a directory that has its own
 * tsconfig.json would silently be analysed against that project, and every assertion below would be
 * about the wrong program. Same hazard the Phase 01 probe guards against, same refusal.
 */
function assertNoAncestorTsconfig(dir: string): void {
  let current = dir;
  for (;;) {
    assert.equal(
      existsSync(join(current, "tsconfig.json")),
      false,
      `${current} has a tsconfig.json above the fixture repository; the graph would be built against it`,
    );
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function git(repoPath: string, command: string): string {
  return execSync(`git ${command}`, { cwd: repoPath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function write(repoPath: string, relativePath: string, contents: string): void {
  const absolute = join(repoPath, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents, "utf8");
}

/** A minimal but genuine TypeScript repository: two sources, one test that imports one of them. */
function createFixtureRepo(options: { tsconfig?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "diffci-observe-"));
  assertNoAncestorTsconfig(dir);
  git(dir, "init --quiet");
  git(dir, "config user.email test@diffci.local");
  git(dir, "config user.name Test");
  git(dir, "config core.autocrlf false");

  write(dir, "package.json", JSON.stringify({ name: "fixture", version: "1.0.0", devDependencies: { vitest: "^1.0.0" }, scripts: { test: "vitest run" } }, null, 2));
  if (options.tsconfig !== false) {
    write(dir, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler", strict: true }, include: ["src", "test"] }, null, 2));
  }
  write(dir, "src/alpha.ts", "export const alpha = () => 1;\n");
  write(dir, "src/beta.ts", "export const beta = () => 2;\n");
  write(dir, "test/alpha.test.ts", "import { alpha } from '../src/alpha.js';\nexport const check = () => alpha();\n");
  write(dir, "test/beta.test.ts", "import { beta } from '../src/beta.js';\nexport const check = () => beta();\n");
  git(dir, "add -A");
  git(dir, 'commit --quiet -m "initial"');
  return dir;
}

describe("client-side observation", () => {
  it("caps the disposable graph worker below the available container memory", () => {
    const mib = 1024 * 1024;
    assert.equal(analysisHeapLimitMb(8 * 1024 * mib, 64 * 1024 * mib), 8 * 1024 - 1536);
    assert.equal(analysisHeapLimitMb(undefined, 64 * 1024 * mib), 12 * 1024);
    assert.equal(analysisHeapLimitMb(128 * mib, 64 * 1024 * mib), 128 - Math.floor(128 * 0.2));
  });

  it("selects only the tests that reach the changed file, and proves it changed nothing", async () => {
    const repoPath = createFixtureRepo();
    try {
      const base = git(repoPath, "rev-parse HEAD").trim();
      write(repoPath, "src/alpha.ts", "export const alpha = () => 42;\n");
      git(repoPath, "add -A");
      git(repoPath, 'commit --quiet -m "change alpha"');
      const head = git(repoPath, "rev-parse HEAD").trim();

      const report = await observe({
        repoPath,
        env: {},
        version: "test",
        baseOverride: base,
        headOverride: head,
        reportPath: join(tmpdir(), "diffci-observe-report.json"),
      });

      assert.equal(validateObservationReport(report).ok, true);
      assert.equal(report.status, "OBSERVED", report.reason);
      assert.equal(report.stage, "complete");
      const result = report.result;
      assert.ok(result);
      assert.equal(result.mode, "SELECTIVE", `fallback reasons: ${result.fallbackReasons.join("; ")}`);
      assert.deepEqual(result.selectedTests, ["test/alpha.test.ts"]);
      assert.equal(result.totalTestCount, 2);
      assert.deepEqual(result.changedFiles, ["src/alpha.ts"]);

      // The command has to be one THIS repository could run - the Phase 01 F2 failure was a correct
      // selection paired with a command from a different repository's runner.
      assert.deepEqual(result.proposedCommands, ["npx --no-install vitest run test/alpha.test.ts"]);
      assert.equal(result.commandRefusalReason, undefined);
      assert.deepEqual(result.unroutedTestPaths, []);
      assert.equal(result.blindSpot, false);
      assert.ok(result.graph.workerHeapLimitMb && result.graph.workerHeapLimitMb >= 256);

      // The comparator is carried on every report, never left to be reconstructed later.
      assert.ok(["SELECTIVE", "FULL"].includes(result.pathBaseline.mode));

      assert.equal(report.nonInterference.worktreeUnchanged, true);
      assert.equal(report.nonInterference.headShaBefore, report.nonInterference.headShaAfter);
      assert.equal(report.nonInterference.reportWrittenOutsideRepository, true);
      assert.equal(git(repoPath, "status --porcelain").trim(), "");
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
    }
  });

  it("holds the path-rule comparator to the tests the full test command runs (2027-01-02)", async () => {
    const all = ["test/b.test.js", "demo/x.test.js", "test/a.test.js", "tools/y.test.js"];
    assert.deepEqual(comparatorTestsInSuite(all, [], ["test/a.test.js", "test/b.test.js"]), ["test/a.test.js", "test/b.test.js"]);
    assert.deepEqual(comparatorTestsInSuite(all, ["tools/y.test.js"]), ["demo/x.test.js", "test/a.test.js", "test/b.test.js"]);

    const repoPath = createFixtureRepo();
    try {
      // `npm test` runs only src/, so tools/x.test.js is beside the changed helper but outside the suite. No
      // top-level test/ folder: the path rule would map the change there instead of to tools/.
      const header = "import test from 'node:test';\n";
      write(repoPath, "package.json", JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test src/*.test.js" } }));
      write(repoPath, "tsconfig.json", JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", allowJs: true }, include: ["src", "tools"] }));
      rmSync(join(repoPath, "test"), { recursive: true });
      write(repoPath, "src/alpha.test.js", `${header}import { alpha } from './alpha.js';\ntest('alpha', () => alpha());\n`);
      write(repoPath, "tools/helper.js", "export const helper = () => 1;\n");
      write(repoPath, "tools/x.test.js", `${header}import { helper } from './helper.js';\ntest('x', () => helper());\n`);
      git(repoPath, "add -A");
      git(repoPath, 'commit --quiet -m "a test outside the suite"');
      const base = git(repoPath, "rev-parse HEAD").trim();
      write(repoPath, "tools/helper.js", "export const helper = () => 2;\n");
      git(repoPath, "add -A");
      git(repoPath, 'commit --quiet -m "change helper"');
      const report = await observe({ repoPath, env: {}, version: "test", baseOverride: base, headOverride: git(repoPath, "rev-parse HEAD").trim() });
      assert.equal(report.status, "OBSERVED", report.reason);
      assert.deepEqual(report.result?.testsOutsideFullSuite, ["tools/x.test.js"]);
      assert.equal(report.result?.totalTestCount, 1);
      assert.deepEqual(report.result?.pathBaseline.matchedRules, ["directory scoping -> tests under tools"]);
      assert.deepEqual(report.result?.pathBaseline.selectedTests, []);
      assert.equal(report.result?.pathBaseline.selectedTestCount, 0);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
    }
  });

  it("selects unchanged tests outside tsconfig include when their source changes", async () => {
    const repoPath = createFixtureRepo();
    try {
      write(repoPath, "tsconfig.json", JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "bundler" }, include: ["src"] }));
      git(repoPath, "add -A");
      git(repoPath, 'commit --quiet -m "scope typechecking to source"');
      const base = git(repoPath, "rev-parse HEAD").trim();
      write(repoPath, "src/alpha.ts", "export const alpha = () => 42;\n");
      git(repoPath, "add -A");
      git(repoPath, 'commit --quiet -m "change source without touching tests"');
      const report = await observe({ repoPath, env: {}, version: "test", baseOverride: base, headOverride: git(repoPath, "rev-parse HEAD").trim() });
      assert.equal(report.status, "OBSERVED", report.reason);
      assert.equal(report.result?.mode, "SELECTIVE");
      assert.deepEqual(report.result?.selectedTests, ["test/alpha.test.ts"]);
      assert.equal(report.result?.totalTestCount, 2);
      assert.equal(report.nonInterference.worktreeUnchanged, true);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
    }
  });

  it("selects tests in a repository that delegates to Turborepo when DIFFCI_TEST_SELECTION=diffci (#447)", async () => {
    const repoPath = createFixtureRepo();
    try {
      write(repoPath, "package.json", JSON.stringify({ name: "fixture", version: "1.0.0", devDependencies: { vitest: "^1.0.0", turbo: "^2.0.0" }, scripts: { test: "turbo run test" } }, null, 2));
      write(repoPath, "turbo.json", JSON.stringify({ tasks: { test: {} } }, null, 2));
      git(repoPath, "add -A");
      git(repoPath, 'commit --quiet -m "run tests through turbo"');
      const base = git(repoPath, "rev-parse HEAD").trim();
      write(repoPath, "src/alpha.ts", "export const alpha = () => 42;\n");
      git(repoPath, "add -A");
      git(repoPath, 'commit --quiet -m "change alpha"');
      const head = git(repoPath, "rev-parse HEAD").trim();
      const delegated = await observe({ repoPath, env: {}, version: "test", baseOverride: base, headOverride: head });
      assert.equal(delegated.status, "OBSERVED", delegated.reason);
      assert.equal(delegated.result?.testSelection?.tool, "turbo");
      assert.deepEqual(delegated.result?.selectedTests, []);
      const own = await observe({ repoPath, env: { DIFFCI_TEST_SELECTION: "diffci" }, version: "test", baseOverride: base, headOverride: head });
      assert.equal(own.status, "OBSERVED", own.reason);
      assert.equal(own.result?.testSelection, undefined);
      assert.equal(own.result?.mode, "SELECTIVE");
      assert.deepEqual(own.result?.selectedTests, ["test/alpha.test.ts"]);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
    }
  });

  it("keeps a GitLab subgroup project's full path as the repository name", async () => {
    const repoPath = createFixtureRepo();
    try {
      const base = git(repoPath, "rev-parse HEAD").trim();
      write(repoPath, "src/alpha.ts", "export const alpha = () => 42;\n");
      git(repoPath, "commit --quiet -am change");
      const env = { GITLAB_CI: "true", CI_PROJECT_PATH: "group/sub/project" };
      const report = await observe({ repoPath, env, version: "test", baseOverride: base, headOverride: git(repoPath, "rev-parse HEAD").trim() });
      assert.equal(report.repository.provider, "gitlab");
      assert.equal(report.repository.ownerName, "group/sub/project");
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
    }
  });

  it("redacts every path when asked, and says so in the report", async () => {
    const repoPath = createFixtureRepo();
    try {
      const base = git(repoPath, "rev-parse HEAD").trim();
      write(repoPath, "src/alpha.ts", "export const alpha = () => 42;\n");
      git(repoPath, "add -A");
      git(repoPath, 'commit --quiet -m "change alpha"');
      const head = git(repoPath, "rev-parse HEAD").trim();

      const report = await observe({ repoPath, env: {}, version: "test", baseOverride: base, headOverride: head, redactPaths: true });

      assert.equal(report.payload.includesFilePaths, false);
      assert.equal(report.payload.pathRedaction, "sha256-12");
      for (const path of [...(report.result?.changedFiles ?? []), ...(report.result?.selectedTests ?? [])]) {
        assert.match(path, /^[0-9a-f]{12}$/, `${path} was not redacted`);
      }
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
    }
  });

  it("refuses a repository with no TypeScript project instead of reporting an empty selection", async () => {
    const repoPath = createFixtureRepo({ tsconfig: false });
    try {
      const base = git(repoPath, "rev-parse HEAD").trim();
      write(repoPath, "src/alpha.ts", "export const alpha = () => 42;\n");
      git(repoPath, "add -A");
      git(repoPath, 'commit --quiet -m "change alpha"');
      const head = git(repoPath, "rev-parse HEAD").trim();

      const report = await observe({ repoPath, env: {}, version: "test", baseOverride: base, headOverride: head });

      assert.equal(report.status, "REFUSED");
      assert.equal(report.stage, "eligibility");
      assert.equal(report.result, undefined);
      assert.match(report.reason ?? "", /TypeScript/);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
    }
  });

  it("returns a graph-stage receipt when the isolated analysis deadline expires", async () => {
    const repoPath = createFixtureRepo();
    try {
      const base = git(repoPath, "rev-parse HEAD").trim();
      write(repoPath, "src/alpha.ts", "export const alpha = () => 42;\n");
      git(repoPath, "commit --quiet -am change");
      const report = await observe({
        repoPath, env: {}, version: "test", baseOverride: base, headOverride: git(repoPath, "rev-parse HEAD").trim(), analysisTimeoutMs: 1,
      });
      assert.equal(report.status, "ERROR");
      assert.equal(report.stage, "graph");
      assert.equal(report.timedOut, true);
      assert.match(report.reason ?? "", /analysis timed out after 1ms/);
      assert.equal(report.result, undefined);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
    }
  });

  it("refuses, rather than throws, when the requested range does not exist", async () => {
    const repoPath = createFixtureRepo();
    try {
      const report = await observe({
        repoPath,
        env: {},
        version: "test",
        baseOverride: "f".repeat(40),
        headOverride: "HEAD",
      });
      assert.equal(report.status, "REFUSED");
      assert.equal(report.stage, "context");
      assert.match(report.reason ?? "", /fetch-depth: 0/);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
    }
  });

  it("knows when a report path would land inside the checkout", () => {
    const repoPath = join(tmpdir(), "repo");
    assert.equal(isInsideRepository(repoPath, join(repoPath, "report.json")), true);
    assert.equal(isInsideRepository(repoPath, join(repoPath, "nested", "report.json")), true);
    assert.equal(isInsideRepository(repoPath, join(tmpdir(), "report.json")), false);
    assert.equal(isInsideRepository(repoPath, repoPath), false);
  });
});

describe("rustHandoffCounts", () => {
  const target = { package: "a", kind: "lib", name: "a", src: "a/src/lib.rs", nextestBinaryId: "a" };
  it("counts the selection and what it reaches, without names", () => {
    const selection = { packages: ["a", "b", "c"], targets: [target, target, target], reached: { packages: ["a"], targets: [target] } };
    assert.deepEqual(rustHandoffCounts(selection), { rustHandoff: { packages: 3, reachedPackages: 1, targets: 3, reachedTargets: 1 } });
  });
  it("falls back to the whole selection for a Core without `reached`, and to nothing for anything else", () => {
    assert.deepEqual(rustHandoffCounts({ packages: ["a"], targets: [target] }), { rustHandoff: { packages: 1, reachedPackages: 1, targets: 1, reachedTargets: 1 } });
    for (const bad of [undefined, null, "x", {}, { packages: ["a"] }, { packages: "a", targets: [] }]) assert.deepEqual(rustHandoffCounts(bad), {}, JSON.stringify(bad));
  });
});

describe("separateProjectReason", () => {
  it("names the nested project whose own lockfile the root install skips", () => {
    const dir = mkdtempSync(join(tmpdir(), "diffci-separate-"));
    try {
      mkdirSync(join(dir, "apps/desktop/src/main"), { recursive: true });
      writeFileSync(join(dir, "apps/desktop/pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      assert.equal(
        separateProjectReason(dir, ["apps/desktop/src/main/index.test.ts", "apps/desktop/shell/a.test.mjs"]),
        "apps/desktop is a separate project with its own lockfile, which the root install does not install; run those 2 tests from there after installing it",
      );
      assert.equal(separateProjectReason(dir, ["apps/desktop/a.test.ts", "src/b.test.ts"]), undefined, "every test must sit in one");
      assert.match(separateProjectReason(dir, ["apps/desktop/a.test.ts"], (path) => `#${path.length}`)!, /^#12 is a separate project/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// #278: e.g. actions/checkout with `path:` while the Action observes the workspace.
describe("observing a path that is not a git checkout", () => {
  it("refuses without claiming the working tree changed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "diffci-observe-not-git-"));
    try {
      const report = await observe({ repoPath: dir, env: {}, version: "test" });
      assert.equal(report.status, "REFUSED");
      assert.equal(report.nonInterference.worktreeUnchanged, false, "unproven is still not a pass");
      assert.equal(worktreeChangeSuspected(report.nonInterference), false);
      assert.doesNotMatch(formatJobSummary(report, "raw"), /The working tree changed/);
      assert.match(report.reason ?? "", /not a git checkout/);
      assert.doesNotMatch(report.reason ?? "", /fetch-depth/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still suspects a change when evidence differs or goes missing", () => {
    const base = { worktreeUnchanged: false, headShaBefore: "a", worktreeDigestBefore: "d" };
    assert.equal(worktreeChangeSuspected({ ...base, headShaAfter: "b", worktreeDigestAfter: "d" }), true);
    assert.equal(worktreeChangeSuspected(base), true);
    assert.equal(worktreeChangeSuspected({ ...base, worktreeUnchanged: true }), false);
  });
});
