import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { globalGateRiskSignals, onPath, plannedChecks, runChecks } from "../../src/client/gate-checks.js";
import { BASELINE_RERUN_FLOOR_MS, baselineCapReason, baselineRerunLimitMs } from "../../src/client/failure-baseline.js";
import { selectionInstruction, type AgentSelectionPlan } from "../../src/client/agent-selection.js";
import { discoverCiConfigChecks, resolveRemoteUses, validateChangedUses } from "../../src/client/ci-config-checks.js";

function repo(pkg: unknown, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "diffci-gate-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

test("keeps every analyzer-global dependency and configuration signal when planning checks", () => {
  assert.deepEqual(globalGateRiskSignals([
    { level: "info", reason: "DEPENDENCY_MANIFEST" },
    { level: "info", reason: "LOCKFILE_GLOBAL" },
    { level: "warning", reason: "CONFIG_GLOBAL" },
    { level: "warning", reason: "WORKFLOW_GLOBAL" },
    { level: "warning", reason: "INFRASTRUCTURE_GLOBAL" },
    { level: "warning", reason: "DATABASE_GLOBAL" },
    { level: "info", reason: "EMPTY_DELTA" },
  ]), ["DEPENDENCY_MANIFEST", "LOCKFILE_GLOBAL", "CONFIG_GLOBAL", "WORKFLOW_GLOBAL", "INFRASTRUCTURE_GLOBAL", "DATABASE_GLOBAL"]);
});

test("a delegated repository's test-graph signals do not force every check to run (#486)", () => {
  const signals = [
    { level: "critical", reason: "GRAPH_CONFIDENCE_UNSAFE" },
    { level: "critical", reason: "SCOPED_ADAPTER_BLOCKER" },
    { level: "critical", reason: "WORKSPACE_TEST_UNIVERSE_EMPTY" },
    { level: "critical", reason: "CONFIG_GLOBAL" },
    { level: "info", reason: "LOCKFILE_GLOBAL" },
    { level: "critical", reason: "DECLARED_INPUT" },
  ];
  assert.deepEqual(globalGateRiskSignals(signals, { testSelectionDelegated: true }), ["CONFIG_GLOBAL", "LOCKFILE_GLOBAL", "DECLARED_INPUT"]);
  // DiffCI's own selection keeps every critical signal global to the gate.
  assert.deepEqual(globalGateRiskSignals(signals), ["GRAPH_CONFIDENCE_UNSAFE", "SCOPED_ADAPTER_BLOCKER", "WORKSPACE_TEST_UNIVERSE_EMPTY", "CONFIG_GLOBAL", "LOCKFILE_GLOBAL", "DECLARED_INPUT"]);
});

test("gate checks run as the repository's package manager would", () => {
  const scripts = { check: "npm run lint && tsc --noEmit && node scripts/arch.js", lint: "eslint .", test: "vitest run" };
  const npm = repo({ scripts });
  const pnpm = repo({ scripts }, { "pnpm-lock.yaml": "" });
  try {
    assert.deepEqual(plannedChecks(npm).map((c) => [c.id, c.command]), [
      ["lint", "npm run lint"],
      ["check[2]", "npx --no-install tsc --noEmit"],
      ["check[3]", "node scripts/arch.js"],
    ]);
    assert.equal(plannedChecks(pnpm)[0]!.command, "pnpm run lint");
  } finally {
    for (const dir of [npm, pnpm]) rmSync(dir, { recursive: true, force: true });
  }
});

test("plans read-only format and lint checks before checks that can leave artifacts (#379)", () => {
  const dir = repo({ scripts: {
    check: "npm run typecheck && npm run lint && npm run format:check",
    typecheck: "node scripts/typecheck.js",
    lint: "node scripts/lint.js",
    "format:check": "node scripts/format.js",
  } });
  try {
    assert.deepEqual(plannedChecks(dir).map((check) => [check.id, check.kind]), [
      ["format:check", "format"],
      ["lint", "lint"],
      ["typecheck", "typecheck"],
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("with a change, per-file lint is narrowed to the changed files and skipped without them", () => {
  const dir = repo({ scripts: { check: "npm run lint && node scripts/arch.js", lint: "eslint \"src/**/*.ts\"" } }, { "eslint.config.mjs": "export default [];" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  try {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
    git("init", "-q");
    git("-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 2;\n");
    writeFileSync(join(dir, "README.md"), "x\n");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "code");
    git("add", "README.md");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "docs");
    const [code, docs] = [git("rev-parse", "HEAD~1"), git("rev-parse", "HEAD")];
    assert.deepEqual(plannedChecks(dir, { baseSha: base, headSha: code }).map((c) => [c.id, c.decision, c.command]), [
      ["lint", "NARROWED", "npx --no-install eslint src/a.ts"],
      ["check[2]", "RUN", "node scripts/arch.js"],
    ]);
    assert.equal(plannedChecks(dir, { baseSha: code, headSha: docs })[0]!.decision, "SKIP");
    assert.equal(plannedChecks(dir, { baseSha: "0".repeat(40), headSha: docs })[0]!.decision, "RUN");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const variant of [
  { name: "npm", lockfile: "package-lock.json", packageManager: undefined, workspace: false },
  { name: "Yarn", lockfile: "yarn.lock", packageManager: "yarn@4.0.0", workspace: false },
  { name: "pnpm", lockfile: "pnpm-lock.yaml", packageManager: "pnpm@9.0.0", workspace: false },
  { name: "pnpm workspace", lockfile: "pnpm-lock.yaml", packageManager: "pnpm@9.0.0", workspace: true },
]) {
  test(`a narrowed ${variant.name} lockfile bump runs every gate leaf`, () => {
    const pkg = {
      scripts: {
        check: "npm run lint && npm run format:check && npm run typecheck && npm run build",
        lint: "eslint \"src/**/*.ts\"",
        "format:check": "prettier --check .",
        typecheck: "tsc --noEmit",
        build: "node scripts/build.mjs",
      },
      ...(variant.packageManager ? { packageManager: variant.packageManager } : {}),
      ...(variant.workspace ? { workspaces: ["packages/*"] } : {}),
    };
    const initial = {
      "eslint.config.mjs": "export default [];",
      "src/a.ts": "export const a = 1;\n",
      "scripts/build.mjs": "",
      [variant.lockfile]: "version: 1\n",
      ...(variant.workspace ? { "pnpm-workspace.yaml": "packages:\n  - packages/*\n", "packages/web/package.json": JSON.stringify({ name: "@fixture/web" }) } : {}),
    };
    const dir = repo(pkg, initial);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    try {
      git("init", "-q");
      git("-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(dir, variant.lockfile), "version: 2\n");
      if (variant.workspace) writeFileSync(join(dir, "packages/web/package.json"), JSON.stringify({ name: "@fixture/web", dependencies: { left: "2.0.0" } }));
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-am", "dependency bump");
      const head = git("rev-parse", "HEAD");
      const checks = plannedChecks(dir, { baseSha: base, headSha: head }, { globalRiskSignals: ["DEPENDENCY_MANIFEST"] });
      assert.deepEqual(checks.map((check) => [check.id, check.decision]), [
        ["format:check", "RUN"],
        ["lint", "RUN"],
        ["typecheck", "RUN"],
        ["build", "RUN"],
      ]);
      assert.ok(checks.every((check) => /DEPENDENCY_MANIFEST/.test(check.reason)));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const manager of [
  { name: "npm", packageManager: undefined, command: "npm --prefix packages/web run lint" },
  { name: "Yarn", packageManager: "yarn@4.0.0", command: "yarn --cwd packages/web run lint" },
  { name: "pnpm", packageManager: "pnpm@9.0.0", command: "pnpm --dir packages/web run lint" },
]) {
  test(`a lockfile-free ${manager.name} workspace dependency bump runs that package's lint`, () => {
    const workspace = (eslint: string) => JSON.stringify({ name: "@fixture/web", scripts: { lint: "eslint src" }, devDependencies: { eslint } });
    const dir = repo({ name: "fixture", workspaces: ["packages/*"], ...(manager.packageManager ? { packageManager: manager.packageManager } : {}) }, {
      "packages/web/package.json": workspace("1.0.0"),
      "packages/web/src/a.ts": "export const a = 1;\n",
    });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    try {
      git("init", "-q");
      git("-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "packages/web/package.json"), workspace("2.0.0"));
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-am", "bump workspace lint plugin");
      const head = git("rev-parse", "HEAD");
      const lint = plannedChecks(dir, { baseSha: base, headSha: head }, { globalRiskSignals: ["DEPENDENCY_MANIFEST"] })
        .find((check) => check.id === "packages/web:lint");
      assert.deepEqual(lint && [lint.decision, lint.command, lint.origin], ["RUN", manager.command, "workspace-gate"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("a repository without a readable gate has no checks", () => {
  const dir = repo({ scripts: { test: "vitest run" } });
  const broken = mkdtempSync(join(tmpdir(), "diffci-gate-"));
  writeFileSync(join(broken, "package.json"), "{");
  try {
    assert.deepEqual(plannedChecks(dir), []);
    assert.deepEqual(plannedChecks(broken), []);
  } finally {
    for (const d of [dir, broken]) rmSync(d, { recursive: true, force: true });
  }
});

test("marks a check found only in a CI workflow as workflow-only", () => {
  const dir = repo({ scripts: { "validate:ci": "node scripts/validate.js", test: "node --test" } }, {
    ".github/workflows/ci.yml": "jobs:\n  verify:\n    steps:\n      - run: npm run validate:ci\n",
    "scripts/validate.js": "",
  });
  try {
    assert.deepEqual(plannedChecks(dir).map((check) => [check.id, check.origin]), [["validate:ci", "workflow-only"]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("checks stop at the first failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-gate-"));
  try {
    // `exit n` means the same in sh and cmd.exe.
    const check = (id: string, code: number, decision: "RUN" | "SKIP" = "RUN") => ({ id, kind: "script" as const, decision, command: `exit ${code}`, reason: "test" });
    const run = runChecks([check("a", 0), check("s", 1, "SKIP"), check("b", 3), check("c", 0)], { cwd: dir, timeoutMs: 60_000, tailBytes: 0 });
    assert.deepEqual(run.results.map((r) => [r.id, r.status]), [["a", "passed"], ["s", "skipped"], ["b", "failed"], ["c", "not_run"]]);
    assert.equal(run.failure?.check.id, "b");
    assert.equal(run.failure?.check.exit_code, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed check's base rerun is told how long the head run took (#406)", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-gate-"));
  try {
    const seen: number[] = [];
    const run = runChecks([{ id: "lint", kind: "script" as const, decision: "RUN" as const, command: "exit 1", reason: "test" }], {
      cwd: dir, timeoutMs: 60_000, tailBytes: 0,
      baseline: (_check, _remaining, headWallMs) => { seen.push(headWallMs); return { status: "unknown", base_sha: "base", reason: "stub" }; },
    });
    assert.equal(run.results[0]?.status, "failed");
    assert.equal(seen.length, 1);
    assert.equal(seen[0], run.results[0]?.wall_ms);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the base rerun limit is twice the head run with a three-minute floor (#406)", () => {
  assert.equal(baselineRerunLimitMs(0), BASELINE_RERUN_FLOOR_MS);
  assert.equal(baselineRerunLimitMs(undefined), BASELINE_RERUN_FLOOR_MS);
  assert.equal(baselineRerunLimitMs(60_000), BASELINE_RERUN_FLOOR_MS);
  // Sanity's oxlint: 224 s at head, 2,646 s at the base. The base now stops at 448 s.
  assert.equal(baselineRerunLimitMs(224_000), 448_000);
  assert.equal(baselineCapReason(448_000), "the base run was stopped after 448 s, twice the head run (at least 3 min)");
});

test("verify declines a previously planned session when its workflow is gone", (t) => {
  const dir = repo({});
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = runChecks([{ id: "lint", command: "nox -s lint", kind: "lint", decision: "RUN", reason: "planned" }],
    { cwd: dir, timeoutMs: 60_000, tailBytes: 0 });
  assert.equal(run.results[0].status, "skipped");
  assert.match(run.results[0].reason, /could not be confirmed/);
});

test("CI configuration checks run actionlint only when it is installed and retain changed uses refs", () => {
  const dir = repo({ scripts: { test: "node --test" } }, {
    ".github/workflows/ci.yml": "on: [pull_request]\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: org/actions/x@main\n",
  });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" }).trim();
  try {
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(dir, ".github/workflows/ci.yml"), "on: [pull_request]\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: org/actions/x@does-not-exist\n");
    git("commit", "-am", "repin");
    const head = git("rev-parse", "HEAD");
    const missingTool = discoverCiConfigChecks(dir, { baseSha: base, headSha: head }, () => false);
    assert.deepEqual(missingTool.map((check) => check.id), ["ci-config:uses"]);
    const installed = discoverCiConfigChecks(dir, { baseSha: base, headSha: head }, () => true);
    assert.deepEqual(installed.map((check) => check.id), ["ci-config:actionlint", "ci-config:uses"]);
    assert.match(installed[0]!.command, /^actionlint /);
    assert.equal(installed[1]!.uses?.[0]?.uses, "org/actions/x@does-not-exist");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unresolvable external uses ref fails the CI resolver check", () => {
  const result = validateChangedUses(process.cwd(), [{
    file: ".github/workflows/ci.yml", job: "verify", step: 1, uses: "org/actions/x@does-not-exist", inputs: [],
  }], (repository, ref) => {
    assert.equal(repository, "org/actions");
    assert.equal(ref, "does-not-exist");
    return { ok: false, message: "no matching ref" };
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /does-not-exist.*no matching ref/);
});

test("the external resolver receives a composite action's directory and input names", () => {
  const result = validateChangedUses(process.cwd(), [{
    file: ".github/workflows/ci.yml", job: "verify", step: 2, uses: "org/actions/setup@main", inputs: ["token"],
  }], (repository, ref, path, inputs) => {
    assert.equal(repository, "org/actions");
    assert.equal(ref, "main");
    assert.equal(path, "setup");
    assert.deepEqual(inputs, ["token"]);
    return { ok: true, message: "resolved" };
  });
  assert.equal(result.ok, true);
});

test("the internal uses resolver produces a failed gate result for an invalid local target", () => {
  const dir = repo({ scripts: { test: "node --test" } });
  try {
    const run = runChecks([{
      id: "ci-config:uses", kind: "script", decision: "RUN", command: "diffci internal: resolve changed CI uses references", reason: "test", origin: "ci-config",
      ciUses: [{ file: ".github/workflows/ci.yml", job: "verify", step: 1, uses: "./.github/actions/missing", inputs: [] }],
    }], { cwd: dir, timeoutMs: 60_000, tailBytes: 0 });
    assert.equal(run.failure?.check.id, "ci-config:uses");
    assert.equal(run.failure?.check.status, "failed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the MCP instruction puts the gate checks before the tests", () => {
  const plan = {
    status: "planned", selection: "selected", tests_selected: 3, tests_available: 580,
    command: "npx tsx --test src/a.test.ts", reason: "dependency impact",
    checks: [{ id: "lint", kind: "lint", decision: "RUN", command: "npm run lint", reason: "" }, { id: "typecheck", kind: "typecheck", decision: "RUN", command: "npm run typecheck", reason: "" }],
  } as unknown as AgentSelectionPlan;
  assert.equal(
    selectionInstruction(plan),
    "DiffCI selected 3 of 580 test files. The repository's gate also runs 2 check(s) (lint, typecheck); run them first. Run these commands in order, exactly as given:\nnpm run lint\nnpm run typecheck\nnpx tsx --test src/a.test.ts\nDo not substitute your own test files, checks or the full suite.",
  );
});

test("a Python repository gets the checks its CI workflow runs, narrowed to the change", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-gate-py-"));
  const bin = mkdtempSync(join(tmpdir(), "diffci-gate-bin-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" }).trim();
  const savedPath = process.env.PATH;
  try {
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    mkdirSync(join(dir, "api"));
    mkdirSync(join(dir, "web"));
    writeFileSync(join(dir, ".github", "workflows", "style.yml"), "jobs:\n  style:\n    steps:\n      - run: make type-check\n      - run: uv run mypy api\n");
    writeFileSync(join(dir, "Makefile"), "type-check:\n\t@uv run pyrefly check\n");
    writeFileSync(join(dir, "api", "app.py"), "x = 1\n");
    writeFileSync(join(dir, "web", "page.ts"), "export const a = 1;\n");
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "init");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "web", "page.ts"), "export const a = 2;\n");
    git("commit", "-qam", "web");
    const web = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "api", "app.py"), "x = 2\n");
    git("commit", "-qam", "api");
    const api = git("rev-parse", "HEAD");

    for (const name of process.platform === "win32" ? ["make.cmd", "uv.cmd"] : ["make", "uv"]) writeFileSync(join(bin, name), "");
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
    if (process.platform === "win32") process.env.Path = process.env.PATH;
    assert.deepEqual(plannedChecks(dir, { baseSha: base, headSha: web }).map((c) => [c.id, c.kind, c.decision]), [
      ["make type-check", "typecheck", "SKIP"],
      ["uv run mypy api", "typecheck", "SKIP"],
    ]);
    assert.deepEqual(plannedChecks(dir, { baseSha: web, headSha: api }).map((c) => [c.command, c.decision]), [
      ["make type-check", "RUN"],
      ["uv run mypy api", "RUN"],
    ]);
    assert.deepEqual(plannedChecks(dir, { baseSha: web, headSha: api }, { extraRoots: [] }), []);

    assert.equal(onPath("make", { PATH: bin }, "linux"), process.platform !== "win32");
    // The Windows lookup gets its own directory holding only make.CMD: on Linux and macOS, `bin` holds an
    // extensionless `make`, which the bare-name probe would find, so the assertion meant something else there.
    // The extension matches PATHEXT's case because Linux file names are case-sensitive; Windows ignores case.
    mkdirSync(join(bin, "win"));
    writeFileSync(join(bin, "win", "make.CMD"), "");
    assert.equal(onPath("make", { PATH: join(bin, "win"), PATHEXT: ".EXE;.CMD" }, "win32"), true);
    assert.equal(onPath("make", { PATH: join(bin, "win"), PATHEXT: ".EXE" }, "win32"), false);
    assert.equal(onPath("make", { PATH: "" }, "linux"), false);
    assert.equal(onPath("./make", { PATH: bin }, "linux"), false);
  } finally {
    process.env.PATH = savedPath;
    if (process.platform === "win32") process.env.Path = savedPath;
    for (const path of [dir, bin]) rmSync(path, { recursive: true, force: true });
  }
});

test("a check carried into a working directory runs there in this platform's shell (#330)", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-gate-"));
  try {
    mkdirSync(join(dir, "services", "api"), { recursive: true });
    writeFileSync(join(dir, "services", "api", "marker"), "");
    const probe = `node -e "process.exit(require('fs').existsSync('marker') ? 0 : 4)"`;
    const check = (id: string, command: string) => ({ id, kind: "typecheck" as const, decision: "RUN" as const, command, reason: "test" });
    const here = runChecks([check("api", `cd services/api && ${probe}`)], { cwd: dir, timeoutMs: 60_000, tailBytes: 0 });
    assert.deepEqual(here.results.map((r) => [r.status, r.exit_code]), [["passed", 0]]);
    const root = runChecks([check("root", probe)], { cwd: dir, timeoutMs: 60_000, tailBytes: 0 });
    assert.deepEqual(root.results.map((r) => [r.status, r.exit_code]), [["failed", 4]]);
    // A missing directory stops the chain before the call, in cmd.exe and in sh.
    const missing = runChecks([check("gone", `cd services/gone && node -e "process.exit(0)"`)], { cwd: dir, timeoutMs: 60_000, tailBytes: 0 });
    assert.equal(missing.results[0]?.status, "failed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Runs `body` with https://github.com/ served from a local folder, through Git's own URL rewriting. */
function withLocalGitHub(body: (commits: { first: string; tagged: string; tagObject: string; latest: string }) => void): void {
  const root = mkdtempSync(join(tmpdir(), "diffci-github-"));
  const action = join(root, "example", "action.git");
  mkdirSync(action, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd: action, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const commit = (input: string) => {
    writeFileSync(join(action, "action.yml"), `name: x\ninputs:\n  ${input}:\n    required: false\nruns:\n  using: composite\n  steps: []\n`);
    git("add", "action.yml");
    git("commit", "-q", "-m", input);
    return git("rev-parse", "HEAD");
  };
  const overrides: Record<string, string> = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file:///${root.replace(/\\/g, "/").replace(/^\//, "")}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
  };
  const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  try {
    git("init", "-q", "-b", "main");
    // What GitHub allows: fetching any commit by its SHA, and partial fetches.
    git("config", "uploadpack.allowAnySHA1InWant", "true");
    git("config", "uploadpack.allowFilter", "true");
    const first = commit("first");
    const tagged = commit("tagged");
    git("tag", "-a", "v1.0.0", "-m", "v1.0.0");
    const tagObject = git("rev-parse", "v1.0.0");
    const latest = commit("latest");
    Object.assign(process.env, overrides);
    body({ first, tagged, tagObject, latest });
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  }
}

test("resolves an action pinned to a commit that no branch or tag names directly", () => {
  withLocalGitHub(({ first, tagged, latest }) => {
    // The branch tip always worked; an annotated tag's commit and an older commit did not (2026-12-29).
    for (const [sha, input] of [[latest, "latest"], [tagged, "tagged"], [first, "first"]] as const) {
      assert.deepEqual(resolveRemoteUses("example/action", sha, undefined, [input]), { ok: true, message: `example/action@${sha} and its declared inputs resolve` });
    }
  });
});

test("reads the pinned commit's own inputs, and still resolves tags and branches", () => {
  withLocalGitHub(({ first, tagObject }) => {
    const mismatch = resolveRemoteUses("example/action", first, undefined, ["latest"]);
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.message, /latest/);
    assert.equal(resolveRemoteUses("example/action", "v1.0.0", undefined, ["tagged"]).ok, true);
    assert.equal(resolveRemoteUses("example/action", tagObject, undefined, ["tagged"]).ok, true);
    assert.equal(resolveRemoteUses("example/action", "main", undefined, ["latest"]).ok, true);
  });
});

test("still rejects a commit, a tag and a repository that do not exist", () => {
  withLocalGitHub(() => {
    const missing = "1234567890".repeat(4);
    const commit = resolveRemoteUses("example/action", missing, undefined, []);
    assert.equal(commit.ok, false);
    assert.equal(commit.timedOut, undefined);
    assert.match(commit.message, new RegExp(`example/action@${missing} does not resolve`));
    assert.match(resolveRemoteUses("example/action", "v9", undefined, []).message, /example\/action@v9 does not resolve/);
    assert.match(resolveRemoteUses("example/absent", missing, undefined, []).message, /does not resolve/);
  });
});
