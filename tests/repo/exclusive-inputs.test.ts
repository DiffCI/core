// SPDX-License-Identifier: MIT
// `exclusive` declared inputs (2026-12-11): the declared tests are the only readers of a non-code file, so a
// name as common as "package.json" stops selecting every test whose code happens to name some manifest.
import { strict as assert } from "node:assert";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { analyzeGitDelta } from "../../src/git/git-diff.js";
import { repositoryFileReader } from "../../src/repo/file-references.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

function write(dir: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
}

const member = (fields: Record<string, unknown> = {}) => JSON.stringify({ name: "@fx/a", version: "1.0.0", type: "module", scripts: { build: "tsc" }, ...fields }, null, 2);
const files = {
  "package.json": JSON.stringify({ name: "fixture", private: true, type: "module", workspaces: ["packages/*"], scripts: { test: "node --test" } }, null, 2),
  "packages/a/package.json": member(),
  "packages/a/src/index.js": "export const a = 1;\n",
  // Reads its own package's manifest: a real reader.
  "packages/a/tests/version.test.js": `import { readFileSync } from "node:fs";\nimport test from "node:test";\ntest("v", () => JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);\n`,
  // Reads whatever manifest it is pointed at: names "package.json" without reading packages/a's.
  "src/manifests.js": `import { readFileSync } from "node:fs";\nimport { join } from "node:path";\nexport const manifest = (root) => JSON.parse(readFileSync(join(root, "package.json"), "utf8"));\n`,
  "src/manifests.test.js": `import { manifest } from "./manifests.js";\nimport test from "node:test";\ntest("m", () => manifest);\n`,
};

async function bump(declaration: unknown, change: Record<string, string> = { "packages/a/package.json": member({ version: "1.1.0" }) }) {
  const dir = join(tmpdir(), `diffci-exclusive-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  try {
    execSync("git init --quiet && git config user.email t@diffci.local && git config user.name t && git config core.autocrlf false", { cwd: dir });
    write(dir, { ...files, ...(declaration === undefined ? {} : { "diffci.json": JSON.stringify(declaration) }) });
    execSync("git add -A && git commit --quiet -m base", { cwd: dir });
    const baseSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    write(dir, change);
    execSync("git add -A && git commit --quiet -m head", { cwd: dir });
    const headSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    const delta = await analyzeGitDelta({ repoPath: dir, baseSha, headSha });
    assert.ok(delta.success);
    const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
    return new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const tests = (impact: Awaited<ReturnType<typeof bump>>) => impact.affectedTests.map((t) => t.path).sort();
const exclusive = (testGlobs: string[], extra: Record<string, unknown> = {}) => ({ inputs: [{ files: ["packages/a/package.json"], tests: testGlobs,
  exclusive: true, because: "src/manifests.js reads the manifests of the repositories it is given", ...extra }] });

describe("exclusive declared inputs", () => {
  it("selects every test whose code names the basename when nothing is declared", async () => {
    const impact = await bump(undefined);
    assert.deepEqual(impact.fallbackReasons, []);
    assert.deepEqual(tests(impact), ["packages/a/tests/version.test.js", "src/manifests.test.js"]);
  });

  it("adds to the readers found by name without exclusive", async () => {
    const impact = await bump({ inputs: [{ files: ["packages/a/package.json"], tests: ["packages/a/tests/**"] }] });
    assert.deepEqual(tests(impact), ["packages/a/tests/version.test.js", "src/manifests.test.js"]);
  });

  it("selects only the declared tests with exclusive, and says why", async () => {
    const impact = await bump(exclusive(["packages/a/tests/**"]));
    assert.deepEqual(impact.fallbackReasons, []);
    assert.deepEqual(tests(impact), ["packages/a/tests/version.test.js"]);
    assert.ok(impact.evidence.some((e) => e.reason === "DECLARED_INPUT" && /read only by its declared tests: src\/manifests\.js reads/.test(e.message)));
  });

  it("does not stand in when its tests match nothing: the stale declaration falls back", async () => {
    const impact = await bump(exclusive(["packages/gone/**"]));
    assert.ok(impact.fallbackReasons.length > 0);
    assert.ok(!impact.evidence.some((e) => /read only by its declared tests/.test(e.message)));
  });

  it("leaves script edits to the manifest rules", async () => {
    const impact = await bump(exclusive(["packages/a/tests/**"]), { "packages/a/package.json": member({ version: "1.1.0", scripts: { build: "tsc -b" } }) });
    assert.equal(impact.fallbackReasons.length, 1);
  });

  it("still selects a source file's dependents", async () => {
    const impact = await bump({ inputs: [{ files: ["src/manifests.js"], tests: ["packages/a/tests/**"], exclusive: true, because: "test" }] },
      { "src/manifests.js": `import { readFileSync } from "node:fs";\nimport { join } from "node:path";\nexport const manifest = (root) => JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name;\n` });
    assert.ok(tests(impact).includes("src/manifests.test.js"));
  });
});
