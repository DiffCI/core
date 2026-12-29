// SPDX-License-Identifier: MIT
/**
 * Tests that reach a change through a component whose imports DiffCI does not read (#584).
 *
 * `.svelte`, `.astro` and `.mdx` files are graph leaves: the test that imports one is known, what the
 * component imports is not. Without a fallback, such a test was left out of a SELECTIVE plan silently.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import type { GitDelta } from "../../src/git/types.js";

const json = JSON.stringify;
const BASE: Record<string, string> = {
  "package.json": json({ name: "app", type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.12", svelte: "5.0.0", astro: "5.0.0" } }),
  "tsconfig.json": json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "es2022", strict: true, baseUrl: ".", paths: { "@/*": ["src/*"] } }, include: ["src"] }),
  "src/lib/price.ts": "export const price = (n: number) => n * 2;\n",
  "src/lib/price.test.ts": "import { it } from 'vitest'; import { price } from './price'; it('p', () => { price(1); });\n",
  "src/lib/other.ts": "export const other = 1;\n",
  "src/lib/other.test.ts": "import { it } from 'vitest'; import { other } from './other'; it('o', () => { other; });\n",
};
const testOf = (component: string) => `import { it } from 'vitest'; import Card from '${component}'; it('c', () => { Card; });\n`;
const svelte = (script: string, markup = "<p>card</p>") => `<script lang="ts">\n${script}\n</script>\n\n${markup}\n`;

async function plan(files: Record<string, string>, ...changed: string[]) {
  const root = mkdtempSync(join(tmpdir(), "diffci-components-"));
  try {
    const all = { ...BASE, ...files };
    for (const [path, content] of Object.entries(all)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const graph = await buildDependencyGraph({ repoPath: root });
    const delta: GitDelta = {
      baseSha: "base", headSha: "head", files: changed.map((path) => ({ path, changeType: "modified" })), directories: [],
      summary: { total: changed.length, added: 0, modified: changed.length, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
      analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
    };
    const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile, { repositoryFiles: new Set(Object.keys(all)), readRepositoryFile: (path) => all[path] });
    const result = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta, impact, profile: graph.profile });
    return { mode: result.mode, tests: [...result.selectedTests].sort(), reasons: impact.fallbackReasons };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const IMPORT = "import { price } from './price';";
const BODIES: Record<string, string> = { svelte: svelte(IMPORT), astro: `---\n${IMPORT}\n---\n<p>card</p>\n`, mdx: `${IMPORT}\n\n# Card\n` };
const REASON = "Tests load components whose imports DiffCI does not read";
const PRICE = "src/lib/price.ts", OTHER = "src/lib/other.ts", CARD_TEST = "src/lib/Card.test.ts", OTHER_TEST = "src/lib/other.test.ts";
type Result = Awaited<ReturnType<typeof plan>>;
const full = (result: Result) => {
  assert.equal(result.mode, "FULL", JSON.stringify(result));
  assert.ok(result.reasons.some((reason) => reason.startsWith(REASON)), JSON.stringify(result.reasons));
};
const narrow = (result: Result, tests: string[]) => assert.deepEqual(result, { mode: "SELECTIVE", tests, reasons: [] });

describe("tests that reach a change through an unread component", () => {
  for (const [extension, body] of Object.entries(BODIES)) {
    it(`falls back for a file a .${extension} component imports, and narrows any other change`, async () => {
      const files = { [`src/lib/Card.${extension}`]: body, [CARD_TEST]: testOf(`./Card.${extension}`) };
      const changed = await plan(files, PRICE);
      full(changed);
      assert.ok(changed.reasons[0]!.includes(`src/lib/Card.${extension}`));
      narrow(await plan(files, OTHER), [OTHER_TEST]);
    });
  }

  it("still selects the test of a .vue component, whose imports are read", async () => {
    const files = { "src/lib/Card.vue": `<script setup lang="ts">\n${IMPORT}\n</script>\n<template><p /></template>\n`, [CARD_TEST]: testOf("./Card.vue") };
    narrow(await plan(files, PRICE), [CARD_TEST, "src/lib/price.test.ts"]);
  });

  it("selects the importing test when the component itself changes, and falls back for .mdx", async () => {
    narrow(await plan({ "src/lib/Card.svelte": BODIES.svelte!, [CARD_TEST]: testOf("./Card.svelte") }, "src/lib/Card.svelte"), [CARD_TEST]);
    full(await plan({ "src/lib/Card.mdx": BODIES.mdx!, [CARD_TEST]: testOf("./Card.mdx") }, "src/lib/Card.mdx"));
  });

  it("follows components and code a component imports", async () => {
    const nested = { "src/lib/Card.svelte": svelte("import { inner } from './inner';"), "src/lib/inner.ts": "import Inner from './Inner.svelte'; export const inner = Inner;\n", "src/lib/Inner.svelte": svelte(IMPORT), [CARD_TEST]: testOf("./Card.svelte") };
    full(await plan(nested, PRICE));
    full(await plan(nested, "src/lib/inner.ts"));
    narrow(await plan(nested, OTHER), [OTHER_TEST]);
    // What the imported file depends on counts too.
    full(await plan({ ...nested, "src/lib/rate.ts": "export const rate = 2;\n", [PRICE]: "import { rate } from './rate'; export const price = (n: number) => n * rate;\n" }, "src/lib/rate.ts"));
  });

  it("resolves aliases on both sides of the component", async () => {
    for (const alias of ["$lib/Card.svelte", "@/lib/Card.svelte"]) for (const target of ["$lib/price", "@/lib/price", "./price.js"]) {
      const files = { "src/lib/Card.svelte": svelte(`import { price } from "${target}";`), [CARD_TEST]: testOf(alias) };
      full(await plan(files, PRICE));
      narrow(await plan(files, OTHER), [OTHER_TEST]);
    }
  });

  it("reads lazy imports and paths in markup", async () => {
    for (const body of [svelte("", "{#await import('./price') then m}{m.price(1)}{/await}"), "<script lang=\"ts\" src=\"./price.ts\"></script>\n", "<script src=price.ts></script>\n"]) {
      const files = { "src/lib/Card.svelte": body, [CARD_TEST]: testOf("./Card.svelte") };
      full(await plan(files, PRICE));
      narrow(await plan(files, OTHER), [OTHER_TEST]);
    }
  });

  it("covers the component's directory when an import cannot be followed", async () => {
    const elsewhere = { "tools/run.ts": "export const run = 1;\n", "tools/run.test.ts": "import { it } from 'vitest'; import { run } from './run'; it('r', () => { run; });\n" };
    for (const script of ["import x from './missing';", "const load = (name: string) => import(name);", "const all = import.meta.glob('./*.ts');", "import x from '$parts/x';"]) {
      const files = { ...elsewhere, "src/lib/Card.svelte": svelte(script), [CARD_TEST]: testOf("./Card.svelte") };
      full(await plan(files, OTHER));
      narrow(await plan(files, "tools/run.ts"), ["tools/run.test.ts"]);
    }
    // The test names a component through an alias DiffCI cannot see.
    full(await plan({ "src/lib/Card.svelte": BODIES.svelte!, [CARD_TEST]: testOf("$parts/Card.svelte") }, PRICE));
  });

  it("does not hold back components that no test loads or that import only packages", async () => {
    const priceTest = ["src/lib/price.test.ts"];
    narrow(await plan({ "src/lib/Card.svelte": BODIES.svelte! }, PRICE), priceTest);
    narrow(await plan({ "src/lib/Card.svelte": svelte("import { onMount } from 'svelte'; import { browser } from '$app/environment'; import fs from 'node:fs';"), [CARD_TEST]: testOf("./Card.svelte") }, PRICE), priceTest);
    // Nor documentation pages, also when a runner configuration hides what the tests load.
    const docs = { "docs/guide.mdx": "import Tabs from './Tabs.astro';\n\n# Guide\n", "docs/Tabs.astro": "<p />\n" };
    for (const config of ["export default { test: {} };", "export default { test: { setupFiles: files() } };"]) {
      assert.ok(!(await plan({ ...docs, "vitest.config.ts": config }, "docs/guide.mdx")).reasons.some((reason) => reason.startsWith(REASON)), config);
    }
    // An import shown in an MDX code block is an example.
    narrow(await plan({ "src/lib/Card.mdx": "# Use it\n\n```ts\nimport x from './your-file';\n```\n", [CARD_TEST]: testOf("./Card.mdx") }, PRICE), priceTest);
  });
});
