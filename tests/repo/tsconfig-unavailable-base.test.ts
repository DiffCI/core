// SPDX-License-Identifier: MIT
/**
 * A tsconfig whose base comes from a package that is not installed. Planning runs before an install, and six
 * of 24 public repositories measured on 2026-12-31 fell back on every commit because the package was named
 * through another file, through a node_modules path, or was a generated Nuxt base one directory up.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildDependencyGraph } from "../../src/repo/graph.js";

const json = (value: unknown) => JSON.stringify(value);
const REASON = "Invalid importer TypeScript configuration: packages/app/tsconfig.json";

async function blockers(files: Record<string, string>): Promise<{ global: string[]; scoped: Array<{ reason: string; directories: string[] }>; edges: string[] }> {
  const root = mkdtempSync(join(tmpdir(), "diffci-tsconfig-base-"));
  const all: Record<string, string> = {
    "package.json": json({ name: "root", private: true, workspaces: ["packages/*"], scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" } }),
    "packages/app/package.json": json({ name: "@x/app", version: "1.0.0" }),
    "packages/app/src/a.ts": "export const a = 1;\n",
    "packages/app/src/a.test.ts": "import { it } from 'vitest'; import { a } from '~/a'; it('a', () => { a; });\n",
    "packages/config/package.json": json({ name: "@x/config", version: "1.0.0" }),
    "packages/config/base.json": json({ extends: "./strict.json", compilerOptions: { module: "esnext", moduleResolution: "bundler" } }),
    "packages/config/strict.json": json({ compilerOptions: { strict: true } }),
    ...files,
  };
  try {
    for (const [rel, content] of Object.entries(all)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), content);
    }
    const graph = await buildDependencyGraph({ repoPath: root, excludeDirs: ["node_modules", ".git"] });
    return {
      global: (graph.adapterBlockers ?? []).filter((reason) => reason.startsWith("Invalid importer")),
      scoped: (graph.scopedAdapterBlockers ?? []).filter((blocker) => blocker.reason.startsWith("Invalid importer")).map(({ reason, directories, leafDirectories }) => ({ reason, directories: [...directories], ...(leafDirectories ? { leafDirectories } : {}) })),
      edges: graph.graph.transitiveDependentsOf("packages/app/src/a.ts"),
    };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const alias = { baseUrl: ".", paths: { "~/*": ["./src/*"] } };
const SETTINGS = "packages/app/tsconfig.settings.json";
const TSCONFIG = "packages/app/tsconfig.json";

for (const [name, files] of Object.entries<Record<string, string>>({
  "an npm package named by a local base": { [TSCONFIG]: json({ extends: "./tsconfig.settings.json" }), [SETTINGS]: json({ extends: "@tsconfig/node22/tsconfig.json", compilerOptions: alias }) },
  "a local base written without .json": { [TSCONFIG]: json({ extends: "./tsconfig.settings" }), [SETTINGS]: json({ extends: "@tsconfig/node22/tsconfig.json", compilerOptions: alias }) },
  "a workspace package named by a local base": { [TSCONFIG]: json({ extends: "./tsconfig.settings.json" }), [SETTINGS]: json({ extends: "@x/config/base.json", compilerOptions: alias }) },
  "an empty files list (#610)": { [TSCONFIG]: json({ files: [], compilerOptions: alias }) },
  "an empty files list beside an npm base (#610)": { [TSCONFIG]: json({ extends: "@tsconfig/node22/tsconfig.json", files: [], compilerOptions: alias }) },
  "a path into node_modules": { [TSCONFIG]: json({ extends: "./node_modules/@x/config/base.json", compilerOptions: alias }) },
})) {
  test(`${name} does not block the repository, and the local aliases still resolve`, async () => {
    const result = await blockers(files);
    assert.deepEqual({ global: result.global, scoped: result.scoped }, { global: [], scoped: [] });
    assert.deepEqual(result.edges, ["packages/app/src/a.test.ts"]);
  });
}

for (const [name, files] of Object.entries<Record<string, string>>({
  "a workspace base that states aliases": { [TSCONFIG]: json({ extends: "./tsconfig.settings.json" }), [SETTINGS]: json({ extends: "@x/config/base.json" }), "packages/config/base.json": json({ compilerOptions: alias }) },
  "aliases one step further inside the workspace base": { [TSCONFIG]: json({ extends: "@x/config/base.json" }), "packages/config/strict.json": json({ compilerOptions: alias }) },
  "a missing local base": { [TSCONFIG]: json({ extends: "./missing.json" }) },
  "a missing local base beside a package named further up": { [TSCONFIG]: json({ extends: ["./tsconfig.settings.json", "./missing.json"] }), [SETTINGS]: json({ extends: "@tsconfig/node22/tsconfig.json" }) },
  "an option value TypeScript rejects": { [TSCONFIG]: json({ extends: "./tsconfig.settings.json", compilerOptions: { moduleResolution: "nonsense" } }), [SETTINGS]: json({ extends: "@tsconfig/node22/tsconfig.json" }) },
})) {
  test(`${name} still requires full validation`, async () => {
    assert.deepEqual((await blockers(files)).global, [REASON]);
  });
}

test("a generated Nuxt base one directory up is confined to its app", async () => {
  const result = await blockers({
    [TSCONFIG]: json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", ...alias } }),
    "packages/web/package.json": json({ name: "@x/web", version: "1.0.0" }),
    "packages/web/server/tsconfig.json": json({ extends: "../.nuxt/tsconfig.server.json" }),
    "packages/web/server/api.ts": "import { h } from './h';\nexport default () => h;\n",
    "packages/web/server/h.ts": "export const h = 1;\n",
  });
  assert.deepEqual(result.global, []);
  assert.deepEqual(result.scoped, [{ reason: "Invalid importer TypeScript configuration: packages/web/server/tsconfig.json", directories: [], leafDirectories: ["packages/web"] }]);
});

test("an empty files list does not hide another error in the same file (#610)", async () => {
  const result = await blockers({ [TSCONFIG]: json({ files: [], compilerOptions: { ...alias, moduleResolution: "nonsense" } }) });
  assert.ok([...result.global, ...result.scoped.map(({ reason }) => reason)].includes(REASON));
});
