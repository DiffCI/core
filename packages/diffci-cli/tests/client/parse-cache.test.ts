import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import * as importExtraction from "@diffci.com/core/repo/import-ref-extraction";
import type { DependencyGraphResult } from "@diffci.com/core/repo/types";
import { observe } from "../../src/client/observe.js";
import { parseCacheDirectory, pruneParseCache } from "../../src/client/parse-cache.js";

function withRoot(run: (root: string) => void): void {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "diffci-parse-cache-")));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

it("uses the DiffCI home directory, except in CI, when turned off, or for a temporary checkout", () => withRoot((root) => {
  const repo = join(root, "repo"), temporary = join(root, "tmp"), home = join(root, "home");
  mkdirSync(repo); mkdirSync(join(temporary, "tree"), { recursive: true }); mkdirSync(join(root, "tmp-project"));
  const env = { DIFFCI_TELEMETRY_HOME: home };
  assert.equal(parseCacheDirectory(repo, env, temporary), join(home, "cache"));
  assert.equal(parseCacheDirectory(join(root, "tmp-project"), env, temporary), join(home, "cache"));
  assert.equal(parseCacheDirectory(repo, { ...env, CI: "false" }, temporary), join(home, "cache"));
  assert.equal(parseCacheDirectory(repo, { ...env, CI: "true" }, temporary), undefined);
  assert.equal(parseCacheDirectory(repo, { ...env, TF_BUILD: "True" }, temporary), undefined);
  assert.equal(parseCacheDirectory(repo, { ...env, DIFFCI_PARSE_CACHE: "0" }, temporary), undefined);
  assert.equal(parseCacheDirectory(join(temporary, "tree"), env, temporary), undefined);
  assert.equal(parseCacheDirectory(join(root, "missing"), env, temporary), undefined);
}));

it("prunes only old parse cache files", () => withRoot((root) => {
  const id = "0123456789abcdef0123456789abcdef";
  const old = `import-refs-${id}.json`, leftover = `import-refs-${id}.json.123e4567-e89b-42d3-a456-426614174000.tmp`;
  const recent = `import-refs-${id.replace("0", "f")}.json`, other = "import-refs-notes.json";
  const past = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
  for (const name of [old, leftover, recent, other]) writeFileSync(join(root, name), "{}");
  for (const name of [old, leftover, other]) utimesSync(join(root, name), past, past);
  pruneParseCache(root);
  assert.deepEqual(readdirSync(root).sort(), [recent, other].sort());
  pruneParseCache(join(root, "missing"));
}));

// PARSE_CACHE_VERSION stays the same across releases because Core hashes the extractor's source into every key. That
// covers the extractor only while it is one file: parsing code moved to another module would need its own key.
it("relies on an extractor that loads no other DiffCI module", () => {
  const source = readFileSync(fileURLToPath(import.meta.resolve("@diffci.com/core/repo/import-refs")), "utf8");
  const modules = [...source.matchAll(/^import .*?from "([^"]+)";/gm)].map((match) => match[1]!);
  assert.ok(modules.includes("typescript"));
  assert.deepEqual(modules.filter((name) => name !== "typescript" && !name.startsWith("node:")), []);
});

it("reuses parsed imports between runs and builds the same graph", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "diffci-parse-cache-")));
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  try {
    const repoPath = join(root, "repo"), home = join(root, "home"), temporary = join(root, "tmp");
    mkdirSync(temporary);
    // The fixture must not count as a temporary checkout.
    for (const name of Object.keys(saved)) process.env[name] = temporary;
    const write = (path: string, text: string) => { const file = join(repoPath, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@diffci.local", "-c", "core.autocrlf=false", ...args], { cwd: repoPath, encoding: "utf8" }).trim();
    write("package.json", JSON.stringify({ name: "fixture", devDependencies: { vitest: "^1.0.0" }, scripts: { test: "vitest run" } }));
    write("tsconfig.json", JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "bundler" }, include: ["src", "test"] }));
    write("src/alpha.ts", "export const alpha = 1;\n");
    write("src/beta.ts", "export const beta = 1;\n");
    write("test/alpha.test.ts", "import { alpha } from '../src/alpha.js';\nalpha;\n");
    write("test/beta.test.ts", "import { beta } from '../src/beta.js';\nbeta;\n");
    git("init", "--quiet"); git("add", "-A"); git("commit", "--quiet", "-m", "initial");
    const base = git("rev-parse", "HEAD");
    write("src/alpha.ts", "export const alpha = 2;\n");
    git("add", "-A"); git("commit", "--quiet", "-m", "alpha");

    const run = async (extra: Record<string, string> = {}, checkout = repoPath) => {
      let graph: DependencyGraphResult | undefined;
      const report = await observe({ repoPath: checkout, env: { DIFFCI_TELEMETRY_HOME: home, ...extra }, version: "test", baseOverride: base, headOverride: git("rev-parse", "HEAD"), onGraph: (result) => { graph = result; } });
      assert.equal(report.status, "OBSERVED", report.reason);
      const { performance, ...rest } = graph!;
      return { selected: report.result!.selectedTests, graph: JSON.stringify(rest), extraction: performance.importExtraction! };
    };
    const off = await run({ DIFFCI_PARSE_CACHE: "0" });
    assert.equal(existsSync(join(home, "cache")), false);
    const cold = await run();
    const warm = await run();
    assert.deepEqual([off.extraction.cacheHits, cold.extraction.cacheHits, warm.extraction.cacheHits], [0, 0, 4]);
    assert.deepEqual([cold.graph, warm.graph], [off.graph, off.graph]);
    assert.deepEqual(warm.selected, ["test/alpha.test.ts"]);

    // A temporary worktree, as verify --staged and the pre-push hook make, reads the repository's cache once the
    // bundled Core names the file after the repository. Before that it goes without, and either way leaves no file.
    const tree = join(temporary, "tree");
    git("worktree", "add", "--quiet", "--detach", tree);
    const isolated = await run({}, tree);
    assert.equal(isolated.extraction.cacheHits, "importRefCacheIdentity" in importExtraction ? 4 : 0);
    assert.deepEqual(isolated.selected, warm.selected);
    assert.equal(readdirSync(join(home, "cache")).length, 1);
    git("worktree", "remove", "--force", tree);

    const [file] = readdirSync(join(home, "cache"));
    writeFileSync(join(home, "cache", file!), "{damaged");
    const damaged = await run();
    assert.equal(damaged.extraction.cacheHits, 0);
    assert.equal(damaged.graph, off.graph);

    // An edited import is parsed again: beta's test now reaches alpha too.
    write("src/beta.ts", "import { alpha } from './alpha.js';\nexport const beta = alpha;\n");
    git("add", "-A"); git("commit", "--quiet", "-m", "beta imports alpha");
    const edited = await run();
    assert.equal(edited.extraction.cacheHits, 3);
    assert.deepEqual(edited.selected, ["test/alpha.test.ts", "test/beta.test.ts"]);
    assert.equal(edited.graph, (await run({ DIFFCI_PARSE_CACHE: "0" })).graph);
    assert.equal(git("status", "--porcelain"), "");
  } finally {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    rmSync(root, { recursive: true, force: true });
  }
});
