// SPDX-License-Identifier: MIT
/**
 * Svelte and Astro imports as dependency edges (#585). A component whose scripts are read and resolved
 * narrows like a module; one with anything uncertain keeps the #584 rule: a change it may load runs the full suite.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { analyzeCheckout } from "../../src/analyze.js";
import { componentScript, configurationAddsImports } from "../../src/repo/component-scripts.js";

const test = (module: string) => `import { expect, test } from "vitest";\nimport * as subject from "${module}";\ntest("it", () => expect(subject).toBeDefined());\n`;

async function planChange(files: Record<string, string>, change: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "diffci-components-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8" }).trim();
  const write = (entries: Record<string, string>) => {
    for (const [path, content] of Object.entries(entries)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
  };
  const commit = (message: string) => { git("add", "-A"); git("commit", "-qm", message); return git("rev-parse", "HEAD"); };
  try {
    write(files);
    git("init", "-q");
    const base = commit("base");
    write(change);
    const { plan } = await analyzeCheckout({ repoPath: root, base, head: commit("change") });
    return { mode: plan.mode, tests: [...plan.selectedTests].sort(), reasons: plan.fallbackReasons };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const shop = (extra: Record<string, string>): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "shop", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "3.0.0", svelte: "5.0.0", astro: "5.0.0", clsx: "2.0.0" } }),
  "src/price.ts": "export const price = 1;\n",
  "src/other.ts": "export const other = 1;\n",
  "src/other.test.ts": test("./other"),
  ...extra,
});
const PRICE = { "src/price.ts": "export const price = 2;\n" }, OTHER = { "src/other.ts": "export const other = 2;\n" };
const svelte = (script: string, rest = "<p>hi</p>") => `<script lang="ts">\n${script}\n</script>\n${rest}\n`;

describe("Svelte and Astro imports narrow a plan (#585)", { concurrency: 4 }, () => {
  const readable: Record<string, Record<string, string>> = {
    "a Svelte instance script": { "src/Card.svelte": svelte('import clsx from "clsx";\nimport { price } from "./price";') },
    "a Svelte module script beside an instance script": { "src/Card.svelte": `<script module>\n  import { price } from "./price";\n</script>\n<script>\n  let a = 1;\n</script>\n{a}\n` },
    "generic attributes holding a >": { "src/Card.svelte": `<script lang="ts" generics="T extends Record<string, number>">\n  import { price } from "./price";\n</script>\n` },
    "a component imported by a component": { "src/Card.svelte": svelte('import Inner from "./Inner.svelte";', "<Inner />"), "src/Inner.svelte": svelte('import { price } from "./price";') },
    "a rune module": { "src/Card.svelte": svelte('import { s } from "./state.svelte";'), "src/state.svelte.ts": 'import { price } from "./price";\nexport const s = $state(price);\n' },
    "a component beside a module of the same name": { "src/Card.svelte": svelte('import { price } from "./price";'), "src/Card.svelte.ts": "export const helper = 1;\n" },
    "SvelteKit modules and generated types": { "src/Card.svelte": svelte('import { page } from "$app/state";\nimport type { PageData } from "./$types";\nimport { price } from "./price";') },
    "the standard preprocessor": { "svelte.config.js": 'import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";\nexport default { preprocess: vitePreprocess() };\n', "src/Card.svelte": svelte('import { price } from "./price";') },
    "Astro frontmatter": { "src/Card.astro": '---\nimport { price } from "./price";\nif (!price) return;\n---\n<p>{price}</p>\n' },
    "an Astro client script": { "src/Card.astro": '<p>hi</p>\n<script>\n  import { price } from "./price";\n</script>\n' },
  };
  for (const [name, files] of Object.entries(readable)) {
    it(name, async () => {
      const card = Object.keys(files).some((path) => path === "src/Card.astro") ? "./Card.astro" : "./Card.svelte";
      const repo = shop({ ...files, "src/Card.test.ts": test(card) });
      const [hit, miss] = await Promise.all([planChange(repo, PRICE), planChange(repo, OTHER)]);
      assert.deepEqual([hit.mode, hit.tests], ["SELECTIVE", ["src/Card.test.ts"]], JSON.stringify(hit));
      assert.deepEqual([miss.mode, miss.tests], ["SELECTIVE", ["src/other.test.ts"]], JSON.stringify(miss));
    });
  }

  it("selects the tests that reach a changed component through another one", async () => {
    const files = shop({ "src/Card.svelte": svelte('import Inner from "./Inner.svelte";', "<Inner />"), "src/Inner.svelte": "<p>a</p>\n", "src/Card.test.ts": test("./Card.svelte") });
    const inner = await planChange(files, { "src/Inner.svelte": "<p>b</p>\n" });
    assert.deepEqual([inner.mode, inner.tests], ["SELECTIVE", ["src/Card.test.ts"]], JSON.stringify(inner));
  });
});

describe("a change an uncertain component may load is never narrowed away (#585)", { concurrency: 4 }, () => {
  const uncertain: Record<string, Record<string, string>> = {
    "an alias nothing declares": { "src/Card.svelte": svelte('import { other } from "$shared/other";') },
    "a missing file": { "src/Card.svelte": svelte('import { gone } from "./generated";') },
    "a computed import": { "src/Card.svelte": svelte("const load = (name) => import(name);") },
    "an import in markup": { "src/Card.svelte": svelte("let a;", '{#await import("./other") then m}{m.other}{/await}') },
    "an external script": { "src/Card.svelte": '<script src="./other.ts"></script>\n' },
    "another script language": { "src/Card.svelte": '<script lang="coffee">\nimport { other } from "./other"\n</script>\n' },
    "a syntax error": { "src/Card.svelte": svelte("import { other from './other';") },
    "Astro.glob": { "src/Card.astro": '---\nconst all = await Astro.glob("./*.ts");\n---\n{all.length}\n' },
  };
  for (const [name, files] of Object.entries(uncertain)) {
    it(name, async () => {
      const card = files["src/Card.astro"] ? "./Card.astro" : "./Card.svelte";
      const result = await planChange(shop({ ...files, "src/Card.test.ts": test(card) }), OTHER);
      assert.ok(result.mode === "FULL" || result.tests.includes("src/Card.test.ts"), JSON.stringify(result));
    });
  }
});

describe("componentScript", () => {
  it("refuses what could hide an import", () => {
    for (const text of ["{'<!--'}<script>import './a'</script> -->", "<script>let a = 1;", "<script />", "<style>a { background: url(./a.png) }</style>", "<img src=\"$lib/a.png\" />"]) {
      assert.equal(componentScript("A.svelte", text), undefined, text);
    }
    assert.equal(componentScript("A.astro", "<p/>\n---\nimport './a'\n---\n"), undefined);
  });
  it("reads a component without scripts, and skips data blocks", () => {
    assert.equal(componentScript("A.svelte", "<p>hello</p>"), "");
    assert.equal(componentScript("A.svelte", '<script type="application/ld+json">{"a": 1}</script>'), "");
    assert.equal(componentScript("A.astro", "---\n---\n<p/>"), "");
  });
  it("accepts only the standard preprocessors", () => {
    for (const config of ["export default { kit: {} }", "export default { preprocess: [vitePreprocess({ script: true }), mdsvex()] }", 'import preprocess from "svelte-preprocess";\nexport default { preprocess: preprocess() }']) assert.equal(configurationAddsImports(config), false, config);
    for (const config of ["export default { preprocess }", "export default { preprocess: [vitePreprocess(), custom()] }", 'import AutoImport from "unplugin-auto-import/vite"', "sveltePreprocess({ prependData: '@use \"x\"' })"]) assert.equal(configurationAddsImports(config), true, config);
  });
});
