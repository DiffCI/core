/**
 * Deno projects (DiffCI/core#589): `deno.json` without a `package.json`, read statically.
 *
 * The ground rules under test: an import that cannot be resolved and a setting that cannot be read fall back to
 * the full suite, and the selected command keeps the flags of the repository's own test task.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { analyzeGitDelta, computeAnalysis } from "../../src/git/git-diff.js";
import type { ChangedFile, GitDelta } from "../../src/git/types.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { commandSpecToString } from "../../src/planner/test-command.js";
import { analyzeRepository } from "../../src/repo/analyzer.js";
import { denoConfigVersionOnly, denoReferencedSpecifiers, denoSpawnedEntries, readDenoProject, readDenoTestCommand } from "../../src/repo/deno.js";
import { buildDependencyGraph, classifyRepositoryProject } from "../../src/repo/graph.js";
import { repositoryFileReader } from "../../src/repo/file-references.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { classifyWorkflowChange, workflowFeedsTests, workflowMayRunTests } from "../../src/repo/workflow-test-steps.js";
import { commitAll, initGitRepository } from "../git-fixture.js";

type Files = Record<string, string | object>;

async function withRepo(files: Files, run: (root: string) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "diffci-deno-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content, null, 2));
    }
    await run(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

async function planFor(root: string, path: string, changeType: ChangedFile["changeType"] = "modified") {
  const files: ChangedFile[] = [{ path, changeType }];
  const delta: GitDelta = {
    baseSha: "base", headSha: "head", files, directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: computeAnalysis(files),
  };
  const graph = await buildDependencyGraph({ repoPath: root });
  const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile);
  const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta, impact, profile: graph.profile });
  return { graph, impact, mode: plan.mode, reasons: impact.fallbackReasons.join("\n"), tests: impact.affectedTests.map((test) => test.path).sort(), commands: plan.commandSpecs.map(commandSpecToString) };
}

const TASK = { tasks: { test: "deno test -A" } };
const testOf = (specifier: string) => `import * as m from "${specifier}";\nDeno.test("x", () => { if (!m) throw new Error(); });\n`;
const SIMPLE: Files = {
  "deno.json": TASK,
  "a.ts": "export const a = 1;\n", "a_test.ts": testOf("./a.ts"),
  "b.ts": "export const b = 1;\n", "b_test.ts": testOf("./b.ts"),
};
const testsIn = (root: string) => analyzeRepository({ repoPath: root }).testFilePaths;

describe("Deno detection", () => {
  it("analyses sources without a package.json and selects the importing test", async () => {
    await withRepo(SIMPLE, async (root) => {
      assert.deepEqual(classifyRepositoryProject(root), { capable: true, reason: "Deno project (deno.json)" });
      const plan = await planFor(root, "a.ts");
      assert.equal(plan.graph.confidence, "COMPLETE");
      assert.equal(plan.mode, "SELECTIVE", plan.reasons);
      assert.deepEqual(plan.tests, ["a_test.ts"]);
      assert.deepEqual(plan.commands, ["deno test -A a_test.ts"]);
    });
  });

  it("reads deno.jsonc with comments, and prefers deno.json", async () => {
    await withRepo({ ...SIMPLE, "deno.json": "", "deno.jsonc": "x" }, async (root) => {
      rmSync(join(root, "deno.json"));
      writeFileSync(join(root, "deno.jsonc"), "{\n  // flags\n  \"tasks\": { \"test\": \"deno test --allow-read\", },\n}\n");
      assert.deepEqual((await planFor(root, "b.ts")).commands, ["deno test --allow-read b_test.ts"]);
      writeFileSync(join(root, "deno.json"), JSON.stringify(TASK));
      assert.deepEqual((await planFor(root, "b.ts")).commands, ["deno test -A b_test.ts"]);
    });
  });

  it("ignores a tsconfig.json, which Deno does not need, and follows type-only imports", async () => {
    await withRepo({ ...SIMPLE, "tsconfig.json": { files: [], compilerOptions: { paths: { "*": ["./nowhere/*"] } } },
      "types.ts": "export interface T { a: number }\n", "c_test.ts": "import type { T } from \"./types.ts\";\nDeno.test(\"c\", () => { const t: T = { a: 1 }; void t; });\n" }, async (root) => {
      // `deno test` type-checks, so a type-only change can fail c_test.ts.
      assert.deepEqual((await planFor(root, "types.ts")).tests, ["c_test.ts"]);
      assert.equal((await planFor(root, "a.ts")).mode, "SELECTIVE");
    });
  });

  it("falls back on an unreadable deno.json and on one without a test task", async () => {
    await withRepo({ ...SIMPLE, "deno.json": "{ \"tasks\": " }, async (root) => {
      const plan = await planFor(root, "a.ts");
      assert.equal(plan.mode, "FULL");
      assert.match(plan.reasons, /deno\.json could not be read/);
    });
    await withRepo({ ...SIMPLE, "deno.json": {} }, async (root) => {
      const plan = await planFor(root, "a.ts");
      assert.equal(plan.mode, "FULL");
      assert.match(plan.reasons, /deno\.json has no test task, so DiffCI does not know which permissions/);
    });
  });

  it("runs the full suite where Deno and Node tests share the root", async () => {
    await withRepo({ ...SIMPLE, "package.json": { scripts: { test: "node --test" } }, "tsconfig.json": {} }, async (root) => {
      const plan = await planFor(root, "a.ts");
      assert.equal(plan.mode, "FULL");
      assert.match(plan.reasons, /both package\.json and deno\.json with Deno tests, and a file can belong to either runner/);
    });
  });

  it("leaves a Node repository alone when its deno.json declares no tests", async () => {
    await withRepo({
      "deno.json": { name: "@x/y", exports: "./a.ts", fmt: {} }, "package.json": { scripts: { test: "vitest run" }, devDependencies: { vitest: "3" } }, "tsconfig.json": {},
      "a.ts": "export const a = 1;\n", "a.test.ts": "import { a } from \"./a\";\nvoid a;\n",
    }, async (root) => {
      const profile = analyzeRepository({ repoPath: root });
      assert.equal(profile.denoProject, undefined);
      assert.equal(profile.adapterBlockers, undefined);
      assert.deepEqual((await planFor(root, "a.ts")).tests, ["a.test.ts"]);
    });
  });

  it("confines a nested Node package or separate Deno project to its directory", async () => {
    await withRepo({ ...SIMPLE, "web/package.json": { scripts: { test: "vitest" } }, "web/w.ts": "export const w = 1;\n", "web/w.test.ts": testOf("./w.ts"),
      "tool/deno.json": {}, "tool/t.ts": "export const t = 1;\n", "testdata/deno.json": {}, "testdata/package.json": {}, "fixture_precompile/valid/deno.json": {}, "fixture_precompile/valid/f.ts": "export const f = 1;\n" }, async (root) => {
      assert.equal((await planFor(root, "a.ts")).mode, "SELECTIVE");
      assert.match((await planFor(root, "web/w.ts")).reasons, /web\/package\.json makes web a Node package inside a Deno project/);
      assert.doesNotMatch((await planFor(root, "fixture_precompile/valid/f.ts")).reasons, /separate Deno configuration/);
      assert.match((await planFor(root, "tool/t.ts")).reasons, /tool\/deno\.json is a separate Deno configuration/);
    });
  });
});

describe("Deno test discovery", () => {
  const empty = "export {};\n";
  it("collects Deno's default names, in hidden and build directories too", async () => {
    const named = ["a_test.ts", "b.test.tsx", "test.js", "c_test.mts", "d.test.mjs", "e_test.cjs", "f_test.jsx", "__tests__/any.ts", "x/__tests__/y/z.js", "build/g_test.ts", ".scripts/h_test.ts"];
    const other = ["a.ts", "a.spec.ts", "latest.ts", "contest.ts", "testing.ts", "test_a.ts", "a_test.json", "node_modules/p/p_test.ts", "a_bench.ts"];
    await withRepo({ "deno.json": TASK, ...Object.fromEntries([...named, ...other].map((file) => [file, empty])) }, (root) => {
      assert.deepEqual(testsIn(root), [...named].sort());
    });
  });

  it("honours test.include and test.exclude: paths, globs, named files and a later negation", async () => {
    const files = Object.fromEntries(["src/a_test.ts", "src/gen/b_test.ts", "src/gen/keep/c_test.ts", "tests/odd.ts", "tests/other.ts", "checks/one.ts", "checks/deep/two.ts", "root_test.ts", "src/[id]_test.ts"].map((file) => [file, empty]));
    await withRepo({ ...files, "deno.json": { ...TASK, test: { include: ["src/", "./tests/odd.ts", "checks/*.ts"], exclude: ["src/gen", "!src/gen/keep"] } } }, (root) => {
      assert.deepEqual(testsIn(root), ["checks/one.ts", "src/[id]_test.ts", "src/a_test.ts", "src/gen/keep/c_test.ts", "tests/odd.ts"]);
    });
    await withRepo({ ...files, "deno.json": { ...TASK, exclude: ["**/gen"] } }, (root) => {
      assert.deepEqual(testsIn(root), ["root_test.ts", "src/[id]_test.ts", "src/a_test.ts"]);
    });
  });

  it("lets the task's own paths replace test.include, and --ignore replace the excludes", async () => {
    const files = Object.fromEntries(["src/a_test.ts", "tests/b_test.ts", "npm/c_test.ts"].map((file) => [file, empty]));
    await withRepo({ ...files, "deno.json": { tasks: { test: "deno test -A tests/" }, test: { include: ["src/"] } } }, (root) => {
      assert.deepEqual(testsIn(root), ["tests/b_test.ts"]);
    });
    await withRepo({ ...files, "deno.json": { tasks: { test: "deno test -A --ignore=npm" }, exclude: ["src/"] } }, (root) => {
      assert.deepEqual(testsIn(root), ["src/a_test.ts", "tests/b_test.ts"]);
    });
  });

  it("falls back when a pattern is not a literal repository path", async () => {
    for (const test of [{ include: "src/" }, { include: [1] }, { exclude: ["/abs"] }, { include: ["../other"] }, { files: { include: ["src/"] } }]) {
      await withRepo({ ...SIMPLE, "deno.json": { ...TASK, test } }, async (root) => {
        assert.equal((await planFor(root, "a.ts")).mode, "FULL", JSON.stringify(test));
      });
    }
  });
});

describe("Deno import resolution", () => {
  const sub = { "lib/x.ts": "export const x = 1;\n", "lib/y.ts": "export const y = 1;\n", "other.ts": "export const o = 1;\n", "other_test.ts": testOf("./other.ts") };

  it("follows local imports entries and treats remote ones as external", async () => {
    await withRepo({ ...sub, "deno.json": { ...TASK, imports: { "@/": "./", "$x": "./lib/x.ts", "assert": "jsr:@std/assert@1", "path": "./lib/y.ts" } },
      "one_test.ts": "import \"assert\"; import \"assert/equals\"; import \"npm:preact@10\"; import \"node:fs\"; import \"https://deno.land/std/mod.ts\"; import \"jsr:@std/fmt/colors\"; import \"$x\";\n",
      "two_test.ts": "import \"@/lib/x.ts\";\n", "three_test.ts": "import \"path\";\n" }, async (root) => {
      const plan = await planFor(root, "lib/x.ts");
      assert.equal(plan.graph.unresolved.length, 0);
      assert.deepEqual(plan.tests, ["one_test.ts", "two_test.ts"]);
      // `path` is mapped to a repository file here, although it is also the name of a Node built-in.
      assert.deepEqual((await planFor(root, "lib/y.ts")).tests, ["three_test.ts"]);
    });
  });

  it("reads an import map file, scopes, remapped URLs and relative specifiers", async () => {
    await withRepo({ ...sub, "deno.json": { ...TASK, importMap: "./config/map.json" },
      "config/map.json": { imports: { "x": "../lib/x.ts", "https://cdn.example/y.ts": "../lib/y.ts", "../old.ts": "../other.ts" }, scopes: { "../scoped/": { "x": "../lib/y.ts" } } },
      "x_test.ts": "import \"x\";\n", "y_test.ts": "import \"https://cdn.example/y.ts\";\n", "scoped/s_test.ts": "import \"x\";\n", "old_test.ts": "import \"./old.ts\";\n" }, async (root) => {
      assert.deepEqual((await planFor(root, "lib/x.ts")).tests, ["x_test.ts"]);
      assert.deepEqual((await planFor(root, "lib/y.ts")).tests, ["scoped/s_test.ts", "y_test.ts"]);
      assert.deepEqual((await planFor(root, "other.ts")).tests, ["old_test.ts", "other_test.ts"]);
      assert.match((await planFor(root, "config/map.json")).reasons, /Deno configuration changed: config\/map\.json/);
    });
  });

  it("falls back on an import it cannot resolve, and only for changes that reach it", async () => {
    for (const specifier of ["nowhere", "./missing.ts", "blocked", "file:///etc/x.ts"]) {
      await withRepo({ ...SIMPLE, "deno.json": { ...TASK, imports: { blocked: null } }, "a.ts": `import "${specifier}";\nexport const a = 1;\n` }, async (root) => {
        const plan = await planFor(root, "a_test.ts");
        assert.equal(plan.mode, "FULL", specifier);
        assert.match(plan.reasons, /Unresolved import .* from a\.ts is reached by the change/);
        assert.deepEqual((await planFor(root, "b.ts")).tests, ["b_test.ts"]);
      });
    }
  });

  it("falls back when an import map file cannot be read", async () => {
    await withRepo({ ...SIMPLE, "deno.json": { ...TASK, importMap: "https://example.com/map.json" } }, async (root) => {
      assert.match((await planFor(root, "a.ts")).reasons, /The import map https:\/\/example\.com\/map\.json named by deno\.json could not be read/);
    });
  });

  it("selects the tests behind a computed import for every code change", async () => {
    await withRepo({ ...SIMPLE, "load.ts": "export const load = (name: string) => import(name);\n", "load_test.ts": testOf("./load.ts") }, async (root) => {
      const plan = await planFor(root, "a.ts");
      assert.deepEqual(plan.tests, ["a_test.ts", "load_test.ts"]);
    });
  });

  it("follows JSON modules, workers, type directives, import.meta.resolve and compilerOptions.types", async () => {
    await withRepo({ "deno.json": { ...TASK, imports: { "@/": "./" }, compilerOptions: { types: ["./globals.d.ts", "npm:@types/x"] } },
      "globals.d.ts": "declare const G: string;\n", "data.json": {}, "worker.ts": "export {};\n", "shim.d.ts": "export declare const s: string;\n", "shim.js": "export const s = 1;\n", "late.ts": "export {};\n",
      "json_test.ts": "import data from \"./data.json\" with { type: \"json\" };\nvoid data;\n",
      "worker_test.ts": "new Worker(new URL(\"./worker.ts\", import.meta.url), { type: \"module\" });\n",
      "shim_test.ts": "// @deno-types=\"./shim.d.ts\"\nimport { s } from \"./shim.js\";\nvoid s;\n",
      "late_test.ts": "await import(import.meta.resolve(\"@/late.ts\"));\n" }, async (root) => {
      const tests = async (path: string) => (await planFor(root, path)).tests.filter((test) => test !== "late_test.ts");
      assert.deepEqual(await tests("data.json"), ["json_test.ts"]);
      assert.deepEqual(await tests("worker.ts"), ["worker_test.ts"]);
      assert.deepEqual(await tests("shim.d.ts"), ["shim_test.ts"]);
      assert.ok((await planFor(root, "late.ts")).tests.includes("late_test.ts"));
      assert.deepEqual((await planFor(root, "globals.d.ts")).tests, ["json_test.ts", "late_test.ts", "shim_test.ts", "worker_test.ts"]);
    });
  });

  it("selects a test that runs a program in a child Deno process", async () => {
    await withRepo({ ...SIMPLE, "cli/main.ts": "import \"../a.ts\";\n",
      "cli_test.ts": "await new Deno.Command(Deno.execPath(), { args: [\"run\", \"-A\", \"cli/main.ts\"] }).output();\n" }, async (root) => {
      assert.deepEqual((await planFor(root, "a.ts")).tests, ["a_test.ts", "cli_test.ts"]);
      assert.deepEqual((await planFor(root, "b.ts")).tests, ["b_test.ts"]);
    });
    assert.deepEqual(denoSpawnedEntries("new Deno.Command(Deno.execPath(), { args }).spawn();", "x.ts").unresolved.length, 1);
    assert.deepEqual(denoSpawnedEntries("new Deno.Command(\"git\", { args }).spawn();", "x.ts"), { paths: [], unresolved: [] });
    const unresolved = (code: string) => denoSpawnedEntries(code, "x.ts").unresolved.length;
    assert.equal(unresolved('new Deno.Command("deno", { args: ["fmt", "--check"] }).spawn();'), 0);
    assert.equal(unresolved('new Deno.Command("deno", { args: ["run", entry, "fmt"] }).spawn();'), 1);
    assert.equal(unresolved('new Deno.Command("sh", { args: ["-c", script] }).spawn();'), 1);
    assert.deepEqual(denoSpawnedEntries("await $`deno run -A ./main.ts`;", "x.ts"), { paths: ["./main.ts"], unresolved: [] });
  });

  it("selects a test that reads a file with Deno's own API", async () => {
    await withRepo({ ...SIMPLE, "notes/list.txt": "x\n", "read_test.ts": "await Deno.readTextFile(\"notes/list.txt\");\nawait Deno.readTextFile(\"b.ts\");\n" }, async (root) => {
      // A data file is in no graph, so it runs everything, as in a Node repository.
      assert.equal((await planFor(root, "notes/list.txt")).mode, "FULL");
      assert.deepEqual((await planFor(root, "b.ts")).tests, ["b_test.ts", "read_test.ts"]);
    });
  });

  it("reads specifiers in directives", () => {
    assert.deepEqual(denoReferencedSpecifiers("/// <reference types=\"./a.d.ts\" />\n/** @jsxImportSource preact */\nimport.meta.resolve('./b.ts')"),
      [{ specifier: "./a.d.ts", types: true }, { specifier: "preact/jsx-runtime", types: true }, { specifier: "./b.ts", types: false }]);
  });
});

describe("deno test commands", () => {
  const flagsOf = (script: string) => { const read = readDenoTestCommand(script); return "refusal" in read ? read.refusal : read.flags; };
  it("keeps permissions, flags and environment, and replaces the file operands", async () => {
    assert.deepEqual(flagsOf("deno test --allow-read=./a,./b --allow-net -RW=x --unstable-kv --parallel --filter \"my test\" --reporter dot src/"),
      ["--allow-read=./a,./b", "--allow-net", "-RW=x", "--unstable-kv", "--parallel", "--filter", "my test", "--reporter", "dot"]);
    await withRepo({ ...SIMPLE, "deno.json": { tasks: { test: { command: "deno task unit", description: "all" }, unit: "MODE=ci deno test --allow-env --ignore=npm" } } }, async (root) => {
      assert.deepEqual((await planFor(root, "a.ts")).commands, ["MODE=ci deno test --allow-env --ignore=npm a_test.ts"]);
    });
  });

  it("refuses a task it cannot repeat for selected files", async () => {
    const refusals: [string, RegExp][] = [
      ["deno test -A --doc", /--doc/], ["deno test -A && deno lint", /shell syntax/], ["deno test -A $FLAGS", /shell syntax/], ["deno test --shard=1/2", /shard/],
      ["deno test --changed", /--changed/], ["deno test --config other.json", /--config/], ["deno test --coverage --coverage-threshold=80", /threshold/],
      ["deno test -A -- --x", /passes arguments/], ["deno test --brand-new", /--brand-new, which DiffCI does not know/], ["vitest run", /not a plain deno test/],
    ];
    for (const [script, expected] of refusals) assert.match(String(flagsOf(script)), expected, script);
    for (const test of ["deno test -A --doc", { command: "deno test -A", dependencies: ["build"] }, { dependencies: ["a"] }, "deno task test", "deno task missing"]) {
      await withRepo({ ...SIMPLE, "deno.json": { tasks: { test } } }, async (root) => {
        const plan = await planFor(root, "a.ts");
        assert.equal(plan.mode, "FULL", JSON.stringify(test));
        assert.match(plan.reasons, /task/);
      });
    }
  });

  it("refuses a test path Deno would read as a glob", async () => {
    // `?` and `*` cannot be in a Windows file name, so the profile is edited instead.
    await withRepo(SIMPLE, async (root) => {
      const { planSelectiveTestCommands } = await import("../../src/planner/test-command.js");
      const profile = analyzeRepository({ repoPath: root });
      assert.match(planSelectiveTestCommands({ ...profile, testFilePaths: ["a*_test.ts"] }, ["a*_test.ts"]).refusalReason ?? "", /literally/);
      assert.match(planSelectiveTestCommands(profile, ["a.ts"]).refusalReason ?? "", /not tests deno test collects/);
    });
  });

  it("falls back on deno.json, deno.lock and import map changes", async () => {
    await withRepo({ ...SIMPLE, "deno.lock": "{}" }, async (root) => {
      for (const [path, type] of [["deno.json", "modified"], ["deno.lock", "modified"], ["deno.jsonc", "deleted"], ["package.json", "deleted"]] as const) {
        const plan = await planFor(root, path, type);
        assert.equal(plan.mode, "FULL", path);
        assert.match(plan.reasons, path === "package.json" ? /package\.json/ : new RegExp(`Deno (?:configuration|lockfile) changed: ${path.replace(".", "\\.")}; full validation required`));
      }
    });
  });
});

describe("Deno workspaces", () => {
  const WORKSPACE: Files = {
    "deno.json": { ...TASK, workspace: ["./core", "packages/*", "!packages/skip"], imports: { "shared": "./shared.ts" }, test: { exclude: ["**/gen"] } },
    "shared.ts": "export const s = 1;\n",
    "core/deno.json": { name: "@acme/core", exports: { ".": "./mod.ts", "./extra": "./src/extra.ts" } },
    "core/mod.ts": "export const c = 1;\n", "core/src/extra.ts": "export const e = 1;\n", "core/mod_test.ts": testOf("./mod.ts"), "core/gen/g_test.ts": "export {};\n",
    "packages/app/deno.jsonc": { name: "@acme/app", exports: "./app.ts", imports: { "shared": "./own.ts" }, test: { include: ["tests/"] } },
    "packages/app/app.ts": "import \"@acme/core\";\nexport const a = 1;\n", "packages/app/own.ts": "export const o = 1;\n",
    "packages/app/tests/app_test.ts": testOf("../app.ts"), "packages/app/tests/own_test.ts": "import \"shared\";\n", "packages/app/stray_test.ts": "export {};\n",
    "packages/ui/deno.json": { name: "@acme/ui" }, "packages/ui/ui_test.ts": "import \"jsr:@acme/core@^1/extra\";\n",
    "root_test.ts": "import \"shared\";\n",
  };

  it("resolves members by name, member imports and member test settings", async () => {
    await withRepo(WORKSPACE, async (root) => {
      assert.deepEqual(readDenoProject(root)?.profile.members, ["core", "packages/app", "packages/ui"]);
      assert.deepEqual(testsIn(root), ["core/mod_test.ts", "packages/app/tests/app_test.ts", "packages/app/tests/own_test.ts", "packages/ui/ui_test.ts", "root_test.ts"]);
      const plan = await planFor(root, "core/mod.ts");
      assert.equal(plan.mode, "SELECTIVE", plan.reasons);
      assert.deepEqual(plan.commands, ["deno test -A core/mod_test.ts packages/app/tests/app_test.ts"]);
      assert.deepEqual((await planFor(root, "core/src/extra.ts")).tests, ["packages/ui/ui_test.ts"]);
      assert.deepEqual((await planFor(root, "packages/app/own.ts")).tests, ["packages/app/tests/own_test.ts"]);
      assert.deepEqual((await planFor(root, "shared.ts")).tests, ["root_test.ts"]);
      assert.match((await planFor(root, "packages/app/deno.jsonc")).reasons, /Deno configuration changed: packages\/app\/deno\.jsonc/);
    });
  });

  it("falls back on a member it cannot find, and on an export it cannot read", async () => {
    await withRepo({ ...SIMPLE, "deno.json": { ...TASK, workspace: ["./gone"] } }, async (root) => {
      assert.match((await planFor(root, "a.ts")).reasons, /Workspace member gone has no Deno configuration/);
    });
    await withRepo({ ...WORKSPACE, "packages/ui/ui_test.ts": "import \"@acme/core/missing\";\nimport \"./u.ts\";\n", "packages/ui/u.ts": "export {};\n" }, async (root) => {
      const plan = await planFor(root, "packages/ui/ui_test.ts");
      assert.equal(plan.mode, "FULL");
      assert.match(plan.reasons, /Unresolved import @acme\/core\/missing/);
    });
  });
});

describe("Deno release commits (#615)", () => {
  const PACKAGE = { name: "@me/pkg", version: "1.0.0", exports: "./a.ts", ...TASK };
  /** Commits `files`, then `change` on top, and plans the second commit from git. */
  async function planCommit(files: Files, change: Files) {
    let planned: { mode: string; tests: string[]; reasons: string } | undefined;
    await withRepo({ ...SIMPLE, "deno.json": PACKAGE, "CHANGELOG.md": "# 1\n", ...files }, async (root) => {
      initGitRepository(root);
      const baseSha = commitAll(root, "base");
      for (const [path, content] of Object.entries(change)) writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content, null, 2));
      const delta = await analyzeGitDelta({ repoPath: root, baseSha, headSha: commitAll(root, "head") });
      assert.ok(delta.success);
      const graph = await buildDependencyGraph({ repoPath: root });
      const impact = new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(root) });
      const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: delta.delta, impact, profile: graph.profile });
      planned = { mode: plan.mode, tests: impact.affectedTests.map((test) => test.path).sort(), reasons: impact.fallbackReasons.join("\n") };
    });
    return planned!;
  }
  const release = { "deno.json": { ...PACKAGE, version: "2.0.0" }, "CHANGELOG.md": "# 2\n" };

  it("selects nothing when nothing reads or imports the version", async () => {
    const plan = await planCommit({}, release);
    assert.equal(plan.mode, "SELECTIVE", plan.reasons);
    assert.deepEqual(plan.tests, []);
  });

  it("keeps the tests of source files changed in the same commit", async () => {
    assert.deepEqual((await planCommit({}, { ...release, "b.ts": "export const b = 2;\n" })).tests, ["b_test.ts"]);
  });

  it("selects the tests that import deno.json or reach code that does", async () => {
    const plan = await planCommit({ "version.ts": 'import config from "./deno.json" with { type: "json" };\nexport const version = config.version;\n', "version_test.ts": testOf("./version.ts") }, release);
    assert.deepEqual(plan, { mode: "SELECTIVE", tests: ["version_test.ts"], reasons: "" });
  });

  it("selects a test that reads deno.json from disk", async () => {
    const plan = await planCommit({ "read_test.ts": 'Deno.test("v", () => { JSON.parse(Deno.readTextFileSync("deno.json")).version; });\n' }, release);
    assert.deepEqual(plan, { mode: "SELECTIVE", tests: ["read_test.ts"], reasons: "" });
  });

  it("runs everything when a jsr: import depends on the version", async () => {
    const cases: Record<string, Files> = {
      "an import": { "self_test.ts": testOf("jsr:@me/pkg@1") },
      "a slash form": { "self_test.ts": testOf("jsr:/@me/pkg@^1.0.0") },
      "a dynamic import": { "self_test.ts": 'Deno.test("x", async () => { await import("jsr:@me/pkg@1"); });\n' },
      "a template": { "self_test.ts": 'const v = "1";\nDeno.test("x", async () => { await import(`jsr:@me/pkg@${v}`); });\n' },
      "a name added at run time": { "self_test.ts": 'const n = "@me/pkg@1";\nDeno.test("x", async () => { await import(`jsr:${n}`); });\n' },
      "a type directive": { "self_test.ts": '// @deno-types="jsr:@me/pkg@1"\nimport * as m from "./a.ts";\nDeno.test("x", () => { m; });\n' },
      "a remote package in the lockfile": { "deno.lock": { version: "5", jsr: { "@other/x@1.0.0": { dependencies: ["jsr:@me/pkg@1"] } } } },
      "deno publish in a test": { "publish_test.ts": 'Deno.test("x", async () => { await new Deno.Command("deno", { args: ["publish", "--dry-run"] }).output(); });\n' },
    };
    for (const [name, files] of Object.entries(cases)) {
      const plan = await planCommit(files, release);
      assert.equal(plan.mode, "FULL", name);
      assert.match(plan.reasons, /Deno configuration changed: deno\.json; full validation required/, name);
    }
    const mapped = { ...PACKAGE, imports: { "self": "jsr:@me/pkg@1" } };
    assert.equal((await planCommit({ "deno.json": mapped }, { "deno.json": { ...mapped, version: "2.0.0" } })).mode, "FULL", "an import map");
  });

  it("does not count a documentation comment or another package", async () => {
    const plan = await planCommit({ "a.ts": '/** ```ts\n * import { a } from "jsr:@me/pkg@1";\n * ``` */\nexport const a = 1;\n', "c.ts": 'import * as x from "jsr:@me/pkg-extra@1";\nexport const c = x;\n' }, release);
    assert.equal(plan.mode, "SELECTIVE", plan.reasons);
  });

  it("keeps a workspace member's bump narrow only while nothing imports it by version", async () => {
    const files: Files = {
      "deno.json": { workspace: ["./one", "./two"], ...TASK },
      "one/deno.json": { name: "@me/one", version: "1.0.0", exports: "./mod.ts" }, "one/mod.ts": "export const one = 1;\n",
      "two/deno.json": { name: "@me/two", version: "1.0.0", exports: "./mod.ts" }, "two/mod.ts": 'export * from "@me/one";\n', "two/mod_test.ts": testOf("./mod.ts"),
    };
    const bump = { "one/deno.json": { name: "@me/one", version: "2.0.0", exports: "./mod.ts" } };
    assert.equal((await planCommit(files, bump)).mode, "SELECTIVE");
    assert.equal((await planCommit({ ...files, "two/mod.ts": 'export * from "jsr:@me/one@^1";\n' }, bump)).mode, "FULL");
  });

  it("runs everything when another setting changed too", async () => {
    assert.equal((await planCommit({}, { "deno.json": { ...PACKAGE, version: "2.0.0", imports: { x: "./b.ts" } } })).mode, "FULL");
  });

  it("compares the two configurations", () => {
    const json = (value: object) => JSON.stringify(value);
    assert.equal(denoConfigVersionOnly("deno.jsonc", '{ "version": "1.0.0", } // a', '{ "version": "1.0.1" }'), true);
    assert.equal(denoConfigVersionOnly("deno.json", json({ version: "1" }), json({ version: "2", tasks: {} })), false);
    assert.equal(denoConfigVersionOnly("deno.json", json({}), json({ version: "2" })), false);
    assert.equal(denoConfigVersionOnly("deno.json", '{ "version": ', json({ version: "2" })), false);
    assert.equal(denoConfigVersionOnly("deno.json", undefined, json({ version: "2" })), false);
    assert.equal(denoConfigVersionOnly("package.json", json({ version: "1" }), json({ version: "2" })), false);
  });
});

describe("workflows that install Deno (#616)", () => {
  const job = (run: string, version = "v2.x", name = "j") => `  ${name}:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: denoland/setup-deno@v2\n        with:\n          deno-version: ${version}\n      - run: ${JSON.stringify(run)}\n`;
  const workflow = (...jobs: string[]) => `on: push\njobs:\n${jobs.join("")}`;

  it("knows the commands that run no repository code", () => {
    for (const run of ["deno publish", "deno fmt --check", "deno lint && deno check mod.ts", "deno --version", "npm install -g deno", "deno \\\n  publish --dry-run", "cd deno && ls"]) {
      assert.equal(workflowMayRunTests(workflow(job(run))), false, run);
    }
  });

  it("counts every other Deno command as running tests", () => {
    for (const run of ["deno test", "deno test -A", "deno task test", "deno task ci", "deno -A main.ts", "deno --log-level info test", "deno -q test", "deno run -A jsr:@me/tool", "deno bench", "deno x npm:vitest", "dx npm:vitest",
      "deno fmt && deno test", "deno lint\ndeno test", "deno \\\n  test", "~/.deno/bin/deno test", '"$HOME/.deno/bin/deno" test', "$(which deno) test", "cat a_test.ts | deno", "deno <<EOF\nDeno.test()\nEOF"]) {
      assert.equal(workflowMayRunTests(workflow(job(run))), true, run);
    }
    assert.equal(workflowMayRunTests(workflow(job("run", "v2.x").replace("      - run:", "      - shell: deno run -A {0}\n        run:"))), true);
    assert.equal(workflowMayRunTests(workflow(job("npm run check")), { check: "deno test" }), true);
    assert.equal(workflowFeedsTests(workflow(job("deno task test data.json")), /data\.json/), true);
  });

  it("narrows a publish workflow and a lint job, not a job that runs tests", () => {
    assert.deepEqual(classifyWorkflowChange(workflow(job("deno publish", "v1.x")), workflow(job("deno publish"))), { kind: "no-tests" });
    const tests = job("deno task test", "v2.x", "test");
    assert.deepEqual(classifyWorkflowChange(workflow(job("deno fmt --check", "v1.x"), tests), workflow(job("deno fmt --check"), tests)), { kind: "no-tests" });
    assert.deepEqual(classifyWorkflowChange(workflow(job("deno task test", "v1.x")), workflow(job("deno task test"))), { kind: "unknown", job: "j", reason: "runs unsupported command `deno task test`" });
    assert.equal(classifyWorkflowChange(workflow(job("deno task test")), workflow(job("deno lint"))).kind, "unknown");
  });

  it("runs everything when the Deno version changes under package-manager tests", () => {
    const scripts = { test: "deno test" };
    assert.deepEqual(classifyWorkflowChange(workflow(job("npm test", "v1.x")), workflow(job("npm test")), scripts, scripts), { kind: "unknown", job: "j", reason: "installs Deno for a job that runs tests" });
  });
});
