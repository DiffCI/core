// SPDX-License-Identifier: MIT
/**
 * What SvelteKit does without an import (#585): the aliases in the gitignored `.svelte-kit/tsconfig.json`, and
 * the files the router loads with a page.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { svelteKitAliases } from "../../src/repo/sveltekit.js";
import { planChanges, planCommit, test } from "./component-fixture.js";

const CONFIG = (kit: string, rest = "") => `import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";\n${rest}export default { preprocess: vitePreprocess(), kit: ${kit} };\n`;
const PRICE = "src/lib/price.ts", OTHER = "src/other.ts", CARD_TEST = "src/lib/Card.test.ts", OTHER_TEST = "src/other.test.ts";
const app = (extra: Record<string, string> = {}): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "app", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "3.0.0", svelte: "5.0.0", "@sveltejs/kit": "2.0.0", "@sveltejs/vite-plugin-svelte": "5.0.0" } }),
  "tsconfig.json": JSON.stringify({ extends: "./.svelte-kit/tsconfig.json", compilerOptions: { strict: true } }),
  "svelte.config.js": CONFIG("{}"),
  [PRICE]: "export const price = 1;\n",
  "src/lib/Card.svelte": '<script lang="ts">\nimport { price } from "$lib/price";\n</script>\n',
  [CARD_TEST]: test("$lib/Card.svelte"),
  [OTHER]: "export const other = 1;\n",
  [OTHER_TEST]: test("./other"),
  ...extra,
});
const narrow = (tests: string[]) => ({ mode: "SELECTIVE", tests, reasons: [] });

describe("SvelteKit aliases without the generated configuration", () => {
  const cases: Record<string, Record<string, string>> = {
    "$lib from a component": {},
    "a project without a tsconfig.json that extends it": { "tsconfig.json": "{}" },
    "$lib from a TypeScript module": { "src/lib/Card.svelte": "<p />\n", "src/use.ts": 'import { price } from "$lib/price";\nexport const use = price;\n', [CARD_TEST]: test("../use") },
    "a configured alias": { "svelte.config.js": CONFIG('{ alias: { $shop: "src/lib" } }'), "src/lib/Card.svelte": '<script>\nimport { price } from "$shop/price";\n</script>\n' },
    "an alias written with resolve()": { "svelte.config.js": CONFIG('{ alias: { "@shop/*": path.resolve("./src/lib/*") } }', 'import path from "node:path";\n'), "src/lib/Card.svelte": '<script>\nimport { price } from "@shop/price";\n</script>\n' },
  };
  for (const [name, files] of Object.entries(cases)) {
    it(name, async () => {
      const [hit, miss] = await planChanges(app(files), PRICE, OTHER);
      assert.deepEqual(hit, narrow([CARD_TEST]));
      assert.deepEqual(miss, narrow([OTHER_TEST]));
    });
  }

  it("plans a real commit", async () => {
    assert.deepEqual(await planCommit(app(), { [PRICE]: "export const price = 2;\n" }), narrow([CARD_TEST]));
  });

  it("requires full validation, and says what to run, when the aliases are computed", async () => {
    const [result] = await planChanges(app({ "svelte.config.js": CONFIG("{ alias: aliases() }", 'import { aliases } from "./aliases.js";\n'), "aliases.js": "export const aliases = () => ({});\n" }), PRICE);
    assert.equal(result!.mode, "FULL");
    assert.ok(result!.reasons.includes("SvelteKit path aliases are not known: svelte.config.js computes SvelteKit's `alias`; run `svelte-kit sync` before DiffCI, or full validation is required"), JSON.stringify(result));
  });

  it("uses the generated configuration when it is there", async () => {
    const generated = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", paths: { $lib: ["../src/lib"], "$lib/*": ["../src/lib/*"] } }, include: ["../src"] });
    const [hit] = await planChanges(app({ "svelte.config.js": CONFIG("{ alias: aliases() }"), ".svelte-kit/tsconfig.json": generated }), PRICE);
    assert.deepEqual(hit, narrow([CARD_TEST]));
  });

  it("reads only what the configuration states literally", () => {
    const read = (text: string, path = "svelte.config.js") => svelteKitAliases([{ path, text }]);
    assert.deepEqual(read("export default {};"), { paths: { $lib: "src/lib", "$lib/*": "src/lib/*" } });
    assert.deepEqual(read('/** @type {import("@sveltejs/kit").Config} */\nconst config = { kit: { files: { lib: "lib" } } };\nexport default config;').paths, { $lib: "lib", "$lib/*": "lib/*" });
    for (const text of ["export default make();", "export default { ...base };", "export default { kit };", "export default { kit: { ...base } };", "export default { kit: { alias: { ...more } } };", "export default { kit: { alias: { a: join('b') } } };", "export default { kit: { files: { lib: LIB } } };", "let config = {};\nexport default config;", "module.exports = {};"]) assert.ok(read(text).unknown, text);
    const plugin = (options: string) => read(`export default defineConfig(async () => ({ plugins: [sveltekit(${options})] }));`, "vite.config.ts");
    assert.equal(plugin('{ alias: { $shop: "src/shop" }, adapter: adapter() }').paths["$shop/*"], "src/shop/*");
    for (const options of ["options", "{ ...base }", "{ alias }", "{ alias: make() }"]) assert.ok(plugin(options).unknown, options);
    assert.equal(read("export default { plugins: [sveltekit()] };", "vite.config.ts").unknown, undefined);
  });
});

describe("SvelteKit 3 projects, configured in the Vite plugin", () => {
  const kit3 = (specifier: string, options = "", extra: Record<string, string> = {}): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "app", private: true, type: "module", imports: { "#lib/*": "./src/lib/*" }, scripts: { test: "vitest run" }, devDependencies: { vitest: "5.0.0", svelte: "5.0.0", "@sveltejs/kit": "3.0.0", "@sveltejs/vite-plugin-svelte": "7.0.0" } }),
    "tsconfig.json": JSON.stringify({ extends: "$app/tsconfig", compilerOptions: { strict: true }, include: ["src"] }),
    "vite.config.ts": `import { sveltekit } from "@sveltejs/kit/vite";\nimport { vitePreprocess } from "@sveltejs/vite-plugin-svelte";\nimport { defineConfig } from "vitest/config";\nexport default defineConfig({ plugins: [sveltekit({ ${options} preprocess: vitePreprocess() })] });\n`,
    [PRICE]: "export const price = 1;\n",
    "src/lib/Card.svelte": `<script lang="ts">\nimport { price } from "${specifier}";\n</script>\n`,
    [CARD_TEST]: test("#lib/Card.svelte"),
    "src/use.ts": `import { price } from "${specifier}";\nexport const use = price;\n`,
    "src/use.test.ts": test("./use"),
    [OTHER]: "export const other = 1;\n",
    [OTHER_TEST]: test("./other"),
    ...extra,
  });

  for (const [name, specifier, options] of [["#lib from package.json", "#lib/price.js", ""], ["an alias option", "$shop/price", 'alias: { $shop: "src/lib" },']] as const) {
    it(name, async () => {
      const [hit, miss] = await planChanges(kit3(specifier, options), PRICE, OTHER);
      assert.deepEqual(hit, narrow([CARD_TEST, "src/use.test.ts"]));
      assert.deepEqual(miss, narrow([OTHER_TEST]));
    });
  }

  it("requires full validation when the plugin's aliases are computed", async () => {
    const [result] = await planChanges(kit3("$shop/price", "alias: aliases(),"), PRICE);
    assert.equal(result!.mode, "FULL");
    assert.ok(result!.reasons.some((reason) => reason.startsWith("SvelteKit path aliases are not known: vite.config.ts computes SvelteKit's `alias`")), JSON.stringify(result));
  });

  it("requires full validation for a custom preprocessor in the plugin", async () => {
    const files = kit3("#lib/price.js");
    files["vite.config.ts"] = files["vite.config.ts"]!.replace("preprocess: vitePreprocess()", "preprocess: [mine()]");
    const [result] = await planChanges(files, OTHER);
    assert.equal(result!.mode, "FULL");
    assert.ok(result!.reasons[0]!.includes("vite.config.ts can add imports to it"), JSON.stringify(result));
  });
});

describe("files the SvelteKit router loads with a page", () => {
  const PAGE_TEST = "src/routes/shop/page.test.ts";
  const files = app({
    "src/routes/+layout.svelte": "<slot />\n",
    "src/routes/+layout.server.ts": 'import type { LayoutServerLoad } from "./$types";\nimport { rate } from "$lib/rate";\nexport const load: LayoutServerLoad = () => ({ rate });\n',
    "src/lib/rate.ts": "export const rate = 1;\n",
    "src/routes/shop/+page@.svelte": "<p />\n",
    "src/routes/shop/+page.ts": "export const load = () => ({});\n",
    "src/routes/shop/+page.server.ts": "export const load = () => ({});\n",
    "src/routes/shop/item/+page.ts": "export const load = () => ({});\n",
    "src/routes/shop/item/load.test.ts": test("./+page"),
    [PAGE_TEST]: test("./+page@.svelte"),
  });

  it("selects the page's tests for its load functions and the layouts above it", async () => {
    const changes = ["src/routes/shop/+page.ts", "src/routes/shop/+page.server.ts", "src/routes/+layout.svelte", "src/routes/+layout.server.ts", "src/lib/rate.ts"];
    for (const [index, result] of (await planChanges(files, ...changes)).entries()) assert.deepEqual(result, narrow([PAGE_TEST]), changes[index]);
  });

  it("does not link a page to another route's files", async () => {
    const [result] = await planChanges(files, "src/routes/shop/item/+page.ts");
    assert.deepEqual(result, narrow(["src/routes/shop/item/load.test.ts"]));
  });

  it("selects the page's tests when a file the router loaded is deleted", async () => {
    const result = await planCommit(files, { "src/routes/shop/+page.ts": undefined });
    assert.ok(result.mode === "FULL" || result.tests.includes(PAGE_TEST), JSON.stringify(result));
  });
});
