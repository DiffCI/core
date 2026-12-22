// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { analyzeCheckout, analyzeWorkingTree } from "../src/analyze.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "diffci-core-checkout-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init"); git("config", "user.name", "Core Test"); git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "synthetic", type: "module", scripts: { test: "node --test src/*.test.js" } }));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { allowJs: true, module: "NodeNext", moduleResolution: "NodeNext" }, include: ["src"] }));
  writeFileSync(join(root, "src/value.js"), "export const value = 1;\n");
  writeFileSync(join(root, "src/value.test.js"), "import { value } from './value.js';\nif (value < 1) throw new Error('bad');\n");
  git("add", "."); git("commit", "-m", "base"); const base = git("rev-parse", "HEAD");
  writeFileSync(join(root, "src/value.js"), "export const value = 2;\n");
  git("add", "."); git("commit", "-m", "change"); const head = git("rev-parse", "HEAD");
  return { root, git, base, head };
}

test("standalone checkout analysis selects the dependent test and returns an advisory plan", async () => {
  const f = fixture();
  try {
    const result = await analyzeCheckout({ repoPath: f.root, base: f.base, head: f.head });
    assert.equal(result.advisoryOnly, true);
    assert.equal(result.head, f.head);
    assert.ok(result.plan.selectedTests.includes("src/value.test.js"));
    assert.equal(f.git("status", "--porcelain"), "");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("analysis refuses a different checkout, dirty files, untracked files and invalid revisions", async () => {
  const f = fixture();
  try {
    await assert.rejects(analyzeCheckout({ repoPath: f.root, base: f.base, head: f.base }), /Checkout must be at/);
    await assert.rejects(analyzeCheckout({ repoPath: f.root, base: "not-a-revision", head: f.head }));
    writeFileSync(join(f.root, "src/value.js"), "export const value = 3;\n");
    await assert.rejects(analyzeCheckout({ repoPath: f.root, base: f.base, head: f.head }), /must be clean/);
    f.git("checkout", "--", "src/value.js");
    writeFileSync(join(f.root, "untracked.txt"), "untracked");
    await assert.rejects(analyzeCheckout({ repoPath: f.root, base: f.base, head: f.head }), /must be clean/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("an understood workflow test job is selected without dropping always-run security policy", async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, ".github/workflows"), { recursive: true });
    writeFileSync(join(f.root, ".github/workflows/ci.yml"), "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n");
    f.git("add", "."); f.git("commit", "-m", "workflow");
    const result = await analyzeCheckout({ repoPath: f.root, base: f.head, head: "HEAD" });
    // #365: a small, statically understood CI test job does not need the repository-wide fallback.
    assert.equal(result.plan.mode, "SELECTIVE");
    assert.equal(result.plan.safety.fallbackRequired, false);
    assert.deepEqual(result.plan.selectedTests, []);
    assert.deepEqual(result.plan.skippedTests, ["src/value.test.js"]);
    assert.deepEqual(result.plan.commandSpecs, [{ executable: "npm", args: ["test"] }]);
    assert.ok(result.plan.alwaysRunTasks.includes("security:default"));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("an empty workflow file does not stop the analysis (#168)", async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, ".github/workflows"), { recursive: true });
    writeFileSync(join(f.root, ".github/workflows/disabled.yml"), "# disabled for now\n");
    f.git("add", "."); f.git("commit", "-m", "disabled workflow");
    writeFileSync(join(f.root, "src/value.js"), "export const value = 3;\n");
    f.git("add", "."); f.git("commit", "-m", "change");
    const result = await analyzeCheckout({ repoPath: f.root, base: "HEAD~1", head: "HEAD" });
    assert.ok(result.plan.selectedTests.includes("src/value.test.js"));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("an E2E coverage map is reported beside the plan and never changes it (#359)", async () => {
  const f = fixture();
  try {
    const without = await analyzeCheckout({ repoPath: f.root, base: f.base, head: f.head });
    assert.equal("e2eCoverageMap" in without, false);
    // The map and its configuration land on a new base, so the change itself touches only src/value.js.
    const measuredAt = f.git("rev-parse", "HEAD");
    writeFileSync(join(f.root, "diffci.json"), JSON.stringify({ e2eCoverageMap: { path: "e2e-map.json" } }));
    writeFileSync(join(f.root, "e2e-map.json"), JSON.stringify({
      schema: "diffci.e2e-coverage-map.v1", measuredAt, producer: { tool: "playwright" },
      specs: ["e2e/value.spec.ts", "e2e/other.spec.ts"], files: { "src/value.js": ["e2e/value.spec.ts"] },
    }));
    f.git("add", "."); f.git("commit", "-m", "map"); const base = f.git("rev-parse", "HEAD");
    writeFileSync(join(f.root, "src/value.js"), "export const value = 4;\n");
    f.git("add", "."); f.git("commit", "-m", "change again"); const head = f.git("rev-parse", "HEAD");
    const result = await analyzeCheckout({ repoPath: f.root, base, head });
    assert.ok(result.plan.selectedTests.includes("src/value.test.js"));
    assert.ok(!result.plan.selectedTests.some((test) => test.startsWith("e2e/")));
    assert.equal(result.e2eCoverageMap?.decision, "map");
    assert.deepEqual(result.e2eCoverageMap?.selectedSpecs, ["e2e/value.spec.ts"]);
    assert.deepEqual(result.e2eCoverageMap?.skippedSpecs, ["e2e/other.spec.ts"]);

    // A map measured on a branch the base does not contain is stale: full, with the reason, and the plan is unchanged.
    const branch = f.git("rev-parse", "--abbrev-ref", "HEAD");
    f.git("checkout", "--quiet", "-b", "side");
    writeFileSync(join(f.root, "side.txt"), "side\n");
    f.git("add", "."); f.git("commit", "-m", "side"); const side = f.git("rev-parse", "HEAD");
    f.git("checkout", "--quiet", branch);
    writeFileSync(join(f.root, "e2e-map.json"), JSON.stringify({
      schema: "diffci.e2e-coverage-map.v1", measuredAt: side, producer: { tool: "playwright" },
      specs: ["e2e/value.spec.ts"], files: { "src/value.js": ["e2e/value.spec.ts"] },
    }));
    f.git("add", "."); f.git("commit", "-m", "map from a side branch"); const base2 = f.git("rev-parse", "HEAD");
    writeFileSync(join(f.root, "src/value.js"), "export const value = 5;\n");
    f.git("add", "."); f.git("commit", "-m", "change three"); const head2 = f.git("rev-parse", "HEAD");
    const stale = await analyzeCheckout({ repoPath: f.root, base: base2, head: head2 });
    assert.equal(stale.e2eCoverageMap?.decision, "full");
    assert.match(stale.e2eCoverageMap?.reasons[0] ?? "", /not an ancestor of the base/);
    assert.deepEqual(stale.e2eCoverageMap?.fromMap, [{ spec: "e2e/value.spec.ts", changedFiles: ["src/value.js"] }]);
    assert.deepEqual(stale.plan.selectedTests, result.plan.selectedTests);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

// #331: the Vitest plugin plans uncommitted changes without the CLI.
test("working-tree analysis plans staged, unstaged and untracked changes and changes nothing", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, "src/value.js"), "export const value = 3;\n");
    writeFileSync(join(f.root, "src/other.js"), "export const other = 1;\n");
    writeFileSync(join(f.root, "src/other.test.js"), "import { other } from './other.js';\nif (other < 1) throw new Error('bad');\n");
    f.git("add", "src/other.test.js");
    const index = readFileSync(join(f.root, ".git", "index"));
    const result = await analyzeWorkingTree({ repoPath: f.root });
    assert.equal(result.base, f.head);
    assert.equal(result.snapshot.changed, true);
    assert.equal(result.snapshot.baseSha, f.head);
    assert.equal(result.head, result.snapshot.commitSha);
    assert.equal(result.plan.mode, "SELECTIVE", result.plan.fallbackReasons.join("; "));
    assert.ok(result.plan.selectedTests.includes("src/value.test.js"));
    assert.ok(result.plan.selectedTests.includes("src/other.test.js"));
    // The user's index, HEAD and working tree are untouched.
    assert.deepEqual(readFileSync(join(f.root, ".git", "index")), index);
    assert.equal(f.git("rev-parse", "HEAD"), f.head);
    // The fixture's git() trims, so the first line loses its leading space.
    const status = f.git("status", "--porcelain");
    assert.match(status, /^ ?M src\/value\.js$/m);
    assert.match(status, /^A  src\/other\.test\.js$/m);
    assert.match(status, /^\?\? src\/other\.js$/m);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("working-tree analysis against an older base includes committed changes too", async () => {
  const f = fixture();
  try {
    const clean = await analyzeWorkingTree({ repoPath: f.root, base: f.base });
    assert.equal(clean.snapshot.changed, false);
    assert.ok(clean.plan.selectedTests.includes("src/value.test.js"));
    const none = await analyzeWorkingTree({ repoPath: f.root });
    assert.deepEqual(none.plan.selectedTests, []);
    await assert.rejects(analyzeWorkingTree({ repoPath: f.root, base: "not-a-revision" }));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("Core's working-tree snapshot stays identical to the CLI's copy until the CLI imports it (#331)", () => {
  const body = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8").replace(/\r\n/g, "\n")
    .replace(/^(?:\/\/.*\n)+/, "").trim();
  assert.equal(body("src/git/working-tree.ts"), body("packages/diffci-cli/src/client/working-tree.ts"));
});
