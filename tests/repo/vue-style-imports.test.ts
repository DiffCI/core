// SPDX-License-Identifier: MIT
/**
 * `<style lang="scss">` blocks no longer block the whole component (#479). The `@use`, `@forward` and
 * `@import` targets inside the block become the component's asset dependencies; a package, an alias or
 * a computed target still blocks.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import type { GitDelta } from "../../src/git/types.js";

const base: Record<string, string> = {
  "package.json": '{"private":true}',
  "pnpm-lock.yaml": "lockfileVersion: 9",
  "diffci.json": JSON.stringify({ vue: { packageRoot: "packages/ui", testConfig: "vitest.config.ts" } }),
  "packages/ui/package.json": '{"devDependencies":{"vitest":"1","vue":"3","sass":"1"}}',
  "packages/ui/vitest.config.ts": 'import {defineConfig} from "vitest/config"; export default defineConfig({test:{include:["tests/**/*.test.ts"]}});',
  "packages/ui/src/value.ts": "export const value = 1;",
  "packages/ui/src/styles/_vars.scss": "$c: red;\n",
  "packages/ui/src/styles/_deep.scss": "@use 'vars';\n",
  "packages/ui/tests/child.test.ts": 'import Child from "../src/Child.vue"; export const child = Child;',
  "packages/ui/tests/other.test.ts": "export const other = 1;",
};

function child(style: string): Record<string, string> {
  return { "packages/ui/src/Child.vue": `<script setup lang="ts">import {value} from "./value"</script><template>{{value}}</template>\n${style}` };
}

function fixture(extra: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "diffci-vue-style-"));
  for (const [path, text] of Object.entries({ ...base, ...extra })) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  return root;
}

function delta(path: string): GitDelta {
  return { baseSha: "base", headSha: "head", files: [{ path, changeType: "modified" }], directories: [], summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 }, analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false } };
}

async function plan(extra: Record<string, string>, changed: string) {
  const root = fixture(extra);
  try {
    const result = await buildDependencyGraph({ repoPath: root });
    const impact = new ImpactAnalyzer().analyze(delta(changed), result, result.profile);
    return { blockers: result.adapterBlockers ?? [], impact, tests: impact.affectedTests.map((t) => t.path).sort() };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("a scss style block with a relative @use does not block the component", async () => {
  const { blockers, impact, tests } = await plan(child('<style lang="scss">\n@use "./styles/vars";\n.a { color: $c; }\n</style>'), "packages/ui/src/value.ts");
  assert.deepEqual(blockers, []);
  assert.equal(impact.fallbackRequired, false);
  assert.deepEqual(tests, ["packages/ui/tests/child.test.ts"]);
});

test("a partial the scss block uses, directly or through another partial, selects the component's tests", async () => {
  const extra = child('<style lang="scss" scoped>\n@use "./styles/deep";\n</style>');
  for (const changed of ["packages/ui/src/styles/_deep.scss", "packages/ui/src/styles/_vars.scss"]) {
    const { blockers, tests } = await plan(extra, changed);
    assert.deepEqual(blockers, []);
    assert.deepEqual(tests, ["packages/ui/tests/child.test.ts"], changed);
  }
});

test("less and sass blocks, builtins and a scss block with no imports pass", async () => {
  for (const style of ['<style lang="less">\n@import "./styles/vars";\n</style>'.replace("vars", "vars.scss"), '<style lang="scss">\n@use "sass:math";\n.a { width: math.div(1, 2); }\n</style>', '<style lang="scss">.a { color: red; }</style>']) {
    const { blockers } = await plan(child(style), "packages/ui/src/value.ts");
    assert.deepEqual(blockers, [], style);
  }
});

test("a package, an alias, a missing file and a computed target still block", async () => {
  for (const style of ['@use "bootstrap/scss/variables";', '@use "@/styles/vars";', '@use "./styles/missing";', '@import "./styles/#{$theme}";']) {
    const { blockers } = await plan(child(`<style lang="scss">\n${style}\n</style>`), "packages/ui/src/value.ts");
    assert.ok(blockers.some((b) => b.includes("style imports")), `${style}: ${blockers.join()}`);
  }
});

test("a script or template preprocessor still blocks", async () => {
  const { blockers } = await plan({ "packages/ui/src/Child.vue": '<template lang="pug">div</template>' }, "packages/ui/src/value.ts");
  assert.ok(blockers.some((b) => b.includes("preprocessor") || b.includes("template")), blockers.join());
});
