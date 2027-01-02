// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { contentNamesPath, foldJoinedLiterals, infrastructureRole, isImplicitlyLoadedFile, isLintConfig, isWorkerConfig, referencePattern, referenceTokens, repositoryListing, resolveFileReferences, testScriptClosure, withoutCodeComments, knownPathBases, type ReferenceResolutionInput, testReachableWorkspaceScripts } from "../../src/repo/file-references.js";
import { classifyWorkflowChange, workflowFeedsTests, workflowJobTestCommands, workflowMayRunTests, type PackageScripts } from "../../src/repo/workflow-test-steps.js";
import { analyzeGitDelta, packageJsonChangeKind } from "../../src/git/git-diff.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { repositoryFileReader } from "../../src/repo/file-references.js";
import type { ExecutionPlan } from "../../src/planner/types.js";
import { commitAll, initGitRepository } from "../git-fixture.js";

function input(files: Record<string, string>, graph: string[] = Object.keys(files).filter((p) => /\.[cm]?[jt]s$/.test(p))): ReferenceResolutionInput {
  return {
    files: Object.keys(files).sort(),
    read: (path) => files[path],
    isTestFile: (path) => /\.test\.[cm]?[jt]s$/.test(path),
    isDocumentation: (path) => /\.mdx?$/.test(path),
    inGraph: (path) => graph.includes(path),
    isCodeFile: (path) => /\.[cm]?[jt]sx?$/.test(path),
    workflowFeedsTests: (content, names) => workflowFeedsTests(content, names),
  };
}

describe("reference tokens", () => {
  it("names the path, its basename and every ancestor", () => {
    assert.deepEqual(referenceTokens("site/docs/a.html").map((t) => t.value).sort(), ["a.html", "docs", "site", "site/docs", "site/docs/a.html"]);
  });
  it("requires quotes or slashes around a bare directory name", () => {
    const pattern = referencePattern(referenceTokens("site/a.html").filter((t) => t.value === "site"));
    assert.ok(pattern.test(`join(root, "site")`));
    assert.ok(pattern.test("new URL('../site/', import.meta.url)"));
    assert.ok(!pattern.test("// the site is served by the worker"));
    assert.ok(!pattern.test("const site = 1"));
  });
  it("accepts whitespace around a name with an extension, as on a command line", () => {
    const pattern = referencePattern(referenceTokens("scripts/train.py").filter((t) => t.value === "train.py"));
    assert.ok(pattern.test(`spawnSync("python3 train.py --check")`));
    assert.ok(!pattern.test("retrain.pyc"));
  });
});

describe("implicitly loaded and infrastructure files", () => {
  it("never reference-resolves files tooling loads by convention", () => {
    for (const path of [".gitignore", ".env", ".env.local", "tsconfig.base.json", "ops/cloudflare/wrangler.toml", "ops/Dockerfile.worker", "vitest.config.ts", "infra/main.tf"]) {
      assert.equal(isImplicitlyLoadedFile(path), true, path);
    }
    for (const path of [".env.example", "site/index.html", "scripts/train.py", "ops/cloudflare-d1/route-coverage.json"]) {
      assert.equal(isImplicitlyLoadedFile(path), false, path);
    }
  });
  it("splits infrastructure trees into definitions, code, documentation and data", () => {
    assert.equal(infrastructureRole("ops/cloudflare/wrangler.jsonc"), "definition");
    assert.equal(infrastructureRole("ops/cloudflare-builder/src/contract.test.mjs"), "code");
    assert.equal(infrastructureRole("ops/runbooks/rollback.md"), "documentation");
    assert.equal(infrastructureRole("ops/cloudflare-d1/production-route-coverage.json"), "data");
    assert.equal(infrastructureRole("src/ops.ts"), undefined);
    assert.equal(infrastructureRole("Dockerfile"), "definition");
  });
  it("recognises custom-named Wrangler configs", () => {
    assert.equal(isWorkerConfig("openNext/customWorkers/defaultWrangler.jsonc"), true);
    assert.equal(isWorkerConfig("openNext/customWorkers/middlewareWrangler.jsonc"), true);
    assert.equal(isWorkerConfig("openNext/customWorkers/defaultWorker.jsonc"), false);
  });
});

describe("resolveFileReferences", () => {
  it("selects the tests that read a directory containing the file", () => {
    const result = resolveFileReferences("site/docs/a.html", input({
      "site/docs/a.html": "<html></html>",
      "tests/site/seo.test.ts": `const site = path.join(root, "site");`,
      "tests/unrelated.test.ts": `import { x } from "../src/x.js";`,
      "docs/site.md": "See site/docs/a.html",
    }));
    assert.deepEqual(result.unresolvable, []);
    assert.deepEqual(result.tests, ["tests/site/seo.test.ts"]);
  });
  it("returns graph code readers so their dependent tests can be selected", () => {
    const result = resolveFileReferences("src/product/schema.sql", input({
      "src/product/schema.sql": "create table t (id int);",
      "src/product/store.ts": `readFileSync(new URL("./schema.sql", import.meta.url))`,
    }));
    assert.deepEqual(result.code, ["src/product/store.ts"]);
    assert.deepEqual(result.unresolvable, []);
  });
  it("follows non-code readers, such as a shell script a test runs", () => {
    const result = resolveFileReferences("fixtures/data.csv", input({
      "fixtures/data.csv": "a,b",
      "scripts/load.sh": "cat fixtures/data.csv",
      "tests/load.test.ts": `execFileSync("bash", ["scripts/load.sh"])`,
    }));
    assert.deepEqual(result.tests, ["tests/load.test.ts"]);
  });
  it("follows stylesheet imports through graph code (#378)", () => {
    const result = resolveFileReferences("packages/gitbook/src/components/DocumentView/OpenAPI/method-badge.css", input({
      "packages/gitbook/src/components/DocumentView/OpenAPI/method-badge.css": ".badge { color: green; }\n",
      "packages/gitbook/src/components/RootLayout/globals.css": '@import "../DocumentView/OpenAPI/method-badge.css";\n',
      "packages/gitbook/src/components/RootLayout/CustomizationRootLayout.ts": 'import "./globals.css"; export const Layout = () => null;\n',
      "packages/gitbook/src/components/RootLayout/CustomizationRootLayout.test.ts": 'import { Layout } from "./CustomizationRootLayout"; void Layout;\n',
    }));
    assert.deepEqual(result.unresolvable, []);
    assert.deepEqual(result.code, ["packages/gitbook/src/components/RootLayout/CustomizationRootLayout.ts"]);
  });
  it("does not let an otherwise-unreferenced stylesheet prove an asset is outside the suite", () => {
    const result = resolveFileReferences("styles/method-badge.css", input({
      "styles/method-badge.css": ".badge { color: green; }\n",
      "styles/globals.css": '@import "./method-badge.css";\n',
    }));
    assert.match(result.unresolvable[0] ?? "", /no test or source file names/);
  });
  it("follows second-hand readers by name only, not by their directories", () => {
    const result = resolveFileReferences("package.json", input({
      "package.json": "{}",
      "tests/fixtures/cases/other-repo.json": `{ "changed": ["package.json"] }`,
      "tests/everything.test.ts": `readdirSync(join(root, "tests", "fixtures"))`,
      "tests/version.test.ts": `readFileSync("package.json")`,
    }));
    // The fixture names a different repository's package.json; listing the fixtures directory does
    // not make every fixture-reading test a reader of this one.
    assert.deepEqual(result.unresolvable, []);
    assert.deepEqual(result.tests, ["tests/version.test.ts"]);
  });

  it("fails closed when nothing names the file", () => {
    const result = resolveFileReferences("scripts/orphan.py", input({ "scripts/orphan.py": "print(1)", "tests/a.test.ts": "x" }));
    assert.match(result.unresolvable[0] ?? "", /no test or source file names/);
  });
  describe("a mention of only the file's folder (#578)", () => {
    const data = { "pkg/t.dat": "x" };
    const folderOnly: Record<string, Record<string, string>> = {
      "a linter config": { "ruff.toml": `src = ["pkg"]` },
      "a coverage config": { "codecov.yml": `ignore:\n  - "pkg/"\n` },
      "a Python script nothing runs": { "tools/fmt.py": `subprocess.run(["black", "pkg"])` },
      "a shell script nothing runs": { "scripts/x.sh": `ls "pkg"` },
      "a JavaScript file nothing runs": { "scripts/x.mjs": `readdirSync("pkg")` },
      "a config that a test checks": { "codecov.yml": `ignore:\n  - "pkg/"\n`, "tests/ci.test.ts": `readFileSync("codecov.yml")` },
      "a linter config beside a script another test runs": { "ruff.toml": `src = ["pkg"]`, "tools/a.sh": "echo ruff.toml", "tests/a.test.ts": `execFileSync("bash", ["tools/a.sh"])` },
    };
    for (const [name, files] of Object.entries(folderOnly)) {
      it(`${name} does not show who reads the file`, () => {
        const result = resolveFileReferences("pkg/t.dat", input({ ...data, ...files }, []));
        assert.match(result.unresolvable[0] ?? "", /only the folder of pkg\/t\.dat is named/);
      });
    }

    it("counts when a test or graph code lists the folder, or a test runs the script that does", () => {
      const listed = resolveFileReferences("pkg/t.dat", input({ ...data, ...folderOnly["a linter config"], "tests/a.test.ts": `readdirSync("pkg")` }, []));
      assert.deepEqual([listed.unresolvable, listed.tests], [[], ["tests/a.test.ts"]]);
      const code = resolveFileReferences("pkg/t.dat", input({ ...data, "src/load.ts": `readdirSync("pkg")` }, ["src/load.ts"]));
      assert.deepEqual([code.unresolvable, code.code], [[], ["src/load.ts"]]);
      const script = resolveFileReferences("pkg/t.dat", input({ ...data, "scripts/x.sh": `ls "pkg"`, "tests/a.test.ts": `execFileSync("bash", ["scripts/x.sh"])` }, []));
      assert.deepEqual([script.unresolvable, script.tests], [[], ["tests/a.test.ts"]]);
    });

    it("leaves a script that names the file itself as it was", () => {
      const plan = (text: string) => resolveFileReferences("pkg/t.dat", input({ ...data, "ruff.toml": `src = ["pkg"]`, "scripts/x.sh": text }, []));
      assert.deepEqual([plan("cat pkg/t.dat").unresolvable, plan("cat pkg/t.dat").tests], [[], []]);
      // A glob over the folder is a mention of the folder.
      assert.match(plan("cat pkg/*.dat").unresolvable[0] ?? "", /only the folder of/);
    });
  });
  it("follows a reader outside the dependency graph to whatever runs it", () => {
    // Read only by a script nothing in the suite runs: the suite cannot observe it.
    const orphan = resolveFileReferences("data/x.json", input({ "data/x.json": "{}", "tools/read.ts": `read("data/x.json")` }, []));
    assert.deepEqual(orphan.unresolvable, []);
    assert.deepEqual(orphan.tests, []);
    // Named only by markup, nothing that can run: the reader is unknown, so it stays unknown.
    const linked = resolveFileReferences("site/a.svg", input({ "site/a.svg": "<svg/>", "site/index.html": `<img src="/a.svg">` }, []));
    assert.match(linked.unresolvable[0] ?? "", /no test or source file names/);
    const run = resolveFileReferences("site/index.html", input({
      "site/index.html": "<html></html>",
      "scripts/check-boundary.mjs": `readFileSync("site/index.html")`,
      "tests/boundary.test.ts": `execFileSync(process.execPath, ["scripts/check-boundary.mjs"])`,
    }, ["tests/boundary.test.ts"]));
    assert.deepEqual(run.unresolvable, []);
    assert.deepEqual(run.tests, ["tests/boundary.test.ts"]);
    const inTestScript = resolveFileReferences("site/index.html", input({
      "site/index.html": "<html></html>",
      "scripts/check-boundary.mjs": `readFileSync("site/index.html")`,
      "package.json": JSON.stringify({ scripts: { test: "node scripts/check-boundary.mjs && node --test" } }),
    }, []));
    assert.match(inTestScript.unresolvable[0] ?? "", /runs scripts\/check-boundary\.mjs as part of its test script/);
  });
  it("fails closed when npm test runs a script that names the file", () => {
    const result = resolveFileReferences("scripts/check.py", input({
      "scripts/check.py": "print(1)",
      "package.json": JSON.stringify({ scripts: { test: "npm run lint && node --test", lint: "python3 scripts/check.py" } }),
      "tests/a.test.ts": `"scripts/check.py"`,
    }));
    assert.match(result.unresolvable[0] ?? "", /runs scripts\/check\.py as part of its test script/);
  });
  it("ignores package scripts outside the test closure and workflows that run no tests", () => {
    const result = resolveFileReferences("scripts/train.py", input({
      "scripts/train.py": "print(1)",
      "package.json": JSON.stringify({ scripts: { test: "node --test", train: "python3 scripts/train.py" } }),
      ".github/workflows/train.yml": "on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: python3 scripts/train.py\n      - run: npm test\n",
      "tests/train.test.ts": `spawn("python3", ["scripts/train.py"])`,
    }));
    // The workflow runs the file before the test step in the same job, so it may prepare the suite.
    assert.match(result.unresolvable[0] ?? "", /\.github\/workflows\/train\.yml names/);
    const standalone = resolveFileReferences("scripts/train.py", input({
      "scripts/train.py": "print(1)",
      ".github/workflows/train.yml": "on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n      - run: python3 scripts/train.py\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: python3 scripts/train.py\n",
      "tests/train.test.ts": `spawn("python3", ["scripts/train.py"])`,
    }));
    // After the tests, or in a job without tests, it is a separate CI check.
    assert.deepEqual(standalone.unresolvable, []);
    const noWorkflow = resolveFileReferences("scripts/train.py", input({
      "scripts/train.py": "print(1)",
      "package.json": JSON.stringify({ scripts: { test: "node --test", train: "python3 scripts/train.py" } }),
      ".github/workflows/notify.yml": "on: push\njobs:\n  n:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo scripts/train.py changed\n",
      "tests/train.test.ts": `spawn("python3", ["scripts/train.py"])`,
    }));
    assert.deepEqual(noWorkflow.unresolvable, []);
    assert.deepEqual(noWorkflow.tests, ["tests/train.test.ts"]);
  });
});

describe("fallback blockers", () => {
  it("reports every blocker of the level where the first appeared, each with the readers leading to it", () => {
    const action = (line: string) => `runs:\n  using: composite\n  steps:\n    - run: ${line}\n      shell: bash\n`;
    const resolution = resolveFileReferences("data/seed.json", input({
      "data/seed.json": "{}",
      "scripts/load.sh": "cat data/seed.json",
      "tools/list.json": `{ "files": ["data/seed.json"] }`,
      ".github/actions/a/action.yml": action("bash scripts/load.sh"),
      ".github/actions/b/action.yml": action("jq . tools/list.json"),
    }));
    assert.deepEqual(resolution.blockers.map((b) => [b.reason, b.chain]).sort(), [
      [".github/actions/a/action.yml names scripts/load.sh", ["data/seed.json", "scripts/load.sh"]],
      [".github/actions/b/action.yml names tools/list.json", ["data/seed.json", "tools/list.json"]],
    ]);
    assert.deepEqual(resolution.unresolvable.sort(), resolution.blockers.map((b) => b.reason).sort());
  });
});

describe("configuration readers (2026-11-05)", () => {
  const files = {
    "data/seed.json": "{}",
    "tests/seed.test.ts": `readFileSync("data/seed.json")`,
    ".github/actions/types/action.yml": "runs:\n  using: composite\n  steps:\n    - run: tsc -p tsconfig.json\n      shell: bash\n",
  };
  it("does not count a tsconfig listing a data file as its reader", () => {
    const resolution = resolveFileReferences("data/seed.json", input({ ...files, "tsconfig.json": `{ "include": ["data", "src"] }` }));
    assert.deepEqual(resolution.unresolvable, []);
    assert.deepEqual(resolution.tests, ["tests/seed.test.ts"]);
    // Code is still followed through a tsconfig: what it compiles is what tsc checks.
    assert.notDeepEqual(resolveFileReferences("src/a.ts", input({ "src/a.ts": "", "tsconfig.json": `{ "include": ["src"] }`, ".github/actions/types/action.yml": files[".github/actions/types/action.yml"] }, [])).unresolvable, []);
  });
  it("follows a lint config only to tests and graph code, not to the workflow step or script that lints", () => {
    const workflow = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: alint --config alint.config.toml\n      - run: npm test\n";
    const lint = { "data/seed.json": "{}", "tests/seed.test.ts": `readFileSync("data/seed.json")`, "alint.config.toml": `ignore = ["data/**"]\n`, ".github/workflows/test.yml": workflow };
    const resolution = resolveFileReferences("data/seed.json", input(lint));
    assert.deepEqual(resolution.unresolvable, []);
    assert.deepEqual(resolution.tests, ["tests/seed.test.ts"]);
    assert.equal(isLintConfig("alint.config.toml"), true);
    assert.equal(isLintConfig(".eslintrc.json"), true);
    assert.equal(isLintConfig("biome.json"), true);
    assert.equal(isLintConfig("packages/eslint/src/rules.ts"), false);
    assert.equal(isLintConfig("vitest.config.ts"), false);
  });
  it("follows nothing past a lint config but tests and graph code", () => {
    const resolution = resolveFileReferences("data/legacy.json", input({
      "data/legacy.json": "[]",
      "lint/plugin.mjs": `readFileSync("data/legacy.json")`,
      "oxlint.config.mts": `import plugin from "./lint/plugin.mjs";`,
      "tools/a.json": `{ "config": "oxlint.config.mts" }`,
      "tools/b.json": `{ "next": "tools/a.json" }`,
      "tools/c.json": `{ "next": "tools/b.json" }`,
      "tools/d.json": `{ "next": "tools/c.json" }`,
      "tools/e.json": `{ "next": "tools/d.json" }`,
    }, []));
    assert.deepEqual(resolution.unresolvable, []);
  });
  it("carries the lint marking down a chain and never follows a tsconfig, at any depth", () => {
    const action = "runs:\n  using: composite\n  steps:\n    - run: node apps/share/should-build.mjs\n      shell: bash\n";
    const resolution = resolveFileReferences("data/seed.json", input({
      "data/seed.json": "{}",
      "tests/seed.test.ts": `readFileSync("data/seed.json")`,
      "knip.ts": `export default { entry: ["data/seed.json"] };`,
      "tsconfig.json": `{ "include": ["knip.ts"] }`,
      "apps/share/should-build.mjs": `readFileSync("tsconfig.json")`,
      ".github/actions/share/action.yml": action,
    }, ["tests/seed.test.ts"]));
    assert.deepEqual(resolution.unresolvable, []);
    assert.deepEqual(resolution.tests, ["tests/seed.test.ts"]);
  });
  it("does not read a runner config's globs as naming a data file, but does read an exact path", () => {
    const workflow = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: vitest run --config packages/x/vitest.config.mts\n      - run: npm test\n";
    const files = { "data/fixtures/a.svg": "<svg/>", "tests/a.test.ts": `readFileSync("data/fixtures/a.svg")`, ".github/workflows/test.yml": workflow };
    const globbed = resolveFileReferences("data/fixtures/a.svg", input({ ...files, "packages/x/vitest.config.mts": `export default { test: { exclude: ["**/fixtures/**"] } };` }, ["tests/a.test.ts"]));
    assert.deepEqual(globbed.unresolvable, []);
    const exact = resolveFileReferences("data/fixtures/a.svg", input({ ...files, "packages/x/vitest.config.mts": `readFileSync("data/fixtures/a.svg");` }, ["tests/a.test.ts"]));
    assert.notDeepEqual(exact.unresolvable, []);
  });
});

describe("workflowFeedsTests", () => {
  const names = /data\.json/;
  const job = (steps: string, extra = "") => `on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n${extra}    steps:\n${steps}`;
  it("is true only when the naming step precedes a test step, or configures a testing job", () => {
    assert.equal(workflowFeedsTests(job("      - run: cp data.json fixtures/\n      - run: npm test\n"), names), true);
    assert.equal(workflowFeedsTests(job("      - run: npm test\n      - run: cp data.json out/\n"), names), false);
    assert.equal(workflowFeedsTests(job("      - run: node scripts/check.mjs data.json\n      - run: node scripts/other-check.mjs\n"), names), false);
    assert.equal(workflowFeedsTests(job("      - run: npm test\n", "    env:\n      FIXTURE: data.json\n"), names), true);
    assert.equal(workflowFeedsTests(job("      - run: cp data.json x\n      - uses: some/test-action@v1\n"), names), true);
    assert.equal(workflowFeedsTests("jobs:\n  call:\n    uses: ./.github/workflows/ci.yml\n    with:\n      file: data.json\n", names), true);
    assert.equal(workflowFeedsTests("not: [valid", names), true);
  });
  it("finds the naming step with a word-level matcher, so a setup script beside the action does not name packages/", () => {
    const target = "packages/agents/src/__fixtures__/handshake.json";
    const pattern = referencePattern(referenceTokens(target));
    const words = (text: string) => contentNamesPath(text, ".github/workflows/test.yml", target, pattern, true);
    const workflow = job(`      - run: bash "$GITHUB_ACTION_PATH/../../packages/setup.sh"\n      - run: npm test\n`);
    assert.equal(workflowFeedsTests(workflow, pattern), true);
    assert.equal(workflowFeedsTests(workflow, words), false);
    assert.equal(workflowFeedsTests(job(`      - run: cp "packages/agents/src/__fixtures__/handshake.json" /tmp\n      - run: npm test\n`), words), true);
  });
});

describe("testScriptClosure", () => {
  it("follows lifecycle hooks and named scripts", () => {
    const closure = testScriptClosure({ pretest: "npm run build", build: "tsc", test: "node --test", release: "npm publish", prepare: "husky" });
    assert.deepEqual([...closure].sort(), ["build", "prepare", "pretest", "test"]);
  });
  it("uses unit and its lifecycle hooks when no test script exists (#378)", () => {
    const closure = testScriptClosure({ preunit: "node setup.mjs", unit: "turbo run unit", postunit: "node teardown.mjs" });
    assert.deepEqual([...closure].sort(), ["postunit", "preunit", "unit"]);
  });
});

describe("workflowMayRunTests", () => {
  const wf = (steps: string) => `on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;
  it("is false only for recognised non-test steps", () => {
    assert.equal(workflowMayRunTests(wf("      - uses: actions/checkout@v4\n      - uses: github/codeql-action/analyze@v3\n      - run: gh release create v1\n")), false);
    assert.equal(workflowMayRunTests(wf("      - run: npx wrangler deploy --config wrangler.site.jsonc\n")), false);
    // DiffCI's own observer runs no tests; its Action only observes (2026-10-29).
    assert.equal(workflowMayRunTests(wf("      - uses: DiffCI/core@v1\n")), false);
    assert.equal(workflowMayRunTests(wf("      - run: npx --yes --package \"@diffci.com/diffci@0.3.16\" diffci observe --no-send\n")), false);
    assert.equal(workflowMayRunTests(wf("      - run: |\n          \"${RUNNER_TEMP}/diffci/node_modules/.bin/diffci\" observe\n")), false);
    // A directory named diffci is not an invocation.
    assert.equal(workflowMayRunTests(wf("      - run: |\n          npm install --prefix \"${RUNNER_TEMP}/diffci\" \\\n            --ignore-scripts --no-audit \"${RUNNER_TEMP}/diffci-package/diffci.com-diffci-1.0.0.tgz\"\n")), false);
    // A job disabled with a literal false never runs.
    assert.equal(workflowMayRunTests("on: push\njobs:\n  old:\n    if: ${{ false }}\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n"), false);
  });
  it("is true for test runners, test scripts, repository files and unknown actions", () => {
    assert.equal(workflowMayRunTests(wf("      - run: npm test\n")), true);
    assert.equal(workflowMayRunTests(wf("      - run: npm run check\n"), { check: "npm run lint && npm test", lint: "eslint ." }), true);
    assert.equal(workflowMayRunTests(wf("      - run: npm run build\n"), { build: "tsc" }), false);
    assert.equal(workflowMayRunTests(wf("      - run: node scripts/deploy.mjs\n")), true);
    // A script can be named like a package manager's own command.
    for (const run of ["npm run ci", "npm run -s ci", "npm run-script ci", "pnpm run ci", "yarn run ci", "yarn ci", "bun run ci"]) {
      assert.equal(workflowMayRunTests(wf(`      - run: ${run}\n`), { ci: "vitest run" }), true, run);
      assert.equal(workflowMayRunTests(wf(`      - run: ${run}\n`), { ci: "tsc" }), false, run);
      assert.equal(workflowMayRunTests(wf(`      - run: ${run === "yarn ci" ? "yarn run ci" : run}\n`)), true, `${run}, undeclared`);
    }
    for (const run of ["npm ci", "pnpm install", "bun ci", "yarn install", "npm publish", "npm version patch"]) assert.equal(workflowMayRunTests(wf(`      - run: ${run}\n`), { ci: "vitest run" }), false, run);
    assert.equal(workflowMayRunTests(wf("      - uses: ./.github/actions/setup\n")), true);
    assert.equal(workflowMayRunTests("jobs:\n  call:\n    uses: ./.github/workflows/ci.yml\n"), true);
    assert.equal(workflowMayRunTests("not: [valid"), true);
    assert.equal(workflowMayRunTests(wf("      - run: npx diffci verify --json\n")), true);
    assert.equal(workflowMayRunTests(wf("      - run: npx diffci check\n")), true);
    assert.equal(workflowMayRunTests("on: push\njobs:\n  ci:\n    if: github.event_name == 'push'\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n"), true);
  });
});

describe("package scripts a workflow step runs (#619)", () => {
  const wf = (step: string, node = "20", top = "") => `on: push\n${top}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: ${node}\n      - ${step}\n`;
  const web = (...scripts: Record<string, string>[]) => (): PackageScripts[] => scripts.map((entry, index) => ({ dir: index ? `packages/p${index}` : "web", name: index ? `@x/p${index}` : "@x/web", scripts: entry }));
  const elsewhere = [
    "run: npm run build\n        working-directory: web", "run: npm run build\n        working-directory: ./web/", "run: npm run build\n        working-directory: web/src",
    "run: npm --prefix web run build", "run: npm run build --prefix=web", "run: npm run build -w web", "run: npm run --workspace @x/web build", "run: npm run build --workspaces",
    "run: cd web && npm run build", "run: |\n          cd web\n          npm run build", "run: pnpm -r run build", "run: pnpm run build --filter web", "run: yarn --cwd web build",
    "run: npm run build\n        working-directory: ${{ matrix.package }}", "run: cd \"$PACKAGE\" && npm run build",
  ];

  it("reads the script of the package the step runs in, not the root's", () => {
    for (const step of elsewhere) {
      assert.equal(workflowMayRunTests(wf(step), { build: "tsc" }, web({ build: "vitest run" })), true, step);
      // pnpm and yarn read an option before the script name as unknown, whatever the package.
      if (!step.includes("yarn --cwd")) assert.equal(workflowMayRunTests(wf(step), { build: "tsc" }, web({ build: "vite build" })), false, `${step}, build only`);
      assert.equal(workflowMayRunTests(wf(step), {}, web({})), true, `${step}, undeclared`);
      assert.equal(workflowMayRunTests(wf(step), { build: "tsc" }, () => [{ dir: "web" }]), true, `${step}, unreadable package.json`);
      assert.equal(workflowMayRunTests(wf(step), { build: "tsc" }), true, `${step}, packages not given`);
    }
    assert.equal(workflowMayRunTests(wf("run: npm run build", "20", "defaults:\n  run:\n    working-directory: web\n"), { build: "tsc" }, web({ build: "vitest run" })), true);
  });

  it("does not read packages the step does not run in", () => {
    const packages = web({ build: "tsc", ci: "vitest run" }, { build: "vitest run" });
    for (const step of ["run: npm run build", "run: npm run build\n        working-directory: .", "run: npm run build\n        working-directory: ${{ github.workspace }}", "run: npm run build\n        working-directory: web", "run: npm run build -w @x/web", "run: rm -r dist && npm run build", "run: npm ci\n        working-directory: web"]) {
      assert.equal(workflowMayRunTests(wf(step), { build: "tsc" }, packages), false, step);
    }
  });

  it("follows scripts run by other scripts, in their own package", () => {
    const check = (body: string, more: Record<string, string> = {}) => workflowMayRunTests(wf("run: npm run ci"), { ci: body, lint: "eslint .", build: "tsc", "check:unit": "vitest run", "check:types": "tsc", ...more }, web({ verify: "npm run inner", inner: "vitest run", build: "tsc" }));
    for (const body of ["npm run lint && npm run check:unit", "run-s lint check:unit", "run-p lint \"check:unit -- --bail\"", "npm-run-all --parallel lint check:*", "node --run check:unit", "concurrently npm:lint npm:check:unit", "concurrently \"npm:check:*\"", "cd web && npm run verify", "npm run verify -w web", "npm run missing", "run-s lint missing", "npm run audit"]) {
      assert.equal(check(body), true, body);
    }
    for (const body of ["npm run lint && npm run build", "run-s lint build", "run-p lint \"build -- --watch\"", "npm-run-all --parallel lint check:types", "node --run build", "concurrently npm:lint npm:build", "cd web && npm run build", "npm run ci"]) {
      assert.equal(check(body), false, body);
    }
    assert.equal(check("npm run build", { prebuild: "vitest run" }), true);
  });

  it("knows the test task of a task runner", () => {
    for (const run of ["npx turbo run test", "npx turbo run build test", "npx turbo test --filter=web", "npx nx run web:test", "npx nx run-many -t lint,test", "npx nx affected --target=test", "npx lerna run test"]) assert.equal(workflowMayRunTests(wf(`run: ${run}`)), true, run);
    for (const run of ["npx turbo run build", "npx nx run-many -t lint", "npx lerna publish", "npm install nx@npm:nx@20"]) assert.equal(workflowMayRunTests(wf(`run: ${run}`)), false, run);
  });

  it("runs the full suite, with the reason, when a script's body cannot be found", () => {
    for (const [run, scripts] of [["npm run ci", {}], ["yarn ci", {}], ["pnpm run ci", { ci: "npm run missing" }]] as const) {
      assert.deepEqual(classifyWorkflowChange(wf(`run: ${run}`), wf(`run: ${run}`, "22"), scripts, scripts), { kind: "unknown", job: "j", reason: `runs \`${run}\`, a package script whose body DiffCI cannot find` }, run);
    }
  });

  it("counts a step in another package as one a named file feeds", () => {
    const job = "on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: cp data.json web/\n      - run: npm run build\n        working-directory: web\n";
    assert.equal(workflowFeedsTests(job, /data\.json/, { build: "tsc" }, web({ build: "vitest run" })), true);
    assert.equal(workflowFeedsTests(job, /data\.json/, { build: "tsc" }, web({ build: "tsc" })), false);
  });
});

describe("npm hooks a workflow step runs (#620)", () => {
  const wf = (step: string, node = "20") => `on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: ${node}\n      - ${step}\n`;
  const web = (scripts: Record<string, string>) => (): PackageScripts[] => [{ dir: "web", name: "@x/web", scripts }, { dir: "broken" }];
  const runs = (run: string, scripts: Record<string, string>, packages = web({})) => workflowMayRunTests(wf(`run: ${run}`), { test: "vitest run", ...scripts }, packages);

  it("counts a command whose own hooks run tests", () => {
    for (const [run, hook] of [["npm publish", "prepublishOnly"], ["npm publish --access public", "prepack"], ["npm publish", "prepare"], ["pnpm publish", "postpublish"], ["bun publish", "prepublishOnly"], ["npm pack", "prepack"],
      ["npm version patch", "preversion"], ["npm version patch", "version"], ["yarn version", "postversion"], ["npm ci", "postinstall"], ["npm ci", "prepublish"], ["npm install", "prepare"], ["pnpm i", "preinstall"], ["yarn install", "postinstall"], ["yarn", "postinstall"], ["bun install", "prepare"]] as const) {
      assert.equal(runs(run, { [hook]: "npm test" }), true, `${run}: ${hook}`);
      assert.equal(runs(run, { [hook]: "npm run verify", verify: "vitest run" }), true, `${run}: ${hook}, nested`);
      assert.equal(runs(run, { [hook]: "tsc" }), false, `${run}: ${hook}, build only`);
    }
  });

  it("does not count a hook the command does not run", () => {
    for (const [run, hook] of [["npm ci", "prepublishOnly"], ["npm ci", "preversion"], ["npm publish", "postinstall"], ["npm publish", "prepublish"], ["npm pack", "prepublishOnly"], ["npm version patch", "prepublishOnly"], ["npm publish --ignore-scripts", "prepublishOnly"],
      ["npm ci --ignore-scripts", "postinstall"], ["npm install -g npm", "postinstall"], ["npm view x", "prepare"]] as const) assert.equal(runs(run, { [hook]: "npm test" }), false, `${run}: ${hook}`);
  });

  it("counts a repository file run by a release hook, not by an install hook", () => {
    for (const body of ["node scripts/setup.mjs", "husky", "patch-package", "playwright install --with-deps", "npm run missing"]) {
      assert.equal(runs("npm ci", { postinstall: body }), false, body);
      assert.equal(runs("npm publish", { prepare: body }), false, body);
    }
    assert.equal(runs("npm publish", { prepublishOnly: "node scripts/check.mjs" }), true);
    assert.equal(runs("npm version patch", { preversion: "npm run missing" }), true);
    // Read once as an install hook, the same script still counts when a step runs it.
    assert.equal(runs("npm ci && npm run setup", { postinstall: "npm run setup", setup: "node scripts/setup.mjs" }), true);
  });

  it("reads the hooks of the package the command works on", () => {
    const tests = { prepublishOnly: "vitest run", postinstall: "vitest run" };
    for (const run of ["npm publish ./web", "npm publish -w @x/web", "cd web && npm publish", "npm --prefix web publish", "pnpm -r publish", "npm publish \"$PACKAGE\"", "npm ci", "npm ci --prefix web"]) assert.equal(runs(run, {}, web(tests)), true, run);
    for (const run of ["npm publish", "npm publish --tag next"]) assert.equal(runs(run, {}, web(tests)), false, run);
    assert.equal(workflowMayRunTests(wf("run: npm publish\n        working-directory: web"), {}, web(tests)), true);
  });

  it("runs the full suite, with the reason, and never plans the command itself", () => {
    const change = (run: string, scripts: Record<string, string>, packages = web({})) => classifyWorkflowChange(wf(`run: ${run}`), wf(`run: ${run}`, "22"), scripts, scripts, packages, packages);
    const hooked = (run: string) => ({ kind: "unknown", job: "j", reason: `runs \`${run}\`, whose package.json hooks run tests` });
    for (const [run, hook] of [["npm publish", "prepublishOnly"], ["npm version patch", "preversion"], ["npm ci", "postinstall"]] as const) assert.deepEqual(change(run, { [hook]: "vitest run" }), hooked(run));
    assert.deepEqual(change("npm ci", {}, web({ postinstall: "vitest run" })), hooked("npm ci"));
    assert.deepEqual(change("npm run ship", { ship: "npm publish", prepublishOnly: "vitest run" }), hooked("npm run ship"));
    // Planned as the job's test command before, which would have published.
    const releases: Record<string, string>[] = [{ release: "vitest run && npm publish" }, { release: "npm test && npm run ship", test: "vitest run", ship: "npm publish" }, { release: "vitest run", postrelease: "npm version patch" }];
    for (const scripts of releases) {
      assert.deepEqual(change("npm run release", scripts), { kind: "unknown", job: "j", reason: "runs `npm run release`, which runs tests and releases a package" });
    }
    assert.deepEqual(change("npm test", { test: "vitest run", release: "npm publish" }), { kind: "test-jobs", jobs: [{ job: "j", command: "npm test" }] });
  });
});

describe("workflow change classification", () => {
  it("reads a script named like a built-in command", () => {
    const wf = (run: string, node = "20") => `on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: ${node}\n      - run: ${run}\n`;
    for (const run of ["npm run ci", "yarn ci"]) {
      const scripts = { ci: "vitest run" };
      assert.deepEqual(classifyWorkflowChange(wf(run), wf(run, "22"), scripts, scripts), { kind: "test-jobs", jobs: [{ job: "j", command: run }] }, run);
      // The script runs a file that may run tests, so the job is not setup alone.
      const opaque = { ci: "node scripts/ci.mjs" };
      assert.equal(classifyWorkflowChange(wf(run), wf(run, "22"), opaque, opaque).kind, "unknown", run);
    }
  });

  const testWorkflow = (matrix = "20", extra = "") => `on: pull_request
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        node: [${matrix}]
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node }}
      - run: npm ci && npm test
${extra}`;

  it("keeps deploy, release, label and schedule-only workflows out of the test plan", () => {
    const before = `on:\n  schedule:\n    - cron: '0 0 * * *'\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm publish\n  labels:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/labeler@v6\n`;
    const after = before.replace("npm publish", "npm publish --tag next");
    assert.deepEqual(classifyWorkflowChange(before, after, {}, {}), { kind: "no-tests" });
  });

  it("extracts an understood test job when its command, environment, Node or matrix changes", () => {
    const before = testWorkflow();
    const after = testWorkflow("22", "    env:\n      CI: true\n").replace("npm test", "npm test -- --test-concurrency=1");
    assert.deepEqual(classifyWorkflowChange(before, after, { test: "node --test" }, { test: "node --test" }), {
      kind: "test-jobs",
      jobs: [{ job: "test", command: "npm test -- --test-concurrency=1" }],
    });
    assert.deepEqual(workflowJobTestCommands(after, "test", { test: "node --test" }), ["npm test -- --test-concurrency=1"]);
  });

  it("keeps unsupported test job edits global and names the job", () => {
    const before = testWorkflow();
    const after = testWorkflow("20", "    services:\n      postgres:\n        image: postgres\n");
    assert.deepEqual(classifyWorkflowChange(before, after, { test: "node --test" }, { test: "node --test" }), {
      kind: "unknown",
      job: "test",
      reason: "changes job field `services`",
    });
  });

  it("names the edited field, not an untouched unmodelled one", () => {
    const planner = (version: string) => `on: push
jobs:
  diffci:
    runs-on: ubuntu-latest
    env:
      DIFFCI_CLI_VERSION: "${version}"
    outputs:
      decision: \${{ steps.plan.outputs.decision }}
    steps:
      - run: npm test
`;
    assert.deepEqual(classifyWorkflowChange(planner("0.3.80"), planner("0.3.81"), { test: "node --test" }, { test: "node --test" }), {
      kind: "unknown",
      job: "diffci",
      reason: "changes `env` in a job with field `outputs`, which DiffCI cannot model",
    });
    assert.deepEqual(classifyWorkflowChange(undefined, planner("0.3.81"), {}, { test: "node --test" }), {
      kind: "unknown",
      job: "diffci",
      reason: "has job field `outputs` DiffCI cannot model",
    });
  });
});

describe("packageJsonChangeKind", () => {
  const pkg = (fields: Record<string, unknown>) => JSON.stringify({ name: "x", scripts: { test: "node --test", release: "npm publish" }, dependencies: { a: "1" }, ...fields });
  it("classifies version, files and non-test scripts as data", () => {
    assert.equal(packageJsonChangeKind(pkg({ version: "1.0.0" }), pkg({ version: "1.0.1" })), "data");
    assert.equal(packageJsonChangeKind(pkg({ files: ["dist"] }), pkg({ files: ["dist", "src"] })), "data");
    assert.equal(packageJsonChangeKind(pkg({}), pkg({ scripts: { test: "node --test", release: "npm publish --tag next" } })), "data");
  });
  it("keeps dependencies and the test closure behavioral", () => {
    assert.equal(packageJsonChangeKind(pkg({}), pkg({ dependencies: { a: "2" } })), "behavioral");
    assert.equal(packageJsonChangeKind(pkg({}), pkg({ scripts: { test: "node --test --test-concurrency=1", release: "npm publish" } })), "behavioral");
    assert.equal(packageJsonChangeKind(pkg({}), pkg({ scripts: { test: "node --test", release: "npm publish", pretest: "tsc" } })), "behavioral");
    assert.equal(packageJsonChangeKind(pkg({}), "{"), "behavioral");
  });
  it("keeps descriptive fields as metadata", () => {
    assert.equal(packageJsonChangeKind(pkg({ description: "a" }), pkg({ description: "b" })), "metadata");
  });
});

describe("end to end on a temporary repository", () => {
  it("needs no reader for a package.json edit limited to descriptive fields, and still selects one", async () => {
    const pkg = (extra: object) => JSON.stringify({ name: "f", version: "1.0.0", description: "a", type: "module", scripts: { test: "node --test" }, ...extra });
    const files = { "src/a.js": "export const a = 1;\n", "test/a.test.js": 'import { a } from "../src/a.js"; a;\n' };
    const reader = { "test/p.test.js": 'import { readFileSync } from "node:fs"; readFileSync("package.json", "utf8");\n' };
    const analyzeIn = async (base: Record<string, string>, change: Record<string, string>) => {
      const dir = repo(base);
      try { return await analyze(dir, change); } finally { rmSync(dir, { recursive: true, force: true }); }
    };
    for (const path of ["package.json", "packages/x/package.json"]) {
      const base = { ...files, "package.json": pkg({}), [path]: pkg({}) };
      const described = await analyzeIn(base, { [path]: pkg({ description: "b", author: "x" }) });
      assert.deepEqual(described.fallbackReasons, [], path);
      assert.deepEqual(described.affectedTests, [], path);
      const released = await analyzeIn(base, { [path]: pkg({ version: "1.0.1" }) });
      assert.deepEqual(released.fallbackReasons, [`Unknown changed file: ${path}`]);
    }
    const read = await analyzeIn({ ...files, ...reader, "package.json": pkg({}) }, { "package.json": pkg({ description: "b" }) });
    assert.deepEqual(read.fallbackReasons, []);
    assert.deepEqual(read.affectedTests.map((test) => test.path), ["test/p.test.js"]);
  });
  function repo(files: Record<string, string>): string {
    const dir = join(tmpdir(), `diffci-ref-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    initGitRepository(dir, { autocrlf: "false" });
    write(dir, files);
    execSync("git add -A && git commit --quiet -m base", { cwd: dir });
    return dir;
  }
  function write(dir: string, files: Record<string, string>) {
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
  }
  async function analyze(dir: string, change: Record<string, string>) {
    const base = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    write(dir, change);
    const head = commitAll(dir, "head");
    const delta = await analyzeGitDelta({ repoPath: dir, baseSha: base, headSha: head });
    assert.ok(delta.success);
    const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
    return new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) });
  }
  const base = {
    "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", type: "module", scripts: { test: "node --test", deploy: "wrangler deploy" } }, null, 2),
    "src/util.js": "export const one = 1;\n",
    "src/util.test.js": `import { one } from "./util.js";\nimport test from "node:test";\ntest("one", () => {});\n`,
    "site/index.html": "<html></html>\n",
    "tests/site.test.js": `import { readdirSync } from "node:fs";\nimport test from "node:test";\ntest("pages", () => readdirSync(new URL("../site/", import.meta.url)));\n`,
    "tests/version.test.js": `import { readFileSync } from "node:fs";\nimport test from "node:test";\ntest("v", () => JSON.parse(readFileSync("package.json", "utf8")).version);\n`,
    ".github/workflows/deploy.yml": "on: push\njobs:\n  d:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npx wrangler deploy\n",
    ".github/workflows/ci.yml": "on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci && npm test\n",
    "ops/cloudflare/wrangler.toml": "name = 'x'\n",
    "ops/cloudflare/README.md": "# ops\n",
    "orphan/notes.txt": "x\n",
  };

  it("selects the readers of changed site HTML instead of falling back", async () => {
    const dir = repo(base);
    try {
      const impact = await analyze(dir, { "site/index.html": "<html>2</html>\n" });
      assert.deepEqual(impact.fallbackReasons, []);
      assert.deepEqual(impact.affectedTests.map((t) => t.path), ["tests/site.test.js"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("stops searching for readers once the full suite is already required", async () => {
    const dir = repo(base);
    try {
      // orphan/notes.txt has no reader, so the run is full before site/index.html is reached.
      const impact = await analyze(dir, { "orphan/notes.txt": "y\n", "site/index.html": "<html>2</html>\n" });
      assert.ok(impact.fallbackRequired);
      assert.deepEqual(impact.fallbackReasons, ["Unknown changed file: orphan/notes.txt"]);
      assert.deepEqual(impact.riskSignals.find((signal) => signal.reason === "READERS_NOT_SEARCHED")?.paths, ["site/index.html"]);
      assert.deepEqual(impact.affectedTests.map((t) => t.path), []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("selects tests that read package.json for a version bump", async () => {
    const dir = repo(base);
    try {
      const impact = await analyze(dir, { "package.json": base["package.json"].replace('"1.0.0"', '"1.0.1"') });
      assert.deepEqual(impact.fallbackReasons, []);
      assert.deepEqual(impact.affectedTests.map((t) => t.path), ["tests/version.test.js"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  describe("changelog notes without a file extension (#624)", () => {
    const note = "changelog/unreleased/5069";
    const text = "Bugfix: Crash on start\n\nThe app no longer crashes.\n\nhttps://example.com/pull/5069\n";
    const files = { ...base, [note]: text, "changelog/0.9.0_2024-02-12/issue-12": text };
    async function inRepo(extra: Record<string, string>, change: Record<string, string>, removed: string[] = []) {
      const dir = repo({ ...files, ...extra });
      try {
        for (const path of removed) rmSync(join(dir, path));
        const impact = await analyze(dir, change);
        return { reasons: impact.fallbackReasons, tests: impact.affectedTests.map((test) => test.path) };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    const none = { reasons: [], tests: [] };

    it("selects no test when nothing reads the note", async () => {
      assert.deepEqual(await inRepo({}, { [note]: `${text}2\n` }), none);
      assert.deepEqual(await inRepo({}, { "changelog/unreleased/fix-login": text }), none);
      assert.deepEqual(await inRepo({}, { "changelog/0.9.0_2024-02-12/issue-12": `${text}2\n` }), none);
    });
    it("covers a deleted note and one a release moves to its version", async () => {
      assert.deepEqual(await inRepo({}, {}, [note]), none);
      assert.deepEqual(await inRepo({}, { "changelog/1.0.0_2024-07-01/5069": text }, [note]), none);
    });
    it("still selects a test that names the note or lists its folder", async () => {
      const reader = (call: string) => ({ "tests/notes.test.js": `import { readFileSync, readdirSync } from "node:fs";\nimport test from "node:test";\ntest("notes", () => ${call});\n` });
      const found = { reasons: [], tests: ["tests/notes.test.js"] };
      assert.deepEqual(await inRepo(reader(`readFileSync("${note}", "utf8")`), { [note]: `${text}2\n` }), found);
      assert.deepEqual(await inRepo(reader(`readdirSync("changelog/unreleased")`), { [note]: `${text}2\n` }), found);
      assert.deepEqual(await inRepo(reader(`readdirSync("changelog/unreleased")`), {}, [note]), found);
    });
    it("keeps the full suite for anything else in a changelog folder", async () => {
      for (const path of ["changelog/unreleased/data.bin", "changelog/unreleased/.config", "changelog/generate", "changelog/tools/generate", "changelog/unreleased/nested/5069", "src/changelog/unreleased/5069"]) {
        assert.deepEqual((await inRepo({ [path]: "a\n" }, { [path]: "b\n" })).reasons, [`Unknown changed file: ${path}`], path);
      }
    });
    it("searches a file too large to read for the note instead of giving up (ownCloud's 9 MB sbom.json)", async () => {
      const sbom = (name: string, size = 1_100_000) => ({ "sbom.json": JSON.stringify({ components: [name, "x".repeat(size)] }) });
      const blocked = [`Unknown changed file: ${note}`];
      assert.deepEqual(await inRepo(sbom("pkg:maven/a/b@1"), { [note]: `${text}2\n` }), none);
      assert.deepEqual((await inRepo(sbom(note), { [note]: `${text}2\n` })).reasons, blocked);
      assert.deepEqual((await inRepo(sbom("changelog/unreleased"), { [note]: `${text}2\n` })).reasons, blocked);
      assert.deepEqual((await inRepo(sbom("pkg:maven/a/b@1", 33_600_000), { [note]: `${text}2\n` })).reasons, blocked);
    });
    it("keeps the full suite for a program stored as a note", async () => {
      assert.deepEqual((await inRepo({ [note]: "#!/bin/sh\nexit 0\n" }, { [note]: "#!/bin/sh\nexit 1\n" })).reasons, [`Unknown changed file: ${note}`]);
    });
    it("does not clear another unknown file renamed to or from a note", async () => {
      const long = text.repeat(20);
      assert.deepEqual((await inRepo({ "data/blob": long }, { "changelog/unreleased/blob": long }, ["data/blob"])).reasons, ["Unknown changed file: data/blob"]);
      assert.deepEqual((await inRepo({ "changelog/unreleased/blob": long }, { "data/blob": long }, ["changelog/unreleased/blob"])).reasons, ["Unknown changed file: data/blob"]);
    });
  });

  it("narrows deploy workflows and understood test-job changes, but names unsupported job changes", async () => {
    const dir = repo(base);
    try {
      const deploy = await analyze(dir, { ".github/workflows/deploy.yml": base[".github/workflows/deploy.yml"].replace("deploy\n", "deploy --env staging\n") });
      // A workflow that runs no tests is loaded only by GitHub; with nothing naming it, the suite
      // cannot observe it (2026-10-28).
      assert.deepEqual(deploy.fallbackReasons, []);
      assert.deepEqual(deploy.affectedTests, []);
      const ci = await analyze(dir, { ".github/workflows/ci.yml": base[".github/workflows/ci.yml"].replace("npm test", "npm test -- --test-concurrency=1") });
      assert.deepEqual(ci.fallbackReasons, []);
      assert.deepEqual(ci.affectedTests, []);
      assert.deepEqual(ci.workflowTestCommands, [{ workflow: ".github/workflows/ci.yml", job: "t", command: "npm test -- --test-concurrency=1" }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps an unsupported workflow test job global and names its workflow and job", async () => {
    const dir = repo(base);
    try {
      const unsupported = `${base[".github/workflows/ci.yml"]}    services:\n      db:\n        image: postgres\n`;
      const impact = await analyze(dir, { ".github/workflows/ci.yml": unsupported });
      assert.ok(impact.fallbackRequired);
      assert.ok(impact.fallbackReasons.some((reason) => reason.includes(".github/workflows/ci.yml job t") && reason.includes("services")));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("treats ops documentation as documentation and ops definitions as global", async () => {
    const dir = repo(base);
    try {
      const docs = await analyze(dir, { "ops/cloudflare/README.md": "# ops 2\n" });
      assert.deepEqual(docs.fallbackReasons, []);
      // Nothing in this repository runs a Worker, so a wrangler config no test reads is outside the
      // suite (2026-10-29).
      const unread = await analyze(dir, { "ops/cloudflare/wrangler.toml": "name = 'y'\n" });
      assert.deepEqual(unread.fallbackReasons, []);
      assert.deepEqual(unread.affectedTests, []);
      // Once a test runs a Worker through Miniflare, the config is global again.
      const workers = await analyze(dir, {
        "tests/worker.test.js": `import test from "node:test";\nimport { Miniflare } from "miniflare";\ntest("w", () => new Miniflare({}));\n`,
        "ops/cloudflare/wrangler.toml": "name = 'z'\n",
      });
      assert.ok(workers.fallbackReasons.includes("Infrastructure definition(s) changed; full validation required: ops/cloudflare/wrangler.toml"));
      // Other deployment definitions stay global regardless.
      const docker = await analyze(dir, { "ops/cloudflare/Dockerfile": "FROM node:24\n" });
      assert.ok(docker.fallbackReasons.some((reason) => reason.startsWith("Infrastructure definition(s) changed")));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("treats custom-named Worker configs as outside the suite only when no Worker can run (#378)", async () => {
    const path = "openNext/customWorkers/defaultWrangler.jsonc";
    const dir = repo({ ...base, [path]: '{ "name": "worker" }\n' });
    try {
      const outside = await analyze(dir, { [path]: '{ "name": "worker-v2" }\n' });
      assert.deepEqual(outside.fallbackReasons, []);
      const workers = await analyze(dir, {
        "tests/worker.test.js": `import test from "node:test";\nimport { Miniflare } from "miniflare";\ntest("w", () => new Miniflare({}));\n`,
        [path]: '{ "name": "worker-v3" }\n',
      });
      assert.ok(workers.fallbackReasons.some((reason) => reason.includes(path)), workers.fallbackReasons.join("\n"));
    } finally { rmSync(dir, { recursive: true, force: true }); }

    // A workspace unit command can load the same config even when no source file names a Workers API.
    const workspaceDir = repo({
      ...base,
      [path]: '{ "name": "worker" }\n',
      "packages/worker/package.json": JSON.stringify({ name: "worker", scripts: { unit: "wrangler test --config ../../openNext/customWorkers/defaultWrangler.jsonc" } }),
    });
    try {
      const workspaceWorker = await analyze(workspaceDir, { [path]: '{ "name": "worker-v2" }\n' });
      assert.ok(workspaceWorker.fallbackReasons.some((reason) => reason.includes(path)), workspaceWorker.fallbackReasons.join("\n"));
    } finally { rmSync(workspaceDir, { recursive: true, force: true }); }
  });

  it("selects a test added to an explicit test list instead of falling back", async () => {
    const listed = { ...base, "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", type: "module", scripts: { test: "node --test src/util.test.js tests/site.test.js" } }, null, 2) };
    const dir = repo(listed);
    try {
      const impact = await analyze(dir, { "package.json": listed["package.json"].replace("src/util.test.js", "src/util.test.js tests/version.test.js") });
      assert.deepEqual(impact.fallbackReasons, []);
      assert.ok(impact.affectedTests.some((t) => t.path === "tests/version.test.js"));
      const flag = await analyze(dir, { "package.json": listed["package.json"].replace("node --test", "node --test --test-concurrency=1") });
      assert.ok(flag.fallbackReasons.some((reason) => reason.startsWith("Dependency manifest changed")));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("treats an unnamed .env.example as outside the suite, and selects tests that read it", async () => {
    const dir = repo({ ...base, ".env.example": "A=1\n" });
    try {
      const unnamed = await analyze(dir, { ".env.example": "A=1\nB=2\n" });
      assert.deepEqual(unnamed.fallbackReasons, []);
      assert.deepEqual(unnamed.affectedTests, []);
      const named = await analyze(dir, {
        "tests/env.test.js": `import { readFileSync } from "node:fs";\nimport test from "node:test";\ntest("env", () => readFileSync(".env.example", "utf8"));\n`,
        ".env.example": "A=1\nB=3\n",
      });
      assert.deepEqual(named.fallbackReasons, []);
      assert.deepEqual(named.affectedTests.map((t) => t.path), ["tests/env.test.js"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps .env.example unknown when a loader reads it by default", async () => {
    const dir = repo({ ...base, ".env.example": "A=1\n", "package.json": base["package.json"].replace('"type"', '"dependencies": { "dotenv-safe": "9.1.0" }, "type"') });
    try {
      const impact = await analyze(dir, { ".env.example": "A=1\nB=2\n" });
      assert.deepEqual(impact.fallbackReasons, ["Unknown changed file: .env.example"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("resolves infrastructure code outside the graph through the tests that read it", async () => {
    const files = {
      ...base,
      "ops/cloudflare/src/index.js": "export default { fetch() { return new Response('ok'); } };\n",
      "ops/cloudflare/src/index.test.mjs": `import { readFileSync } from "node:fs";\nimport test from "node:test";\ntest("entry", () => readFileSync(new URL("./index.js", import.meta.url), "utf8"));\n`,
      // Another Worker's config names its own ./src/index.js; that is a different file.
      "ops/builder/wrangler.jsonc": `{ "main": "./src/index.js" }\n`,
    };
    const dir = repo(files);
    try {
      const impact = await analyze(dir, { "ops/cloudflare/src/index.js": "export default { fetch() { return new Response('ok2'); } };\n" });
      assert.deepEqual(impact.fallbackReasons, []);
      assert.deepEqual(impact.affectedTests.map((t) => t.path), ["ops/cloudflare/src/index.test.mjs"]);
      // A default-named wrangler config that runs the file keeps it global: `wrangler dev` names neither.
      write(dir, { "ops/cloudflare/wrangler.toml": `main = "src/index.js"\n` });
      execSync("git add -A && git commit --quiet -m config", { cwd: dir });
      const deployed = await analyze(dir, { "ops/cloudflare/src/index.js": "export default { fetch() { return new Response('ok3'); } };\n" });
      assert.ok(deployed.fallbackReasons.some((reason) => reason.startsWith("Infrastructure code ops/cloudflare/src/index.js is outside the dependency graph")));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps an unreferenced file unknown", async () => {
    const dir = repo(base);
    try {
      const impact = await analyze(dir, { "orphan/notes.txt": "y\n" });
      assert.deepEqual(impact.fallbackReasons, ["Unknown changed file: orphan/notes.txt"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps ordinary data in the full CLI plan even alongside a modeled no-reader lockfile", () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }),
      "yarn.lock": "# yarn lockfile v1\n",
      "data/input.csv": "ready\n",
      "src/value.js": "export const value = 1;\n",
      "tests/value.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { value } from "../src/value.js";\ntest("positive value", () => assert.ok(value > 0));\n`,
      // The path comes from the test process's environment, so static references cannot find it.
      "tests/runtime.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\ntest("runtime input remains ready", () => assert.equal(readFileSync(process.env.INPUT_FILE, "utf8"), "ready\\n"));\n`,
    });
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const env: NodeJS.ProcessEnv = { ...process.env, INPUT_FILE: join(dir, "data/input.csv") };
    // Node otherwise skips a child --test run because it inherits the current test-file marker.
    delete env.NODE_TEST_CONTEXT;
    const execute = (paths: string[] = []) => {
      const result = spawnSync(process.execPath, ["--test", ...paths], { cwd: dir, env, encoding: "utf8" });
      assert.equal(result.error, undefined);
      return result;
    };
    const change = (files: Record<string, string>) => {
      write(dir, files);
      execFileSync("git", ["add", "-A"], { cwd: dir });
      execFileSync("git", ["commit", "--quiet", "-m", "head"], { cwd: dir });
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    };
    const plan = (base: string, head: string) => {
      const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../../src/cli.ts", import.meta.url)), "plan", "--repo", dir, "--base", base, "--head", head], { cwd: root, encoding: "utf8" });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      return (JSON.parse(result.stdout) as { plan: ExecutionPlan }).plan;
    };
    try {
      const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
      const baseline = execute();
      assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
      assert.match(baseline.stdout, /tests 2/);

      const controlHead = change({ "src/value.js": "export const value = 2;\n", "yarn.lock": "# yarn lockfile v1\n# regenerated\n" });
      const control = plan(base, controlHead);
      assert.equal(control.mode, "SELECTIVE");
      assert.deepEqual(control.fallbackReasons, []);
      assert.deepEqual(control.selectedTests, ["tests/value.test.js"]);
      const controlRun = execute(control.selectedTests);
      assert.equal(controlRun.status, 0, controlRun.stdout + controlRun.stderr);
      assert.match(controlRun.stdout, /tests 1/);

      const brokenHead = change({ "data/input.csv": "changed\n" });
      const dataOnly = plan(controlHead, brokenHead);
      const withLockfile = plan(base, brokenHead);
      for (const [name, result] of [["ordinary data", dataOnly], ["data with a modeled lockfile", withLockfile]] as const) {
        assert.equal(result.mode, "FULL", name);
        assert.equal(result.safety.fallbackRequired, true);
        assert.deepEqual(result.fallbackReasons, ["Unknown changed file: data/input.csv"]);
        assert.deepEqual(result.selectedTests, ["tests/runtime.test.js", "tests/value.test.js"]);
        assert.deepEqual(result.skippedTests, []);
      }
      // Both plans include the runtime reader. The previously selected subset alone still passes.
      assert.equal(execute(control.selectedTests).status, 0);
      const caught = execute(withLockfile.selectedTests);
      assert.equal(caught.status, 1, caught.stdout + caught.stderr);
      assert.match(caught.stdout, /runtime input remains ready/);
      assert.match(caught.stdout, /tests 2/);
      assert.match(caught.stdout, /fail 1/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("reference search cost", () => {
  it("searches each target once per analysis, with the same answers as separate searches", () => {
    const files: Record<string, string> = {
      "research/index.json": `{"runs": ["research/a.json", "research/b.json"]}`,
      "scripts/report.sh": `cat research/index.json`,
      "tests/report.test.ts": `spawnSync("sh", ["scripts/report.sh"]);`,
      "research/a.json": "{}",
      "research/b.json": "{}",
    };
    for (let i = 0; i < 200; i++) files[`site/page-${i}.html`] = `<a href="/p/${i}">page</a>`;
    const shared = input(files);
    const first = resolveFileReferences("research/a.json", shared);
    const second = resolveFileReferences("research/b.json", shared);
    for (const [path, resolution] of [["research/a.json", first], ["research/b.json", second]] as const) {
      assert.deepEqual(resolution, resolveFileReferences(path, input(files)));
      assert.deepEqual(resolution.tests, ["tests/report.test.ts"]);
    }
  });

  it("stays linear on a large file full of matching words, and an ignore list far back still counts as a reference", () => {
    const words = Array.from({ length: 40_000 }, () => `"data/x.json"`).join(",");
    const content = `{"exclude": [${words}]}`;
    const started = Date.now();
    assert.equal(contentNamesPath(content, "tool.json", "data/x.json", referencePattern(referenceTokens("data/x.json")), true), true);
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
    assert.equal(contentNamesPath(`{"exclude": ["data/x.json"]}`, "tool.json", "data/x.json", referencePattern(referenceTokens("data/x.json")), true), false);
  });
});

describe("path.join arguments read as one path (2026-11-20)", () => {
  const names = (content: string, target: string, reader = "scripts/check.js") =>
    contentNamesPath(content, reader, target, referencePattern(referenceTokens(target)), true);

  it("folds adjacent literal arguments and marks a run after a variable", () => {
    assert.equal(foldJoinedLiterals(`path.join("ops", "cloudflare-d1", "gateway", "x.mjs")`), `path.join("ops/cloudflare-d1/gateway/x.mjs")`);
    assert.equal(foldJoinedLiterals(`path.join(root, "ops", 'cloudflare-d1', \`x.mjs\`)`), `path.join(root, "$base/ops/cloudflare-d1/x.mjs")`);
    assert.equal(foldJoinedLiterals(`join(root, "ops", name, "x.json")`), `join(root, "ops", name, "x.json")`);
    assert.equal(foldJoinedLiterals(`join(root, \`ops/\${dir}\`, "x")`), `join(root, \`ops/\${dir}\`, "x")`);
    assert.equal(foldJoinedLiterals(`["a", "b"].join(", ")`), `["a", "b"].join(", ")`);
  });

  it("does not let a joined path to a sibling name every file under its directories", () => {
    const reader = `const s = readFileSync(path.join(root, "ops", "cloudflare-d1", "gateway", "session.mjs"), "utf8");`;
    assert.equal(names(reader, "ops/cloudflare-d1/staging-sync/plans.json"), false);
    assert.equal(names(reader, "ops/cloudflare-d1/gateway/session.mjs"), true);
  });

  it("still counts a join that ends at an ancestor or continues through a variable", () => {
    const target = "ops/cloudflare-d1/staging-sync/plans.json";
    assert.equal(names(`readdirSync(path.join(root, "ops", "cloudflare-d1"))`, target), true);
    assert.equal(names(`readFileSync(path.join(root, "ops", "cloudflare-d1", name))`, target), true);
    assert.equal(names(`readFileSync(path.join(__dirname, "..", "ops", "cloudflare-d1", "staging-sync", "plans.json"))`, target), true);
    assert.equal(names(`readFileSync(path.join("ops", "cloudflare-d1", "staging-sync", "plans.json"))`, target), true);
  });

  it("no longer falls back when npm test runs a script that joins a path to a sibling", () => {
    const result = resolveFileReferences("ops/cloudflare-d1/staging-sync/plans.json", input({
      "ops/cloudflare-d1/staging-sync/plans.json": "{}",
      "scripts/test-security.js": `readProjectFile(path.join("ops", "cloudflare-d1", "gateway", "session.mjs"));`,
      "scripts/d1-staging-sync.test.mjs": `import plans from "../ops/cloudflare-d1/staging-sync/plans.json" with { type: "json" };`,
      "package.json": JSON.stringify({ scripts: { test: "node --test && node scripts/test-security.js" } }),
    }, []));
    assert.deepEqual(result.unresolvable, []);
    assert.deepEqual(result.tests, ["scripts/d1-staging-sync.test.mjs"]);
  });
});

describe("paths named only in code comments (2026-11-23)", () => {
  const target = "ops/cloudflare/src/index.js";
  const names = (content: string, reader = "src/lib/policy.ts") =>
    contentNamesPath(content, reader, target, referencePattern(referenceTokens(target)), false);

  it("does not count a path a script names only in comments", () => {
    assert.equal(names(`// see the 301 in ops/cloudflare/src/index.js\nexport const x = 1;`), false);
    assert.equal(names(`/* the worker (ops/cloudflare/src/index.js) also\n * checks this */\nexport const x = 1;`), false);
    assert.equal(names(`export const x = 1; // ops/cloudflare/src/index.js`), false);
    assert.equal(names(`/** @see ops/cloudflare/src/index.js */\nexport function f() {}`, "src/lib/policy.mjs"), false);
  });

  it("still counts a real read, whatever the comments around it", () => {
    assert.equal(names(`// reads the worker\nconst src = readFileSync("ops/cloudflare/src/index.js", "utf8");`), true);
    assert.equal(names("const p = `ops/cloudflare/src/index.js`; // and a comment"), true);
    // A `//` inside a string, a template literal or a regex starts no comment.
    assert.equal(names(`const u = "https://example.com"; const p = "ops/cloudflare/src/index.js";`), true);
    assert.equal(names("const u = `https://x.test/${a}`; read('ops/cloudflare/src/index.js');"), true);
    assert.equal(names(String.raw`const r = /https?:\/\//; read("ops/cloudflare/src/index.js");`), true);
    assert.equal(names(`const el = <a href="https://x.test">{read("ops/cloudflare/src/index.js")}</a>;`, "src/page.tsx"), true);
  });

  it("keeps triple-slash directives, which the compiler loads", () => {
    const content = `/// <reference path="./types.d.ts" />\n// other\nexport {};`;
    assert.match(withoutCodeComments(content, "a.ts"), /\/\/\/ <reference path="\.\/types\.d\.ts" \/>/);
    assert.doesNotMatch(withoutCodeComments(content, "a.ts"), /other/);
  });

  it("keeps line breaks and length, so positions still line up", () => {
    const content = `a(); // x\n/* y\n z */ b();`;
    const blanked = withoutCodeComments(content, "a.js");
    assert.equal(blanked.length, content.length);
    assert.equal(blanked.split("\n").length, content.split("\n").length);
    assert.match(blanked, /a\(\);/);
    assert.match(blanked, /b\(\);/);
  });

  it("leaves comments in non-script readers to the existing rules", () => {
    assert.equal(contentNamesPath(`# ops/cloudflare/src/index.js\nrun: node ops/cloudflare/src/index.js`, ".github/workflows/x.yml", target, referencePattern(referenceTokens(target)), false), true);
  });

  it("selects only the real reader's tests when the others only mention the file in comments", () => {
    const result = resolveFileReferences(target, input({
      [target]: "export default {};",
      "src/lib/route-cache-policy.ts": `// It does NOT cover an empty serving pool: ops/cloudflare/src/index.js\nexport const policy = 1;`,
      "src/lib/write-freeze.ts": `/* enforced by the worker (ops/cloudflare/src/index.js) */\nexport const freeze = 1;`,
      "tests/worker-source.test.ts": `const src = readFileSync("ops/cloudflare/src/index.js", "utf8");`,
    }));
    assert.deepEqual(result.unresolvable, []);
    assert.deepEqual(result.tests, ["tests/worker-source.test.ts"]);
    assert.deepEqual(result.code, []);
  });
});

describe("joins on a directory the script names exactly (2026-11-23)", () => {
  it("works out repository directories from the script's own location", () => {
    const cjs = knownPathBases(`const path = require("node:path");\nconst root = path.resolve(__dirname, "..");\nconst api = path.join(root, "src", "app", "api");`, "scripts/test-security.js");
    assert.equal(cjs.get("root"), "");
    assert.equal(cjs.get("api"), "src/app/api");
    assert.equal(cjs.get("__dirname"), "scripts");
    const esm = knownPathBases(`import { dirname, join } from "node:path";\nimport { fileURLToPath } from "node:url";\nconst __dirname = dirname(fileURLToPath(import.meta.url));\nconst root = join(__dirname, "..", "..");`, "packages/a/build.mjs");
    assert.equal(esm.get("__dirname"), "packages/a");
    assert.equal(esm.get("root"), "");
    const url = knownPathBases(`const ROOT = fileURLToPath(new URL("../", import.meta.url));`, "tests/x.test.ts");
    assert.equal(url.get("ROOT"), "");
  });

  it("trusts nothing that could be another directory", () => {
    const bases = knownPathBases([
      `const cwd = process.cwd();`,
      `const outside = path.resolve(__dirname, "../../..");`,
      `const shadowed = path.resolve(__dirname, "..");`,
      `function scan(shadowed) { return path.join(shadowed, "src"); }`,
      `let moved = path.resolve(__dirname, "..");`,
      `moved = "/tmp";`,
      `const fromEnv = path.join(process.env.ROOT, "src");`,
      `const absolute = path.resolve(__dirname, "/etc");`,
    ].join("\n"), "scripts/x.js");
    for (const name of ["cwd", "outside", "shadowed", "moved", "fromEnv", "absolute"]) assert.equal(bases.get(name), undefined, name);
  });

  const target = "ops/cloudflare/src/index.js";
  const securityScript = [
    `const path = require("node:path");`,
    `const root = path.resolve(__dirname, "..");`,
    `const apiRoot = path.join(root, "src", "app", "api");`,
    `for (const file of [...projectFiles(path.join(root, "src")), ...projectFiles(path.join(root, "scripts"))]) check(file);`,
  ].join("\n");
  const names = (content: string, path: string, reader = "scripts/test-security.js") =>
    contentNamesPath(content, reader, path, referencePattern(referenceTokens(path, { ancestors: true })), true);

  it("reads path.join(root, \"src\") as the repository's src/, not every directory called src", () => {
    assert.equal(names(securityScript, target), false);
    assert.equal(names(securityScript, "src/lib/security/route-cache-policy.ts"), true);
    assert.equal(names(securityScript, "src/app/api/health/route.ts"), true);
    assert.equal(names(securityScript, "scripts/check.mjs"), true);
  });

  it("keeps the conservative reading when the base is unknown", () => {
    assert.equal(names(`function scan(root) { return readdirSync(path.join(root, "src")); }`, target), true);
    assert.equal(names(`const root = process.cwd();\nreaddirSync(path.join(root, "src"));`, target), true);
  });

  it("names a directory that contains the file, and a glob from the root", () => {
    assert.equal(names(`const root = path.resolve(__dirname, "..");\nwalk(path.join(root, "ops", "cloudflare"));`, target), true);
    assert.equal(names(`const root = path.resolve(__dirname, "..");\nglobSync(path.join(root, "ops/**/*.js"));`, target), true);
    assert.equal(names(`const root = path.resolve(__dirname, "..");\nwalk(path.join(root, "ops", "other"));`, target), false);
  });

  it("no longer makes a script npm test runs block every change under ops/cloudflare/src", () => {
    const files: Record<string, string> = {
      [target]: "export default {};",
      "package.json": JSON.stringify({ scripts: { test: "node scripts/test-security.js && node --test tests" } }),
      "scripts/test-security.js": securityScript,
      "tests/worker-source.test.ts": `const src = readFileSync("ops/cloudflare/src/index.js", "utf8");`,
    };
    const result = resolveFileReferences(target, input(files, []));
    assert.deepEqual(result.unresolvable, []);
    assert.deepEqual(result.tests, ["tests/worker-source.test.ts"]);
  });
});

describe("testReachableWorkspaceScripts (#504)", () => {
  const pkg = (dir: string, name: string, scripts: Record<string, string>, dependencies: string[] = []) => ({ dir, name, scripts, dependencies });
  const site = pkg("packages/site", "@fx/site", { dev: "astro dev", build: "astro build" });
  const app = pkg("packages/app", "@fx/app", { test: "vitest run", build: "vite build", lint: "eslint ." });
  it("keeps each package's test lifecycle and leaves out scripts no test command runs", () => {
    assert.deepEqual(testReachableWorkspaceScripts([site, app], []), ["vitest run"]);
  });
  it("follows Turbo dependsOn: ^task in workspace dependencies, task in the same package, pkg#task by name", () => {
    const turbo = { test: { dependsOn: ["^build"] }, build: {} };
    assert.deepEqual(testReachableWorkspaceScripts([site, app], [], turbo), ["vitest run"], "app does not depend on site");
    const dependent = pkg("packages/app", "@fx/app", app.scripts, ["@fx/site"]);
    assert.deepEqual(testReachableWorkspaceScripts([site, dependent], [], turbo), ["vitest run", "astro build"]);
    assert.deepEqual(testReachableWorkspaceScripts([site, app], [], { test: { dependsOn: ["build", "@fx/site#build"] } }), ["vitest run", "vite build", "astro build"]);
    assert.equal(testReachableWorkspaceScripts([site, app], [], { test: { dependsOn: ["@fx/unknown#build"] } }), undefined);
  });
  it("adds a script or task the root's test closure names, and gives up on a runner given a variable", () => {
    assert.deepEqual(testReachableWorkspaceScripts([site, app], ["turbo run lint"]), ["vitest run", "eslint ."]);
    assert.equal(testReachableWorkspaceScripts([site, app], ["pnpm -r run $TASK"]), undefined);
  });
  it("matches script names with regex metacharacters and repeated substring occurrences at exact boundaries", () => {
    const closure = testScriptClosure({
      test: 'npm run "test:unit+e2e" && echo rebuild-all && (npm run build.v1) && CMD=check[0]',
      "test:unit+e2e": "vitest run",
      "build.v1": "tsc",
      "check[0]": "node check.mjs",
      build: "echo should-not-match-rebuild-all-or-build.v1",
      "test:unit": "echo should-not-match-prefix-of-test:unit+e2e",
      "a$b^c": "echo unused",
    });
    assert.deepEqual([...closure].sort(), ["build.v1", "check[0]", "test", "test:unit+e2e"]);

    // Later occurrence at a real boundary still matches after an earlier non-boundary substring hit.
    const secondHit = testScriptClosure({
      test: "echo rebuild && npm run build",
      build: "tsc",
    });
    assert.deepEqual([...secondHit].sort(), ["build", "test"]);

    // Property-based equivalence against the exact RegExp token-boundary definition.
    const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const tokenChar = fc.constantFrom("a", "b", " ", "\t", "\n", '"', "'", "=", "&", "|", ";", "(", ")", ":", ".", "+", "$", "^", "[", "]", "*");
    const tokenStr = fc.array(tokenChar, { minLength: 0, maxLength: 16 }).map((chars) => chars.join(""));
    fc.assert(fc.property(tokenStr, tokenStr, (body, candidate) => {
      if (candidate === "test" || candidate === "pretest" || candidate === "posttest") return;
      const actual = testScriptClosure({ test: body, [candidate]: "echo ok" }).has(candidate);
      const expected = new RegExp(`(?:^|[\\s"'=&|;(])${escapeRx(candidate)}(?=$|[\\s"'&|;)])`).test(body);
      assert.equal(actual, expected);
    }), { numRuns: 300 });
  });
});

describe("directory-segment and git-command boundary matching", () => {
  it("matches directory segments containing regex metacharacters and multiline boundaries", () => {
    const target = "app/routes/_auth+/index.ts";
    const pattern = referencePattern(referenceTokens(target, { ancestors: false }));
    assert.equal(contentNamesPath('const f = "index.ts";\nconst d = "_auth+";\n', "src/other.ts", target, pattern, false), true);
    assert.equal(contentNamesPath('const f = "index.ts";\nconst d = "_auth++";\n', "src/other.ts", target, pattern, false), false);
    assert.equal(contentNamesPath('const f = "index.ts";\nconst d = "x_auth+";\n', "src/other.ts", target, pattern, false), false);
    assert.equal(contentNamesPath('const f = "index.ts";\nconst d = "routes";\n', "src/other.ts", target, pattern, false), true);
    assert.equal(contentNamesPath('const f = "index.ts";\nconst g = "index.ts";\n', "src/other.ts", target, pattern, false), false);
  });
  it("detects git grep and git ls-files commands in repositoryListing", () => {
    assert.equal(repositoryListing('execSync("git grep foo");', "tests/check.test.ts"), "contents");
    assert.equal(repositoryListing('execSync("git -C repo ls-files");', "tests/check.test.ts"), "names");
    assert.equal(repositoryListing('execSync("git ls-files");', "tests/check.test.ts"), "names");
    assert.equal(repositoryListing('execFileSync("git", ["ls-files"]); readFileSync("a");', "tests/check.test.ts"), "contents");
    assert.equal(repositoryListing('execSync("git ls-files-extra");', "tests/check.test.ts"), undefined);
  });
});
