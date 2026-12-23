// SPDX-License-Identifier: MIT
// Gitignored build output on disk must not change which tests a source change selects (2026-12-23).
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { GitDelta } from "../../src/git/types.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

function delta(path: string): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType: "modified" }], directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

async function select(files: Record<string, string>, changed: string, tracked: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "diffci-built-output-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    if (tracked.length) {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      execFileSync("git", ["add", "--force", "--", ...tracked], { cwd: root, stdio: "ignore" });
    }
    const graph = await buildDependencyGraph({ repoPath: root, excludeDirs: ["node_modules", ".next", "dist", "build"] });
    const impact = new ImpactAnalyzer().analyze(delta(changed), graph, graph.profile);
    return { tests: impact.affectedTests.map((test) => test.path).sort(), fallback: impact.fallbackReasons };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const tests: Record<string, (out: string) => string> = {
  "a spawned entry point": (out) => [
    "import { spawnSync } from 'node:child_process';",
    "import { dirname, join } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    `const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', '${out}', 'cli.js');`,
    "spawnSync(process.execPath, [CLI]);",
    "",
  ].join("\n"),
  "a static import": (out) => `import '../${out}/cli.js';\n`,
  "a dynamic import": (out) => `await import('../${out}/cli.js');\n`,
  "a require": (out) => `const cli = require('../${out}/cli.js');\ncli;\n`,
};

function fixture(prefix: string, out: string, test: string, built: boolean): Record<string, string> {
  const compiled = { "cli.js": "import { verify } from './verify.js';\nverify();\n", "verify.js": "export function verify() {}\n" };
  return {
    ".gitignore": `${out}/\n`,
    ...(prefix ? { "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"], scripts: { test: "node --test" } }) } : {}),
    [`${prefix}package.json`]: JSON.stringify({ name: "a", type: "module", scripts: { test: "node --test" } }),
    [`${prefix}tsconfig.json`]: JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowJs: true }, include: ["src", "test"] }),
    [`${prefix}src/cli.ts`]: "import { verify } from './verify.js';\nverify();\n",
    [`${prefix}src/verify.ts`]: "export function verify() {}\n",
    [`${prefix}test/cli.test.ts`]: test,
    [`${prefix}test/other.test.ts`]: "export {};\n",
    ...(built ? Object.fromEntries(Object.entries(compiled).map(([name, content]) => [`${prefix}${out}/${name}`, content])) : {}),
  };
}

describe("gitignored build output", () => {
  for (const [name, source] of Object.entries(tests)) {
    it(`${name} of it selects the test whether or not it was built`, async () => {
      for (const prefix of ["", "packages/a/"]) for (const out of ["dist-client", "dist", "lib"]) {
        for (const built of [false, true]) {
          const { tests: selected, fallback } = await select(fixture(prefix, out, source(out), built), `${prefix}src/verify.ts`);
          assert.deepEqual(selected, [`${prefix}test/cli.test.ts`], `${prefix}${out}, ${built ? "built" : "not built"}`);
          assert.deepEqual(fallback, []);
        }
      }
    });
  }

  it("keeps the edges of the generated file's own imports", async () => {
    const files = fixture("packages/a/", "generated", "import '../generated/cli.js';\n", true);
    files["packages/a/generated/cli.js"] = "import '../../b/src/shared.js';\n";
    files["packages/b/package.json"] = JSON.stringify({ name: "b", type: "module" });
    files["packages/b/src/shared.js"] = "export const shared = 1;\n";
    assert.deepEqual((await select(files, "packages/b/src/shared.js")).tests, ["packages/a/test/cli.test.ts"]);
  });

  it("a file Git tracks despite an ignore rule is source", async () => {
    const files = fixture("", "lib", "import '../lib/cli.js';\n", true);
    const committed = ["lib/cli.js", "lib/verify.js"];
    assert.deepEqual((await select(files, "src/verify.ts", committed)).tests, [], "the committed file does not come from src/");
    assert.deepEqual((await select(files, "lib/verify.js", committed)).tests, ["test/cli.test.ts"]);
  });
});
