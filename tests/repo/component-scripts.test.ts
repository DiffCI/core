// SPDX-License-Identifier: MIT
/**
 * Svelte and Astro imports as dependency edges (#585). A component whose scripts are read and resolved
 * narrows like a module; one with anything uncertain keeps the #584 rule: a change it may load runs the full suite.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { componentScript, configurationAddsImports, configurationAddsMarkdownImports } from "../../src/repo/component-scripts.js";
import { planChanges, planCommit, test } from "./component-fixture.js";

const shop = (extra: Record<string, string>): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "shop", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "3.0.0", svelte: "5.0.0", astro: "5.0.0", clsx: "2.0.0" } }),
  "src/price.ts": "export const price = 1;\n",
  "src/other.ts": "export const other = 1;\n",
  "src/other.test.ts": test("./other"),
  ...extra,
});
const PRICE = "src/price.ts", OTHER = "src/other.ts";
const svelte = (script: string, rest = "<p>hi</p>") => `<script lang="ts">\n${script}\n</script>\n${rest}\n`;

describe("Svelte and Astro imports narrow a plan (#585)", () => {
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
      const [hit, miss] = await planChanges(repo, PRICE, OTHER);
      assert.deepEqual(hit, { mode: "SELECTIVE", tests: ["src/Card.test.ts"], reasons: [] });
      assert.deepEqual(miss, { mode: "SELECTIVE", tests: ["src/other.test.ts"], reasons: [] });
    });
  }

  for (const [name, card] of [["a Svelte instance script", "./Card.svelte"], ["Astro frontmatter", "./Card.astro"]] as const) {
    it(`plans a real commit: ${name}`, async () => {
      const result = await planCommit(shop({ ...readable[name], "src/Card.test.ts": test(card) }), { [PRICE]: "export const price = 2;\n" });
      assert.deepEqual([result.mode, result.tests], ["SELECTIVE", ["src/Card.test.ts"]], JSON.stringify(result));
    });
  }

  it("selects the tests that reach a changed component through another one", async () => {
    const files = shop({ "src/Card.svelte": svelte('import Inner from "./Inner.svelte";', "<Inner />"), "src/Inner.svelte": "<p>a</p>\n", "src/Card.test.ts": test("./Card.svelte") });
    const [inner] = await planChanges(files, "src/Inner.svelte");
    assert.deepEqual(inner, { mode: "SELECTIVE", tests: ["src/Card.test.ts"], reasons: [] });
  });
});

describe("a change an uncertain component may load is never narrowed away (#585)", () => {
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
      const [result] = await planChanges(shop({ ...files, "src/Card.test.ts": test(card) }), OTHER);
      assert.ok(result!.mode === "FULL" || result!.tests.includes("src/Card.test.ts"), JSON.stringify(result));
    });
  }
});

describe("what the text cannot settle requires full validation, by name (#585)", () => {
  const REASON = (detail: string) => `Tests load components whose imports DiffCI does not read: ${detail}; full validation required`;
  const card = { "src/Card.svelte": "<p>hi</p>\n", "src/Card.test.ts": test("./Card.svelte") };
  const cases: Record<string, [Record<string, string>, string]> = {
    "a custom preprocessor": [{ ...card, "svelte.config.js": 'import { icons } from "./icons.js";\nexport default { preprocess: [icons()] };\n' }, "src/Card.svelte (svelte.config.js can add imports to it)"],
    "a configuration that is not a plain object": [{ ...card, "svelte.config.js": 'import { base } from "./base.js";\nexport default base;\n' }, "src/Card.svelte (svelte.config.js can add imports to it)"],
    "an auto-import plugin": [{ ...card, "vite.config.ts": 'import AutoImport from "unplugin-auto-import/vite";\nexport default { plugins: [AutoImport({})] };\n' }, "src/Card.svelte (vite.config.ts can add imports to it)"],
    "a virtual module in a component": [{ ...card, "src/Card.svelte": svelte('import posts from "virtual:posts";') }, "src/Card.svelte (virtual:posts is not known)"],
    "a virtual module in code beside components": [{ "src/Any.svelte": "<p />\n", "src/card.ts": 'import posts from "virtual:posts";\nexport const card = posts;\n', "src/Card.test.ts": test("./card") }, "virtual:posts from src/card.ts"],
    "Astro actions": [{ "src/Card.astro": '---\nimport { actions } from "astro:actions";\n---\n<p />\n', "src/Card.test.ts": test("./Card.astro") }, "src/Card.astro (astro:actions is not known)"],
  };
  for (const [name, [files, detail]] of Object.entries(cases)) {
    it(name, async () => {
      const [result] = await planChanges(shop(files), OTHER);
      assert.equal(result!.mode, "FULL", JSON.stringify(result));
      assert.deepEqual(result!.reasons, [REASON(detail)]);
    });
  }

  it("confines a preprocessor to the package whose configuration names it", async () => {
    const files = shop({
      "site/package.json": JSON.stringify({ name: "site", devDependencies: { svelte: "5.0.0" } }),
      "site/svelte.config.js": 'import { icons } from "./icons.js";\nexport default { preprocess: [icons()] };\n',
      "site/Page.svelte": "<p />\n", "site/Page.test.ts": test("./Page.svelte"),
      "src/Card.svelte": svelte('import { price } from "./price";'), "src/Card.test.ts": test("./Card.svelte"),
    });
    const [result] = await planChanges(files, PRICE);
    assert.deepEqual(result, { mode: "SELECTIVE", tests: ["src/Card.test.ts"], reasons: [] });
  });

  it("falls back for a file an mdsvex page imports", async () => {
    const [result] = await planChanges(shop({ "src/Post.svx": '<script>\nimport { price } from "./price";\n</script>\n\n# Post\n', "src/Post.test.ts": test("./Post.svx") }), PRICE);
    assert.equal(result!.mode, "FULL", JSON.stringify(result));
  });

  it("keeps known virtual modules narrow", async () => {
    for (const specifier of ["virtual:pwa-register", "~icons/carbon/add"]) {
      const [hit, miss] = await planChanges(shop({ "src/Card.svelte": svelte(`import known from "${specifier}";\nimport { price } from "./price";`), "src/Card.test.ts": test("./Card.svelte") }), PRICE, OTHER);
      assert.deepEqual(hit, { mode: "SELECTIVE", tests: ["src/Card.test.ts"], reasons: [] }, specifier);
      assert.deepEqual(miss, { mode: "SELECTIVE", tests: ["src/other.test.ts"], reasons: [] }, specifier);
    }
  });
});

describe("gaps a replay on public projects showed (#585)", () => {
  const only = (...tests: string[]) => ({ mode: "SELECTIVE", tests, reasons: [] });
  const CARD = "src/Card.test.ts", REST = "src/other.test.ts";

  it("narrows a component that imports a package the manifest does not declare", async () => {
    const files = shop({ "src/Card.svelte": svelte('import { twMerge } from "tailwind-merge";\nimport { price } from "./price";'), [CARD]: test("./Card.svelte") });
    assert.deepEqual(await planChanges(files, PRICE, OTHER), [only(CARD), only(REST)]);
  });

  it("still falls back when an undeclared name is a directory of the repository", async () => {
    const files = shop({ "src/Card.svelte": svelte('import { total } from "src/total";'), "src/total.ts": "export const total = 1;\n", [CARD]: test("./Card.svelte") });
    const [result] = await planChanges(files, "src/total.ts");
    assert.ok(result!.mode === "FULL" || result!.tests.includes(CARD), JSON.stringify(result));
  });

  it("selects by the files a style names", async () => {
    const files = shop({ "src/Card.svelte": svelte('import { price } from "./price";', '<style>@reference "./app.css"; p { background: url("./dash.svg"); }</style>'), "src/app.css": '@import "./base.css";\n', "src/base.css": "p {}\n", "src/dash.svg": "<svg/>\n", [CARD]: test("./Card.svelte") });
    assert.deepEqual(await planChanges(files, PRICE, "src/app.css", "src/base.css", "src/dash.svg", OTHER), [only(CARD), only(CARD), only(CARD), only(CARD), only(REST)]);
  });

  it("falls back when a style names a file that is not there", async () => {
    const files = shop({ "src/Card.svelte": svelte('import { price } from "./price";', '<style>p { background: url("./gone.svg"); }</style>'), [CARD]: test("./Card.svelte") });
    assert.equal((await planChanges(files, PRICE))[0]!.mode, "FULL");
  });

  it("treats a component no test loads like such a source file", async () => {
    const files = shop({ "src/Lone.svelte": svelte('import { price } from "./price";'), "src/Lone.astro": "---\n---\n<p/>\n", "src/Broken.svelte": svelte('import gone from "./gone";') });
    assert.deepEqual(await planChanges(files, "src/Lone.svelte", "src/Lone.astro", OTHER), [only(), only(), only(REST)]);
  });

  it("follows an unreached component through the components that import it", async () => {
    const files = shop({
      "src/Leaf.svelte": "<p>leaf</p>\n", "src/Page.svelte": svelte('import Leaf from "./Leaf.svelte";', "<Leaf />"), "src/Head.astro": '<script src="./menu.ts"></script>\n', "src/menu.ts": "export {};\n", [CARD]: test("./Head.astro"),
    });
    assert.deepEqual(await planChanges(files, "src/Leaf.svelte", "src/menu.ts"), [only(), only(CARD)]);
  });

  it("is not stopped by a data file too large to search", async () => {
    const files = shop({ "src/Lone.svelte": "<p/>\n", "src/Card.svelte": "<p/>\n", [CARD]: test("./Card.svelte"), "public/laws.json": JSON.stringify("x".repeat(5_000_000)) });
    assert.deepEqual(await planCommit(files, { "src/Lone.svelte": "<b/>\n", "src/Card.svelte": "<b/>\n" }), only(CARD));
  });

  it("reads a component that only an unread page loads", async () => {
    const files = shop({ "src/Card.svelte": svelte('import { price } from "./price";'), "src/Post.mdx": "---\nlayout: ./Base.astro\n---\n\nimport Card from './Card.svelte'\n\n<Card />\n", "src/Base.astro": "<slot />\n", "src/Post.test.ts": test("./Post.mdx"), [CARD]: test("./Card.svelte") });
    const [price, other] = await planChanges(files, PRICE, OTHER);
    assert.equal(price!.mode, "FULL");
    assert.ok(price!.reasons.every((reason) => reason.includes("src/Post.mdx") && !reason.includes("Card.svelte")), JSON.stringify(price));
    assert.deepEqual(other, only(REST));
  });

  const astro = (include: string, rest = "") => `import { getViteConfig } from "astro/config";\nexport default getViteConfig({ test: { globals: true, setupFiles: ["./setup.ts"], include: ${include} } }${rest});\n`;
  const configs = (rest?: string) => ({ "setup.ts": "export {};\n", "vitest.config.ts": astro('["**/*.test.ts", "!**/*.browser.test.ts"]', rest), "vitest.browser.config.ts": astro('["**/*.browser.test.ts"]', rest), "src/Card.browser.test.ts": test("./price") });

  it("reads Vitest configurations made with Astro's getViteConfig", async () => {
    for (const rest of ["", ', { site: "https://example.com" }']) {
      const [price, other, setup] = await planChanges(shop({ ...configs(rest), "astro.config.mjs": 'export default { site: "https://example.com", vite: { plugins: [] } };\n' }), PRICE, OTHER, "setup.ts");
      assert.deepEqual(price, only("src/Card.browser.test.ts"));
      assert.deepEqual(other, only(REST));
      assert.equal(setup!.mode, "FULL");
    }
  });

  it("does not read getViteConfig when Astro's configuration may add tests", async () => {
    const plans = [
      shop({ ...configs(), "astro.config.mjs": 'export default { vite: { test: { include: ["more/**/*.ts"] } } };\n' }),
      shop(configs(", { vite: { test: {} } }")), shop(configs(", { ...more }")), shop(configs(", more")),
    ];
    for (const files of plans) assert.equal((await planChanges(files, OTHER))[0]!.mode, "FULL", files["vitest.config.ts"]);
  });

  it("knows astro:container as a module that loads no repository file", async () => {
    const files = shop({ "src/Any.astro": "<p/>\n", "src/render.ts": 'import { loadRenderers } from "astro:container";\nexport const render = loadRenderers;\n', "src/render.test.ts": test("./render") });
    assert.deepEqual(await planChanges(files, OTHER), [only(REST)]);
  });
});

describe("MDX imports (#585)", () => {
  const page = (body: string, extra: Record<string, string> = {}) => shop({ "src/Post.mdx": body, "src/Post.test.ts": test("./Post.mdx"), ...extra });
  const narrow = { mode: "SELECTIVE", tests: ["src/Post.test.ts"], reasons: [] };

  it("narrows through imports, re-exports and JSX exports", async () => {
    for (const body of ['import { price } from "./price"\n\n# Post {price}\n', '---\ntitle: Post\n---\n\nText.\n\nexport { price } from "./price"\n', 'import {\n  price,\n} from "./price"\nexport const Total = () => <b>{price}</b>\n\n<Total />\n']) {
      const [hit, miss] = await planChanges(page(body), PRICE, OTHER);
      assert.deepEqual(hit, narrow, body);
      assert.deepEqual(miss, { mode: "SELECTIVE", tests: ["src/other.test.ts"], reasons: [] }, body);
    }
  });

  it("plans a real commit that changes the page", async () => {
    assert.deepEqual(await planCommit(page("# Post\n"), { "src/Post.mdx": "# Changed\n" }), narrow);
  });

  it("follows what a page's frontmatter layout loads", async () => {
    const files = page("---\ntitle: Post\nlayout: ./Base.astro\n---\n\n# Post\n", { "src/Base.astro": '---\nimport { price } from "./price";\n---\n<slot />\n' });
    for (const result of await planChanges(files, "src/Base.astro", PRICE)) assert.ok(result.mode === "FULL" || result.tests.includes("src/Post.test.ts"), JSON.stringify(result));
  });

  it("requires full validation when a plugin can add imports", async () => {
    const [result] = await planChanges(page("# Post\n", { "vite.config.ts": 'import mdx from "@mdx-js/rollup";\nimport images from "remark-mdx-images";\nexport default { plugins: [mdx({ remarkPlugins: [images] })] };\n' }), OTHER);
    assert.equal(result!.mode, "FULL");
    assert.ok(result!.reasons[0]!.includes("src/Post.mdx (vite.config.ts can add imports to it)"), JSON.stringify(result));
  });

  it("does not take examples for imports, and refuses what it cannot be sure of", () => {
    const read = (text: string) => componentScript("Post.mdx", text);
    assert.equal(read("# Use\n\n```ts\nimport x from './x';\n```\n\nSee `import('./x')` and [more](./more.mdx).\n"), "");
    assert.equal(read("import a from './a'\r\n\r\n# Hi\r\n"), "import a from './a'");
    assert.equal(read("export const a = {\n\n  b: 1,\n}\n\n# Hi\n"), "export const a = {\n\n  b: 1,\n}");
    for (const text of ["- ```\n  a\n  ```\n\nimport x from './x'\n", "```\nimport x from './x'\n", "{import('./x')}\n", "![a](./a b.png)\n", "![a](a.png)\n", "![a][b]\n\n[b]: ./a.png\n", "import x from './x\n\n# Hi\n", "{`${import('./x')}`}\n", "---\nlayout: '@/Base.astro'\n---\n"]) assert.equal(read(text), undefined, text);
  });

  it("accepts only Markdown plugins that leave imports alone", () => {
    const gfm = 'import gfm from "remark-gfm";\nimport slug from "rehype-slug";\n';
    for (const config of ["export default {}", `${gfm}mdx({ remarkPlugins: [gfm], rehypePlugins: [[slug, { a: 1 }]] })`, "// providerImportSource\nmdx()", "mdsvex()", "mdsvex({ extensions: ['.svx'] })"]) assert.equal(configurationAddsMarkdownImports(config), false, config);
    for (const config of [`${gfm}mdx({ remarkPlugins: [gfm, mine] })`, "mdx({ remarkPlugins: plugins })", "mdx({ remarkPlugins })", 'mdx({ providerImportSource: "@mdx-js/react" })', "mdsvex({ layout: './x.svelte' })", "mdsvex(options)"]) assert.equal(configurationAddsMarkdownImports(config), true, config);
  });
});

describe("an Astro script filled through set:html (#618)", () => {
  const template = "\n  <li>{{#if meta.image}}<img src=\"${prefix}{{ meta.image }}\">{{/if}}</li>\n";
  const filled = (attributes: string, html: string, end = "></script>") => `<script is:inline ${attributes} set:html={\`${html}\`}${end}\n`;
  const read = (text: string) => componentScript("A.astro", text);

  it("narrows a component holding a browser template", async () => {
    for (const end of ["></script>", "\n/>"]) {
      const card = `---\nimport { price } from "./price";\nconst prefix = "";\n---\n<div>\n${filled('type="text/x-template"', template, end)}</div>\n<script src="./menu.ts"></script>\n`;
      const files = shop({ "src/Card.astro": card, "src/menu.ts": "export {};\n", "src/Card.test.ts": test("./Card.astro") });
      const narrow = { mode: "SELECTIVE", tests: ["src/Card.test.ts"], reasons: [] };
      assert.deepEqual(await planChanges(files, PRICE, "src/menu.ts", OTHER), [narrow, narrow, { mode: "SELECTIVE", tests: ["src/other.test.ts"], reasons: [] }], end);
    }
  });

  it("reads the text as text, wherever the type stands", () => {
    const after = '<script>import "./a";</script>';
    for (const script of [
      filled('type="text/x-template"', "<script>{ </script> <!-- > \\` }"),
      `<script set:html={ \`{{a}}\` } type="text/x-template"></script>`,
      filled("", "window.a = { b: 1 };"),
    ]) assert.equal(read(script + after), 'import "./a";', script);
  });

  it("refuses text that may load a file or that it cannot know", () => {
    for (const script of [
      filled('type="text/x-template"', "{{a}} ${render(a)}"), filled('type="text/x-template"', "${`{`}"), filled('type="text/x-template"', '{ <img src="./a.png"> }'),
      filled("", 'import "a"; {}'), filled('type="module"', "{ import('/a.js') }"), filled("", "run({ a: ${name} });"),
      filled("type={kind}", "{ ${name} }"), filled("{...rest} type=\"text/x-template\"", "{ ${name} }"), filled("type='text/javascript'", "{ ${name} }"),
      filled('src="./a.ts"', "{}"), filled('lang="coffee"', "{}"), filled('type="text/x-template"', "{}", ">import './a'</script>"),
      '<script type="text/x-template" set:html={`{`></script>', '<script type="text/x-template" set:html={`{}` + more}></script>',
    ]) assert.equal(read(script), undefined, script);
    assert.equal(componentScript("A.svelte", filled('type="text/x-template"', "{{a}}")), undefined);
  });
});

describe("componentScript", () => {
  it("refuses what could hide an import", () => {
    for (const text of ["{'<!--'}<script>import './a'</script> -->", "<script>let a = 1;", "<script />", "<style>a { background: url($lib/$a.png) }</style>", '<script src={name}></script>', '<script src="./a.js">let a;</script>', "<style>@import './theme';</style>", "<style>@plugin './a.js';</style>", "<img src=\"$lib/a.png\" />"]) {
      assert.equal(componentScript("A.svelte", text), undefined, text);
    }
    assert.equal(componentScript("A.astro", "<p/>\n---\nimport './a'\n---\n"), undefined);
  });
  it("turns the files a style or a Markdown image names into imports", () => {
    assert.equal(componentScript("A.svelte", "<style>a { background: url(./a.png) } b { mask: url('../b.svg?inline#x') }</style>"), 'import "./a.png";\n;\nimport "../b.svg";');
    assert.equal(componentScript("A.svelte", '<style>@reference "../app.css"; @import url("./a.css") screen;</style>'), 'import "../app.css";\n;\nimport "./a.css";');
    assert.equal(componentScript("A.svelte", '<style>@import "tailwindcss"; @reference "tailwindcss/theme.css";</style>'), "");
    assert.equal(componentScript("A.svelte", '<style>@reference "@/app.css"; p { background: url($lib/a.png) }</style>'), 'import "@/app.css";\n;\nimport "$lib/a.png";');
    assert.equal(componentScript("A.astro", '<script src="./menu.ts"></script><script is:inline src="/served.js"></script><script src="https://example.com/a.js"></script>'), 'import "./menu.ts";');
    assert.equal(componentScript("A.mdx", '![a](./a.png "A")\n'), 'import "./a.png";');
  });
  it("reads a component without scripts, and skips data blocks", () => {
    assert.equal(componentScript("A.svelte", "<p>hello</p>"), "");
    assert.equal(componentScript("A.svelte", '<script type="application/ld+json">{"a": 1}</script>'), "");
    assert.equal(componentScript("A.astro", "---\n---\n<p/>"), "");
  });
  it("reads code rather than comments", () => {
    // SvelteKit's own template.
    assert.equal(configurationAddsImports('import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";\n/** @type {import("@sveltejs/kit").Config} */\nconst config = {\n\t// for more information about preprocessors\n\tpreprocess: vitePreprocess(),\n\tkit: {}\n};\nexport default config;\n'), false);
    assert.equal(configurationAddsImports('import { vitePreprocess } from "@astrojs/svelte";\nexport default { preprocess: vitePreprocess() };\n'), false);
    assert.equal(configurationAddsImports("export default { css: { preprocessorOptions: { scss: {} } } }", "vite.config.ts"), false);
    assert.equal(configurationAddsImports("export default defineConfig({ plugins: [svelte({ preprocess: mine() })] })", "vite.config.ts"), true);
  });
  it("accepts only the standard preprocessors", () => {
    for (const config of ["export default { kit: {} }", "export default { preprocess: [vitePreprocess({ script: true }), mdsvex()] }", 'import preprocess from "svelte-preprocess";\nexport default { preprocess: preprocess() }']) assert.equal(configurationAddsImports(config), false, config);
    for (const config of ["export default { preprocess }", "export default { preprocess: [vitePreprocess(), custom()] }", "export default { ...base }", "export default make()", 'import { mdsvex } from "./mine.js";\nexport default { preprocess: mdsvex() }', "export default { preprocess: sveltePreprocess(options) }", 'import AutoImport from "unplugin-auto-import/vite"', "sveltePreprocess({ prependData: '@use \"x\"' })"]) assert.equal(configurationAddsImports(config), true, config);
  });
});
