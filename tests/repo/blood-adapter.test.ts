/**
 * Blood packages: `package.blood` and `workspace.blood`, read statically.
 *
 * A change selects the tests of the package that owns the file and of every package that depends on it,
 * and they run with `blood test <package>/`. A manifest, a file no package compiles, an unreadable manifest
 * and a compiler that accepts undeclared package references all fall back to the full suite.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { buildDependencyGraph, classifyRepositoryProject } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { commandSpecToString, planSelectiveTestCommands } from "../../src/planner/test-command.js";
import { computeAnalysis } from "../../src/git/git-diff.js";
import { REPOSITORY_ADAPTERS } from "../../src/repo/adapters/index.js";
import { bloodAdapter, declaresBloodTest, isBloodTestPath, parseBloodManifest } from "../../src/repo/adapters/blood.js";
import type { ChangedFile, GitDelta } from "../../src/git/types.js";

async function withRepo(files: Record<string, string>, run: (root: string) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "diffci-blood-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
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
  return { graph, impact, plan, commands: plan.commandSpecs.map(commandSpecToString) };
}

const pkg = (name: string, extra = "") => `/// ${name}\nPackage {\n    name: "${name}"\n${extra}}\n`;
const test = (name: string) => `namespace ${name}\n\ntest "${name} works" { assert true }\n`;

/** text <- csv <- report; mock is a test dependency of report; other is unrelated. */
const WORKSPACE = {
  "workspace.blood": "// members\nWorkspace {\n    members: [\"apps/*\", \"pkg/**\"]\n    toolchain: \"0.0.28\"\n}\n",
  "pkg/text/package.blood": pkg("text"),
  "pkg/text/text.blood": "namespace text\npub fn trim(s: str) -> str { s.trim() }\n",
  "pkg/text/text_tests.blood": test("text"),
  "pkg/csv/package.blood": pkg("csv", "    deps: [Dep { name: \"text\", caps: [] }]\n"),
  "pkg/csv/csv.blood": "namespace csv\npub fn cell(s: str) -> str { text.trim(s) }\n",
  "pkg/csv/csv_tests.blood": test("csv"),
  "pkg/csv/support_tests.blood": "namespace csv\nfn sample() -> str { \"a,b\" }\n",
  "pkg/mock/package.blood": pkg("mock"),
  "pkg/mock/mock.blood": "namespace mock\npub fn one() -> u64 { 1 }\n",
  "apps/report/package.blood": pkg("report", "    src: \"src\"\n    deps: [\n        Dep { name: \"csv\", source: .Path { path: \"../../pkg/csv\" } }\n        Dep { name: \"http\", source: .Blood, caps: [.Net] }\n    ]\n    test_deps: [Dep { name: \"mock\" }]\n"),
  "apps/report/src/main.blood": "namespace report\npub fn main() { }\n\ntest \"inline\" { assert true }\n",
  "apps/report/notes.txt": "x\n",
  "apps/other/package.blood": pkg("other"),
  "apps/other/other.blood": "namespace other\npub fn x() -> u64 { 1 }\n",
  "apps/other/other_tests.blood": test("other"),
};

describe("Blood adapter", () => {
  it("is registered and reads manifests, test files and test declarations", async () => {
    assert.ok(REPOSITORY_ADAPTERS.includes(bloodAdapter));
    const manifest = parseBloodManifest("/// doc\nPackage { name: \"a\", deps: [Dep { name: \"b\", source: .Git { url: \"https://x/y\", rev: r#\"v1\"# } }] ffi: Ffi {} caps: [.Fs] }\n");
    assert.ok(typeof manifest !== "string" && manifest.name === "Package");
    assert.deepEqual([...manifest.fields.keys()], ["name", "deps", "ffi", "caps"]);
    for (const text of ["", "Package { name: \"a\"", "Package { name: \"a\" } Package {}", "Package { name: \"\"\"a\"\"\" }", "Package { name: f(1) }"]) {
      assert.equal(typeof parseBloodManifest(text), "string", text);
    }
    for (const path of ["a_tests.blood", "a_test.blood", "a_spec.blood", "tests.blood", "x/tests.blood", "tests/a.blood", "x/tests/a.blood"]) assert.ok(isBloodTestPath(path), path);
    for (const path of ["a.blood", "contests.blood", "latest.blood", "a_fixtures.blood"]) assert.ok(!isBloodTestPath(path), path);
    assert.ok(declaresBloodTest("@skip(\"why\") test r\"name\" { }"));
    assert.ok(!declaresBloodTest("// test \"commented\" { }\nlet latest = \"x\"\nstd.test \"x\"\n"));
    await withRepo(WORKSPACE, (root) => { assert.equal(classifyRepositoryProject(root).capable, true); });
  });

  it("selects the owning package and its transitive dependents", () => withRepo(WORKSPACE, async (root) => {
    const base = await planFor(root, "pkg/text/text.blood");
    assert.deepEqual(base.graph.adapterBlockers, []);
    assert.equal(base.plan.mode, "SELECTIVE", JSON.stringify(base.plan.fallbackReasons));
    assert.deepEqual(base.commands, ["blood test apps/report/ pkg/csv/ pkg/text/"]);
    assert.deepEqual((await planFor(root, "pkg/csv/csv.blood")).commands, ["blood test apps/report/ pkg/csv/"]);
    const other = await planFor(root, "apps/other/other.blood");
    assert.deepEqual(other.plan.selectedTests, ["apps/other/other_tests.blood"]);
    assert.deepEqual(other.commands, ["blood test apps/other/"]);
    // A production file with an inline test is both source and test.
    assert.deepEqual((await planFor(root, "apps/report/src/main.blood")).commands, ["blood test apps/report/"]);
  }));

  it("keeps test code inside its package and follows test_deps", () => withRepo(WORKSPACE, async (root) => {
    // No other package compiles csv's test files, and a helper without tests still runs csv's.
    for (const path of ["pkg/csv/csv_tests.blood", "pkg/csv/support_tests.blood"]) {
      assert.deepEqual((await planFor(root, path)).commands, ["blood test pkg/csv/"], path);
    }
    assert.deepEqual((await planFor(root, "pkg/mock/mock.blood")).commands, ["blood test apps/report/"]);
  }));

  it("does not pass test_deps on to dependents", () => withRepo({
    ...WORKSPACE,
    "pkg/csv/package.blood": pkg("csv", "    deps: [Dep { name: \"text\" }]\n    test_deps: [Dep { name: \"probe\" }]\n"),
    "pkg/probe/package.blood": pkg("probe"),
    "pkg/probe/probe.blood": "namespace probe\n",
  }, async (root) => {
    assert.deepEqual((await planFor(root, "pkg/probe/probe.blood")).commands, ["blood test pkg/csv/"]);
  }));

  it("falls back for manifests, the lockfile, deleted sources and files no package compiles", () => withRepo({ ...WORKSPACE, "package.lock": "PackageLock { deps: [] }\n" }, async (root) => {
    for (const path of ["workspace.blood", "pkg/csv/package.blood", "package.lock", "apps/report/notes.txt", "apps/report/stray.blood", "pkg/csv/native.c"]) {
      const { plan } = await planFor(root, path);
      assert.equal(plan.mode, "FULL", path);
    }
    assert.equal((await planFor(root, "pkg/csv/gone.blood", "deleted")).plan.mode, "FULL");
    const { impact } = await planFor(root, "apps/report/notes.txt");
    assert.ok(impact.fallbackReasons.includes("Blood runtime inputs outside the workspace's package sources require full validation: apps/report/notes.txt"), JSON.stringify(impact.fallbackReasons));
  }));

  it("requires a compiler that refuses undeclared package references", async () => {
    for (const [pin, mode] of [["", "FULL"], ["    toolchain: \"0.0.25\"\n", "FULL"], ["    toolchain: \"0.0.26\"\n", "SELECTIVE"], ["    toolchain: \"0.1.0\"\n", "SELECTIVE"], ["    toolchain: \"1.0.0\"\n", "SELECTIVE"]] as const) {
      await withRepo({ ...WORKSPACE, "workspace.blood": `Workspace {\n    members: ["apps/*", "pkg/*"]\n${pin}}\n` }, async (root) => {
        const { graph, plan } = await planFor(root, "pkg/text/text.blood");
        assert.equal(plan.mode, mode, pin);
        if (mode === "FULL") assert.match((graph.adapterBlockers ?? []).join("\n"), /^Blood workspace\.blood must pin compiler 0\.0\.26 or newer \(found (?:no toolchain|0\.0\.25)\)/m);
      });
    }
  });

  it("blocks manifests it cannot read and dependencies it cannot find", async () => {
    for (const [file, text, expected] of [
      ["workspace.blood", "Workspace { members: [\"pkg/none\"], toolchain: \"0.0.28\" }", "member pkg/none has no package.blood"],
      ["workspace.blood", "Workspace { members: [\"p*/csv\"], toolchain: \"0.0.28\" }", "unsupported member p*/csv"],
      ["pkg/csv/package.blood", "Package { name: \"csv\", deps: [Dep { name: \"missing\" }] }", "dependency missing names no package in the workspace"],
      ["pkg/csv/package.blood", "Package { name: \"csv\", src: \"../text\" }", "src leaves the package"],
      ["pkg/csv/package.blood", "Package { name: \"text\" }", "package name text is declared by"],
      ["pkg/csv/package.blood", "Package { name: ", "unexpected end of file"],
    ] as const) {
      await withRepo({ ...WORKSPACE, [file]: text }, async (root) => {
        const { graph, plan } = await planFor(root, "pkg/text/text.blood");
        assert.ok((graph.adapterBlockers ?? []).some((reason) => reason.includes(expected)), `${expected}: ${JSON.stringify(graph.adapterBlockers)}`);
        assert.equal(plan.mode, "FULL");
      });
    }
  });

  it("sees sources in directories DiffCI ignores elsewhere, and skips unloaded files", () => withRepo({
    ...WORKSPACE,
    "pkg/text/build/deep/emit_tests.blood": test("emit"),
    "pkg/text/build/out.js": "ignored\n",
    "pkg/text/package.blood": pkg("text", "    unloaded: [\"pkg/text/drafts/*.blood\"]\n"),
    "pkg/text/drafts/idea.blood": test("idea"),
  }, async (root) => {
    const { graph, plan } = await planFor(root, "pkg/text/text.blood");
    assert.equal(plan.mode, "SELECTIVE", JSON.stringify(plan.fallbackReasons));
    assert.ok(plan.selectedTests.includes("pkg/text/build/deep/emit_tests.blood"));
    assert.ok(!graph.profile.testFilePaths.includes("pkg/text/drafts/idea.blood"));
    assert.equal((await planFor(root, "pkg/text/drafts/idea.blood")).plan.mode, "FULL");
  }));

  it("selects a package whose only tests are properties", () => withRepo({
    ...WORKSPACE,
    "pkg/csv/csv_tests.blood": "namespace csv\n\nprop \"cells survive\" { assert true }\n",
  }, async (root) => {
    assert.ok(declaresBloodTest("@trials(8)\nprop r#\"name\"# { }"));
    assert.ok(!declaresBloodTest("// prop \"commented\" { }\nlet x = y.prop \"x\"\n"));
    assert.deepEqual((await planFor(root, "pkg/text/text.blood")).commands, ["blood test apps/report/ pkg/csv/ pkg/text/"]);
  }));

  it("finds workspace members in directories DiffCI ignores elsewhere", async () => {
    for (const name of ["build", "vendor", "dist", "coverage", "tmp", "temp"]) {
      await withRepo({
        ...WORKSPACE,
        [`pkg/${name}/package.blood`]: pkg("leaf", "    deps: [Dep { name: \"csv\" }]\n"),
        [`pkg/${name}/leaf_tests.blood`]: test("leaf"),
        [`pkg/${name}/out.js`]: "ignored\n",
      }, async (root) => {
        const { plan, commands } = await planFor(root, "pkg/csv/csv.blood");
        assert.equal(plan.mode, "SELECTIVE", JSON.stringify(plan.fallbackReasons));
        assert.deepEqual(commands, [`blood test ${["apps/report/", "pkg/csv/", `pkg/${name}/`].sort().join(" ")}`]);
      });
    }
  });

  it("selects wildcard members inside a nested workspace", async () => {
    const leaf = pkg("leaf", "    deps: [Dep { name: \"csv\" }]\n");
    for (const [workspace, dir] of [["pkg/leaf", "pkg/leaf"], ["pkg/group", "pkg/group/leaf"]] as const) {
      await withRepo({
        ...WORKSPACE,
        [`${workspace}/workspace.blood`]: "Workspace { members: [\"**\"] }\n",
        [`${dir}/package.blood`]: leaf,
        [`${dir}/leaf.blood`]: "namespace leaf\n",
        [`${dir}/leaf_tests.blood`]: test("leaf"),
      }, async (root) => {
        const { plan, commands } = await planFor(root, "pkg/csv/csv.blood");
        assert.equal(plan.mode, "SELECTIVE", JSON.stringify(plan.fallbackReasons));
        assert.deepEqual(commands, [`blood test apps/report/ pkg/csv/ ${dir}/`]);
        assert.deepEqual((await planFor(root, `${dir}/leaf.blood`)).commands, [`blood test ${dir}/`]);
      });
    }
    // `*` is one level, nested workspace or not.
    await withRepo({
      ...WORKSPACE,
      "workspace.blood": "Workspace { members: [\"apps/*\", \"pkg/*\"], toolchain: \"0.0.28\" }\n",
      "pkg/leaf/workspace.blood": "Workspace { members: [\".\"] }\n",
      "pkg/leaf/package.blood": leaf,
      "pkg/leaf/leaf_tests.blood": test("leaf"),
    }, async (root) => {
      assert.deepEqual((await planFor(root, "pkg/csv/csv.blood")).commands, ["blood test apps/report/ pkg/csv/ pkg/leaf/"]);
    });
  });

  it("does not count a wildcard's parent directory as a member", () => withRepo({
    ...WORKSPACE,
    "pkg/package.blood": pkg("parent"),
    "pkg/top.blood": "namespace parent\n",
    "pkg/top_tests.blood": test("parent"),
  }, async (root) => {
    for (const path of ["pkg/top.blood", "pkg/top_tests.blood"]) assert.equal((await planFor(root, path)).plan.mode, "FULL", path);
    // The packages below it are members and stay selective.
    const { graph, commands } = await planFor(root, "pkg/csv/csv.blood");
    assert.ok(!graph.profile.testFilePaths.includes("pkg/top_tests.blood"));
    assert.deepEqual(commands, ["blood test apps/report/ pkg/csv/"]);
  }));

  it("reads sources with the U+1FA78 extension", () => withRepo({
    ...WORKSPACE,
    "pkg/leaf/package.blood": pkg("leaf", "    deps: [Dep { name: \"csv\" }]\n"),
    "pkg/leaf/leaf.\u{1FA78}": "namespace leaf\n",
    "pkg/leaf/build/leaf_tests.\u{1FA78}": test("leaf"),
    "apps/other/other_tests.blood": "namespace other\ntest \"reads\" { let _ = std.sys.Fs.read_text(\"pkg/leaf/leaf.\u{1FA78}\") }\n",
  }, async (root) => {
    assert.ok(isBloodTestPath("a_tests.\u{1FA78}") && !isBloodTestPath("a.\u{1FA78}"));
    assert.deepEqual((await planFor(root, "pkg/csv/csv.blood")).commands, ["blood test apps/report/ pkg/csv/ pkg/leaf/"]);
    const { plan, commands } = await planFor(root, "pkg/leaf/leaf.\u{1FA78}");
    assert.equal(plan.mode, "SELECTIVE", JSON.stringify(plan.fallbackReasons));
    assert.deepEqual(commands, ["blood test apps/other/ pkg/leaf/"]);
  }));

  it("follows std, declared batches and source paths named in strings", () => withRepo({
    ...WORKSPACE,
    "workspace.blood": "Workspace { members: [\"std\", \"apps/*\", \"pkg/*\"], toolchain: \"0.0.28\" }\n",
    "std/package.blood": pkg("std", "    trust: .Std\n"),
    "std/vec.blood": "namespace std\n",
    "pkg/text/package.blood": pkg("text", "    batches: [Batch { name: \"text\", include: [\"pkg/text/*\"] }]\n"),
    "apps/other/other_tests.blood": "namespace other\ntest \"reads\" { let _ = std.sys.Fs.read_text(\"pkg/mock/mock.blood\") }\n",
  }, async (root) => {
    assert.deepEqual((await planFor(root, "std/vec.blood")).commands, ["blood test apps/other/ apps/report/ pkg/csv/ pkg/text/"]);
    // With batches a file name does not prove that other packages never compile the file.
    assert.deepEqual((await planFor(root, "pkg/text/text_tests.blood")).commands, ["blood test apps/report/ pkg/csv/ pkg/text/"]);
    assert.deepEqual((await planFor(root, "pkg/mock/mock.blood")).commands, ["blood test apps/other/ apps/report/"]);
  }));

  it("runs a single root package with a bare blood test and confines packages outside it", () => withRepo({
    "package.blood": "Package {\n    name: \"hello\"\n    entry: \"hello.main\"\n    toolchain: \"0.0.28\"\n}\n",
    "main.blood": "namespace hello\npub fn main() { }\ntest \"greets\" { assert true }\n",
    "examples/demo/package.blood": pkg("demo"),
    "examples/demo/demo.blood": test("demo"),
    ".blood/pkgs/http/package.blood": "not read",
  }, async (root) => {
    const { graph, plan, commands } = await planFor(root, "main.blood");
    assert.equal(plan.mode, "SELECTIVE", JSON.stringify(plan.fallbackReasons));
    assert.deepEqual(commands, ["blood test"]);
    const reason = "Blood package outside the root workspace is not modelled; a change that reaches it requires full validation";
    assert.deepEqual(graph.scopedAdapterBlockers?.find((blocker) => blocker.reason === reason)?.directories, ["examples/demo"]);
    assert.equal((await planFor(root, "examples/demo/demo.blood")).plan.mode, "FULL");
  }));

  it("loads a root package beside a workspace only when the members list it", async () => {
    // The Blood repository itself: the root package and compiler/ share a name, and only compiler/ is a member.
    const root = { "package.blood": pkg("text"), "loose.blood": test("loose") };
    await withRepo({ ...WORKSPACE, ...root }, async (dir) => {
      const { graph, commands } = await planFor(dir, "pkg/csv/csv.blood");
      assert.deepEqual(graph.adapterBlockers, []);
      assert.deepEqual(commands, ["blood test apps/report/ pkg/csv/"]);
      assert.equal((await planFor(dir, "loose.blood")).plan.mode, "FULL");
    });
    await withRepo({ ...WORKSPACE, ...root, "package.blood": pkg("root"), "workspace.blood": "Workspace { members: [\".\", \"apps/*\", \"pkg/*\"], toolchain: \"0.0.28\" }\n" }, async (dir) => {
      assert.deepEqual((await planFor(dir, "loose.blood")).commands, ["blood test"]);
    });
  });

  it("confines Blood packages beside a JavaScript app and blocks a mixed root workspace", async () => {
    await withRepo({
      "package.json": JSON.stringify({ name: "app", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" } }),
      "src/value.js": "export const value = () => 1;\n",
      "test/value.test.js": "import { it } from 'vitest';\nimport { value } from '../src/value.js';\nit('works', () => { value(); });\n",
      "native/package.blood": pkg("native"),
      "native/native.blood": test("native"),
    }, async (root) => {
      const { graph, plan } = await planFor(root, "src/value.js");
      assert.ok(!(graph.profile.adapters ?? []).some((adapter) => adapter.id === "blood"));
      assert.equal(plan.mode, "SELECTIVE", JSON.stringify(plan.fallbackReasons));
      assert.deepEqual(plan.selectedTests, ["test/value.test.js"]);
      assert.equal((await planFor(root, "native/native.blood")).plan.mode, "FULL");
    });
    await withRepo({ ...WORKSPACE, "scripts/release.js": "console.log(1);\n" }, async (root) => {
      const { graph, plan } = await planFor(root, "pkg/text/text.blood");
      assert.ok((graph.adapterBlockers ?? []).includes("Mixed Blood/language repositories require explicit cross-language dependencies; full validation required"));
      assert.equal(plan.mode, "FULL");
    });
  });

  it("refuses a command without a recorded package or with an unsafe directory", () => {
    const profile = (bloodTestTargets: Record<string, string>) => ({ bloodTestTargets, packageManager: "npm", packageJson: { scripts: {} }, testFilePaths: [] }) as never;
    assert.equal(planSelectiveTestCommands(profile({}), ["a_tests.blood"]).refusalReason, "Blood test files require verified package metadata");
    for (const dir of ["-x", "../x"]) assert.equal(planSelectiveTestCommands(profile({ "a_tests.blood": dir }), ["a_tests.blood"]).refusalReason, "Invalid Blood package directory");
  });
});
