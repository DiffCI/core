// SPDX-License-Identifier: MIT
/**
 * sentry-mcp's packages/cli imports `../generated/org-project-target-grammar.js`, which the package's
 * .gitignore excludes and its test script regenerates. documenso and Formbricks do the same with Prisma
 * clients. The missing file made every change reaching the importer a repository-wide full run (#411).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import type { GitDelta } from "../../src/git/types.js";
import { gitIgnoreMatcher, rootGitIgnoreMatcher } from "../../src/repo/gitignore.js";
import { buildDependencyGraph, refineConfidenceForDelta } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

function write(root: string, path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

interface FixtureOptions { ignore?: "package" | "root" | "none"; rootImporter?: boolean; crossPackage?: boolean }

function fixture(options: FixtureOptions = {}): string {
  const ignore = options.ignore ?? "package";
  const root = mkdtempSync(join(tmpdir(), "diffci-generated-import-"));
  write(root, "package.json", JSON.stringify({ name: "fixture", private: true, type: "module", workspaces: ["packages/*"], scripts: { test: "node --test" } }));
  write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true }, include: ["packages", "src", "test"] }));
  if (ignore === "package") write(root, "packages/cli/.gitignore", "# generated files (rebuilt at build time)\nsrc/generated/\n");
  if (ignore === "root") write(root, ".gitignore", "node_modules\npackages/cli/src/generated/\n");
  write(root, "packages/cli/package.json", JSON.stringify({ name: "@fixture/cli", type: "module", scripts: { "test:unit": "node script/generate.ts && node --test" } }));
  write(root, "packages/cli/src/lib/arg-parsing.ts", [
    options.crossPackage ? "import { grammar } from '../../../core/src/generated/grammar.js';" : "import { grammar } from '../generated/org-project-target-grammar.js';",
    "import { helper } from './helper.js';",
    "export const parse = () => [grammar, helper];",
  ].join("\n"));
  write(root, "packages/cli/src/lib/helper.ts", "export const helper = 1;\n");
  write(root, "packages/cli/src/unrelated.ts", "export const unrelated = 1;\n");
  write(root, "packages/cli/src/index.ts", "import { parse } from './lib/arg-parsing.js'; export const main = parse;\n");
  write(root, "packages/cli/test/index.test.ts", "import { main } from '../src/index.js'; export const tested = main;\n");
  write(root, "packages/cli/test/arg-parsing.test.ts", "import { parse } from '../src/lib/arg-parsing.js'; export const tested = parse;\n");
  write(root, "packages/cli/test/unrelated.test.ts", "import { unrelated } from '../src/unrelated.js'; export const tested = unrelated;\n");
  write(root, "packages/core/package.json", JSON.stringify({ name: "@fixture/core", type: "module", scripts: { test: "node --test" } }));
  if (options.crossPackage) write(root, "packages/core/.gitignore", "src/generated/\n");
  write(root, "packages/core/src/core.ts", "export const core = 1;\n");
  write(root, "packages/core/test/core.test.ts", "import { core } from '../src/core.js'; export const tested = core;\n");
  if (options.rootImporter) {
    write(root, ".gitignore", "src/generated/\n");
    write(root, "src/root.ts", "import { grammar } from './generated/grammar.js'; export const root = grammar;\n");
    write(root, "test/root.test.ts", "import { root } from '../src/root.js'; export const tested = root;\n");
  }
  return root;
}

function delta(path: string): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType: "modified" }], directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

async function analyze(root: string, path: string) {
  const graph = await buildDependencyGraph({ repoPath: root, excludeDirs: ["node_modules"] });
  const impact = new ImpactAnalyzer().analyze(delta(path), graph, graph.profile);
  return { graph, impact, confidence: refineConfidenceForDelta(graph, [path]), tests: impact.affectedTests.map((test) => test.path).sort() };
}

describe("gitignored generated imports inside a workspace package (#411)", () => {
  it("selects the importer's tests instead of a repository-wide full run", async () => {
    const root = fixture();
    try {
      const { graph, impact, confidence, tests } = await analyze(root, "packages/cli/src/index.ts");
      const ref = graph.unresolved.find((item) => item.importer === "packages/cli/src/lib/arg-parsing.ts");
      assert.ok(ref?.generated && ref.computed && ref.workspaceRoot === "packages/cli", JSON.stringify(graph.unresolved));
      assert.notEqual(confidence, "UNSAFE");
      assert.deepEqual(tests, ["packages/cli/test/arg-parsing.test.ts", "packages/cli/test/index.test.ts"]);
      assert.ok(impact.evidence.some((item) => item.reason === "COMPUTED_IMPORT" && /gitignores/.test(item.message ?? "")), JSON.stringify(impact.evidence));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("runs the importer's tests for any change in the owning package, and nothing for other packages", async () => {
    const root = fixture();
    try {
      const own = await analyze(root, "packages/cli/src/unrelated.ts");
      assert.deepEqual(own.tests, ["packages/cli/test/arg-parsing.test.ts", "packages/cli/test/index.test.ts", "packages/cli/test/unrelated.test.ts"]);
      assert.notEqual(own.confidence, "UNSAFE");
      const other = await analyze(root, "packages/core/src/core.ts");
      assert.deepEqual(other.tests, ["packages/core/test/core.test.ts"]);
      assert.notEqual(other.confidence, "UNSAFE");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("reads the root .gitignore as well as the package's", async () => {
    const root = fixture({ ignore: "root" });
    try {
      const { confidence, tests } = await analyze(root, "packages/cli/src/index.ts");
      assert.notEqual(confidence, "UNSAFE");
      assert.deepEqual(tests, ["packages/cli/test/arg-parsing.test.ts", "packages/cli/test/index.test.ts"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("stays fail-closed when the missing file is not gitignored", async () => {
    const root = fixture({ ignore: "none" });
    try {
      const { graph, confidence } = await analyze(root, "packages/cli/src/index.ts");
      assert.equal(confidence, "UNSAFE");
      assert.ok(graph.unresolved.some((item) => item.importer === "packages/cli/src/lib/arg-parsing.ts" && !item.generated && !item.computed));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("stays fail-closed when the generated file belongs to another package", async () => {
    const root = fixture({ crossPackage: true });
    try {
      const { confidence } = await analyze(root, "packages/cli/src/index.ts");
      assert.equal(confidence, "UNSAFE");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("stays fail-closed for a root importer", async () => {
    const root = fixture({ rootImporter: true });
    try {
      const { graph } = await analyze(root, "src/root.ts");
      assert.ok(graph.unresolved.some((item) => item.importer === "src/root.ts" && !item.generated));
      assert.equal(refineConfidenceForDelta(graph, ["src/root.ts"]), "UNSAFE");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("gitIgnoreMatcher", () => {
  const files: Record<string, string> = {
    ".gitignore": "dist/\n*.log\n",
    "packages/cli/.gitignore": "src/generated/\n/out\n!keep.log\n",
  };
  const read = (path: string) => files[path];

  it("applies nested files relative to their directory", () => {
    const ignored = gitIgnoreMatcher(read);
    assert.equal(ignored("packages/cli/src/generated/grammar.js"), true);
    assert.equal(ignored("src/generated/grammar.js"), false);
    assert.equal(ignored("packages/cli/out"), true);
    assert.equal(ignored("packages/cli/sub/out"), false);
    assert.equal(ignored("packages/web/dist/index.js"), true);
    assert.equal(ignored("packages/cli/keep.log"), false);
    assert.equal(ignored("packages/web/keep.log"), true);
  });

  it("makes nothing ignorable after a negation it cannot read", () => {
    const ignored = gitIgnoreMatcher((path) => path === ".gitignore" ? "generated/\n!gen[ab].ts\n" : undefined);
    assert.equal(ignored("packages/cli/generated/x.ts"), false);
  });

  it("gives a path the same answer each time, whatever was asked before it", () => {
    const ignored = gitIgnoreMatcher(read);
    for (let round = 0; round < 2; round += 1) {
      assert.equal(ignored("packages/cli/out"), true);
      assert.equal(ignored("packages/web/out"), false);
      assert.equal(ignored("packages/cli"), false);
    }
  });

  it("keeps the root-only reader root-only", () => {
    const ignored = rootGitIgnoreMatcher(read);
    assert.equal(ignored("packages/cli/src/generated/grammar.js"), false);
    assert.equal(ignored("dist/index.js"), true);
  });
});

describe("package imports map onto gitignored generated output (#442)", () => {
  function importsFixture(ignored: boolean): string {
    const root = fixture({ ignore: "none" });
    write(root, "packages/cli/package.json", JSON.stringify({ name: "@fixture/cli", type: "module", imports: { "#styled-system/*": "./styled-system/*/index.js" }, scripts: { test: "node --test" } }));
    if (ignored) write(root, "packages/cli/.gitignore", "styled-system\n");
    write(root, "packages/cli/src/lib/arg-parsing.ts", "import { css } from '#styled-system/css';\nexport const parse = () => css;\n");
    return root;
  }

  it("treats an imports-map target the package gitignores as generated output", async () => {
    const root = importsFixture(true);
    try {
      const { graph, confidence, tests } = await analyze(root, "packages/cli/src/index.ts");
      const ref = graph.unresolved.find((item) => item.specifier === "#styled-system/css");
      assert.ok(ref?.generated && ref.workspaceRoot === "packages/cli", JSON.stringify(graph.unresolved));
      assert.notEqual(confidence, "UNSAFE");
      assert.deepEqual(tests, ["packages/cli/test/arg-parsing.test.ts", "packages/cli/test/index.test.ts"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a missing imports-map target that nothing ignores unresolved", async () => {
    const root = importsFixture(false);
    try {
      const { graph } = await analyze(root, "packages/cli/src/index.ts");
      const ref = graph.unresolved.find((item) => item.specifier === "#styled-system/css");
      assert.ok(ref && !ref.generated, JSON.stringify(graph.unresolved));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("workspace dependency whose exports target is gitignored generated output (#448)", () => {
  // GitBook: packages/gitbook imports `@gitbook/emoji-codepoints`, whose exports name ./dist/index.ts,
  // written by its `generate` script under a `dist/` its own .gitignore lists.
  function exportsFixture(ignored: boolean): string {
    const root = fixture({ ignore: "none" });
    write(root, "packages/dep/package.json", JSON.stringify({ name: "@fixture/dep", type: "module", exports: "./dist/index.ts", scripts: { generate: "node build.ts" } }));
    if (ignored) write(root, "packages/dep/.gitignore", "dist/\n");
    write(root, "packages/cli/package.json", JSON.stringify({ name: "@fixture/cli", type: "module", dependencies: { "@fixture/dep": "workspace:*" }, scripts: { test: "node --test" } }));
    write(root, "packages/cli/src/lib/arg-parsing.ts", "import { codes } from '@fixture/dep';\nexport const parse = () => codes;\n");
    return root;
  }

  it("treats the dependency's gitignored exports target as generated output owned by that package", async () => {
    const root = exportsFixture(true);
    try {
      const { graph, confidence, tests } = await analyze(root, "packages/cli/src/index.ts");
      const ref = graph.unresolved.find((item) => item.specifier === "@fixture/dep");
      assert.ok(ref?.generated && ref.workspaceRoot === "packages/dep", JSON.stringify(graph.unresolved));
      assert.notEqual(confidence, "UNSAFE");
      assert.deepEqual(tests, ["packages/cli/test/arg-parsing.test.ts", "packages/cli/test/index.test.ts"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a missing exports target that nothing ignores unresolved", async () => {
    const root = exportsFixture(false);
    try {
      const { graph, confidence } = await analyze(root, "packages/cli/src/index.ts");
      const ref = graph.unresolved.find((item) => item.specifier === "@fixture/dep");
      assert.ok(ref && !ref.generated, JSON.stringify(graph.unresolved));
      assert.equal(confidence, "UNSAFE");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("gitignored generated imports in a single-package repository (#481)", () => {
  // renewedtab: src/app/locale/locale_data.tsx imports ./compiled/zh_TW.json, which the root .gitignore
  // excludes and `npm run trans:compile` (utils/compile_translations.js) writes. There is no workspace,
  // so the root package owns the generated file and the whole repository is that package.
  function singleFixture(options: { ignored?: boolean; nestedPackage?: boolean } = {}): string {
    const root = mkdtempSync(join(tmpdir(), "diffci-generated-single-"));
    write(root, "package.json", JSON.stringify({ name: "app", private: true, type: "module", scripts: { "trans:compile": "node utils/compile_translations.js", test: "node --test" } }));
    write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", resolveJsonModule: true, jsx: "react-jsx", noEmit: true }, include: ["src", "tests"] }));
    if (options.ignored !== false) write(root, ".gitignore", "node_modules\nsrc/app/locale/compiled/\n");
    if (options.nestedPackage) write(root, "src/app/locale/package.json", JSON.stringify({ name: "locale", type: "module" }));
    write(root, "utils/compile_translations.js", "export const compile = () => 1;\n");
    write(root, "src/app/locale/locale_data.tsx", "import zh from './compiled/zh_TW.json';\nexport const data = { zh };\n");
    write(root, "src/app/locale/index.ts", "import { data } from './locale_data.js';\nexport const t = () => data;\n");
    write(root, "src/app/other.ts", "export const other = 1;\n");
    write(root, "tests/locale.test.ts", "import { t } from '../src/app/locale/index.js'; export const tested = t;\n");
    write(root, "tests/locale_data.test.ts", "import { data } from '../src/app/locale/locale_data.js'; export const tested = data;\n");
    write(root, "tests/other.test.ts", "import { other } from '../src/app/other.js'; export const tested = other;\n");
    return root;
  }

  it("selects the importer's tests instead of a full run", async () => {
    const root = singleFixture();
    try {
      const { graph, impact, confidence, tests } = await analyze(root, "src/app/locale/index.ts");
      const ref = graph.unresolved.find((item) => item.specifier === "./compiled/zh_TW.json");
      assert.ok(ref?.generated && ref.computed && ref.workspaceRoot === "", JSON.stringify(graph.unresolved));
      assert.notEqual(confidence, "UNSAFE");
      assert.deepEqual(tests, ["tests/locale.test.ts", "tests/locale_data.test.ts"]);
      assert.ok(impact.evidence.some((item) => item.reason === "COMPUTED_IMPORT" && /single package/.test(item.message ?? "")), JSON.stringify(impact.evidence));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("selects the importer's tests for any change, since a change to the generator or its inputs is not provable, and never a full run", async () => {
    const root = singleFixture();
    try {
      for (const path of ["src/app/other.ts", "utils/compile_translations.js"]) {
        const { confidence, tests } = await analyze(root, path);
        assert.notEqual(confidence, "UNSAFE", path);
        for (const test of ["tests/locale.test.ts", "tests/locale_data.test.ts"]) assert.ok(tests.includes(test), `${path}: ${tests.join(", ")}`);
      }
      const { tests } = await analyze(root, "src/app/other.ts");
      assert.deepEqual(tests, ["tests/locale.test.ts", "tests/locale_data.test.ts", "tests/other.test.ts"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("stays fail-closed when the missing file is not gitignored", async () => {
    const root = singleFixture({ ignored: false });
    try {
      const { graph, confidence } = await analyze(root, "src/app/locale/index.ts");
      assert.equal(confidence, "UNSAFE");
      assert.ok(graph.unresolved.some((item) => item.specifier === "./compiled/zh_TW.json" && !item.generated && !item.computed), JSON.stringify(graph.unresolved));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("stays fail-closed when an undeclared nested package.json could own the file", async () => {
    const root = singleFixture({ nestedPackage: true });
    try {
      const { graph, confidence } = await analyze(root, "src/app/locale/index.ts");
      assert.equal(confidence, "UNSAFE");
      assert.ok(graph.unresolved.some((item) => item.specifier === "./compiled/zh_TW.json" && !item.generated), JSON.stringify(graph.unresolved));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
