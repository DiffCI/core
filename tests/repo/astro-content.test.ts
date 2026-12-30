// SPDX-License-Identifier: MIT
/**
 * Tests that read an Astro content collection through `astro:content` (#593).
 *
 * The content config has edges to the files its collections load. Nothing joined the virtual module back to
 * that config, so a changed content file reached the config and no test, in a SELECTIVE plan with no reason.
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
const CONFIG = "src/content.config.ts", POST = "src/content/blog/a.md", OTHER = "src/lib/other.ts";
const POSTS_TEST = "test/posts.test.ts", OTHER_TEST = "test/other.test.ts";
const config = (loader: string, imports = "import { glob } from 'astro/loaders';") =>
  `import { defineCollection } from 'astro:content';\n${imports}\nconst blog = defineCollection({ ${loader} });\nexport const collections = { blog };\n`;
const GLOB_CONFIG = config("loader: glob({ pattern: '**/*.md', base: './src/content/blog' })");
const READS = "import { getCollection } from 'astro:content';\nexport async function GET() { return (await getCollection('blog')).map((p) => p.data.title); }\n";
const testOf = (path: string) => `import { it, expect } from 'vitest';\nimport * as subject from '${path}';\nit('t', () => { expect(subject).toBeDefined(); });\n`;
const BASE: Record<string, string> = {
  "package.json": json({ name: "site", type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "3.2.4", astro: "5.0.0" } }),
  "tsconfig.json": json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "es2022", strict: true }, include: ["src", "test"] }),
  [POST]: "---\ntitle: One\n---\nHello\n",
  [OTHER]: "export const other = 1;\n",
  [OTHER_TEST]: testOf("../src/lib/other"),
};
const ENDPOINT = { "src/pages/posts.json.ts": READS, [POSTS_TEST]: testOf("../src/pages/posts.json") };

const plan = (files: Record<string, string>, ...changed: string[]) => planFor(files, "modified", changed);
/** The plan after deleting a file, which is not on disk at HEAD. */
const planDeleted = (files: Record<string, string>, ...deleted: string[]) => planFor(files, "deleted", deleted);

async function planFor(files: Record<string, string>, changeType: "modified" | "deleted", changed: string[]) {
  const root = mkdtempSync(join(tmpdir(), "diffci-astro-"));
  try {
    const all = { ...BASE, ...files };
    for (const [path, content] of Object.entries(all)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const graph = await buildDependencyGraph({ repoPath: root });
    const delta: GitDelta = {
      baseSha: "base", headSha: "head", files: changed.map((path) => ({ path, changeType })), directories: [],
      summary: { total: changed.length, added: 0, modified: changed.length, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
      analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
    };
    const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile, { repositoryFiles: new Set(Object.keys(all)), readRepositoryFile: (path) => all[path] });
    const result = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta, impact, profile: graph.profile });
    return { mode: result.mode, tests: [...result.selectedTests].sort(), reasons: impact.fallbackReasons };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
type Result = Awaited<ReturnType<typeof plan>>;
const narrow = (result: Result, tests: string[]) => assert.deepEqual(result, { mode: "SELECTIVE", tests, reasons: [] });
const full = (result: Result) => assert.equal(result.mode, "FULL", json(result));

describe("tests that read content through astro:content", () => {
  it("selects the test of an endpoint that reads the changed content file, and narrows any other change", async () => {
    const files = { [CONFIG]: GLOB_CONFIG, ...ENDPOINT };
    narrow(await plan(files, POST), [POSTS_TEST]);
    narrow(await plan(files, CONFIG), [POSTS_TEST]);
    narrow(await plan(files, OTHER), [OTHER_TEST]);
  });

  it("selects a test that calls getCollection itself", async () => {
    for (const read of ["import { getCollection } from 'astro:content';", "const { getCollection } = await import('astro:content');"]) {
      const files = { [CONFIG]: GLOB_CONFIG, [POSTS_TEST]: `import { it } from 'vitest';\n${read}\nit('t', async () => { await getCollection('blog'); });\n` };
      narrow(await plan(files, POST), [POSTS_TEST]);
      narrow(await plan(files, OTHER), [OTHER_TEST]);
    }
  });

  it("falls back when only an .astro page reads the content", async () => {
    const page = "---\nimport { getCollection } from 'astro:content';\nconst posts = await getCollection('blog');\n---\n<p>{posts.length}</p>\n";
    const files = { [CONFIG]: GLOB_CONFIG, "src/pages/index.astro": page, [POSTS_TEST]: testOf("../src/pages/index.astro") };
    const changed = await plan(files, POST);
    full(changed);
    assert.ok(changed.reasons.some((reason) => reason.includes("src/pages/index.astro")), json(changed.reasons));
    full(await planDeleted(files, "src/content/blog/gone.md"));
    const { [CONFIG]: _, ...unconfigured } = files;
    full(await plan(unconfigured, POST));
    full(await planDeleted(unconfigured, "src/content/blog/gone.md"));
    narrow(await plan(files, OTHER), [OTHER_TEST]);
  });

  it("covers collections without a loader, with or without a config", async () => {
    const legacy = { "src/content/config.ts": config("type: 'content'", ""), ...ENDPOINT };
    narrow(await plan(legacy, POST), [POSTS_TEST]);
    narrow(await plan(legacy, OTHER), [OTHER_TEST]);
    narrow(await plan(ENDPOINT, POST), [POSTS_TEST]);
  });

  it("covers .mdx and .mdoc content", async () => {
    for (const extension of ["mdx", "mdoc"]) {
      const files = { [CONFIG]: GLOB_CONFIG.replace("*.md'", `*.${extension}'`), [`src/content/blog/b.${extension}`]: "---\ntitle: Two\n---\n", ...ENDPOINT };
      const changed = await plan(files, `src/content/blog/b.${extension}`);
      assert.ok(changed.mode === "FULL" || changed.tests.includes(POSTS_TEST), json(changed));
    }
  });

  it("selects the readers of a deleted content file", async () => {
    const readers: Record<string, string>[] = [{ [CONFIG]: GLOB_CONFIG }, { "src/content/config.ts": config("type: 'content'", "") }, {}];
    for (const reader of readers) for (const extension of ["md", "mdx"]) {
      narrow(await planDeleted({ ...reader, ...ENDPOINT }, `src/content/blog/gone.${extension}`), [POSTS_TEST]);
    }
    const direct = { [POSTS_TEST]: "import { it } from 'vitest';\nimport { getCollection } from 'astro:content';\nit('t', async () => { await getCollection('blog'); });\n" };
    narrow(await planDeleted(direct, "src/content/blog/gone.md"), [POSTS_TEST]);
    narrow(await planDeleted({ [CONFIG]: GLOB_CONFIG, ...ENDPOINT }, "docs/gone.md"), []);
    const data = await planDeleted({ [CONFIG]: GLOB_CONFIG.replace("*.md'", "*.{md,json}'"), ...ENDPOINT }, "src/content/blog/gone.json");
    assert.ok(data.mode === "FULL" || data.tests.includes(POSTS_TEST), json(data));
  });

  it("covers a file() loader", async () => {
    const files = { [CONFIG]: config("loader: file('src/data/authors.json')", "import { file } from 'astro/loaders';"), "src/data/authors.json": "[]\n", ...ENDPOINT };
    const changed = await plan(files, "src/data/authors.json");
    assert.ok(changed.mode === "FULL" || changed.tests.includes(POSTS_TEST), json(changed));
  });

  it("does not let a collection without a readable base select nothing", async () => {
    const files = { [CONFIG]: config("loader: glob({ pattern: 'src/content/blog/*.md' })"), ...ENDPOINT };
    const changed = await plan(files, POST);
    assert.ok(changed.mode === "FULL" || changed.tests.includes(POSTS_TEST), json(changed));
  });

  it("keeps each site of a monorepo to its own content", async () => {
    const site = (name: string) => ({
      [`sites/${name}/package.json`]: json({ name, type: "module" }),
      [`sites/${name}/${CONFIG}`]: GLOB_CONFIG, [`sites/${name}/${POST}`]: "---\ntitle: One\n---\n",
      [`sites/${name}/src/posts.ts`]: READS, [`sites/${name}/test/posts.test.ts`]: testOf("../src/posts"),
    });
    const files = { "package.json": json({ name: "root", private: true, workspaces: ["sites/*"], scripts: { test: "vitest run" }, devDependencies: { vitest: "3.2.4" } }), ...site("a"), ...site("b") };
    const changed = await plan(files, `sites/a/${POST}`);
    narrow(changed, ["sites/a/test/posts.test.ts"]);
  });

  it("leaves a content/config.ts that is not Astro's alone", async () => {
    const files = { "src/content/config.ts": "export const config = 1;\n", "src/content/notes.md": "# Notes\n", "test/config.test.ts": testOf("../src/content/config") };
    narrow(await plan(files, "src/content/notes.md"), []);
  });

  it("finds the content config under a custom srcDir", async () => {
    const files = { "app/content.config.ts": GLOB_CONFIG, "app/posts.ts": READS, [POSTS_TEST]: testOf("../app/posts") };
    narrow(await plan(files, POST), [POSTS_TEST]);
    narrow(await plan(files, OTHER), [OTHER_TEST]);
  });

  it("falls back on a content change when a loader's files cannot be read from the config", async () => {
    for (const loader of ["glob({ pattern: '**/*.mdx', base: process.env.POSTS })", "file(process.env.POSTS)"]) {
      const files = { [CONFIG]: config(`loader: ${loader}`, "import { file, glob } from 'astro/loaders';"), "posts/b.mdx": "---\ntitle: Two\n---\n", ...ENDPOINT };
      const changed = await plan(files, "posts/b.mdx");
      full(changed);
      assert.deepEqual(changed.reasons, [`Astro content glob in ${CONFIG} could not be resolved statically; full validation required`]);
    }
  });

  it("does not select a test that imports only a type", async () => {
    const files = { [CONFIG]: GLOB_CONFIG, ...ENDPOINT, "src/types.ts": "import type { CollectionEntry } from 'astro:content';\nexport const title = (post: CollectionEntry<'blog'>) => post.id;\n", "test/types.test.ts": testOf("../src/types") };
    narrow(await plan(files, POST), [POSTS_TEST]);
  });
});
