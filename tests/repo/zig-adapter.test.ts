// SPDX-License-Identifier: MIT
/**
 * Zig packages (DiffCI/core#456): build.zig modules and test steps, read statically.
 *
 * A change selects the test compilations whose root module reaches it through `@import`/`@embedFile`,
 * run through the step build.zig declares for them. build.zig, build.zig.zon, anything build.zig computes
 * and files outside the module graph fall back to the full suite. A Zig package beside code in another
 * language, without a root build.zig, is confined to its directory.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { buildDependencyGraph, classifyRepositoryProject } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { commandSpecToString, planSelectiveTestCommands } from "../../src/planner/test-command.js";
import { computeAnalysis } from "../../src/git/git-diff.js";
import { REPOSITORY_ADAPTERS } from "../../src/repo/adapters/index.js";
import { parseZon, zigAdapter, zigFileReferences } from "../../src/repo/adapters/zig.js";
import type { ChangedFile, GitDelta } from "../../src/git/types.js";

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-zig-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function delta(path: string): GitDelta {
  const files: ChangedFile[] = [{ path, changeType: "modified" }];
  return {
    baseSha: "base", headSha: "head", files, directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: computeAnalysis(files),
  };
}

async function planFor(root: string, path: string) {
  const graph = await buildDependencyGraph({ repoPath: root });
  const change = delta(path);
  const impact = new ImpactAnalyzer().analyze(change, graph, graph.profile);
  const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: change, impact, profile: graph.profile });
  return { graph, impact, plan };
}

const commands = (plan: { commandSpecs: Parameters<typeof commandSpecToString>[0][] }) => plan.commandSpecs.map(commandSpecToString);

const HEADER = `const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});
`;

/** Two modules, each with its own test step and both under `test`, and an executable using both. */
const TWO_MODULES: Record<string, string> = {
  "build.zig": `${HEADER}
    // The alpha module.
    const alpha = b.addModule("alpha", .{
        .root_source_file = b.path("src/alpha/root.zig"),
        .target = target,
        .optimize = optimize,
    });
    const beta = b.addModule("beta", .{
        .root_source_file = b.path("src/beta/root.zig"),
        .target = target,
        .optimize = optimize,
        .imports = &.{},
    });

    const alpha_tests = b.addTest(.{ .root_module = alpha });
    const beta_tests = b.addTest(.{ .root_module = beta });
    const run_alpha = b.addRunArtifact(alpha_tests);
    const run_beta = b.addRunArtifact(beta_tests);

    const test_alpha = b.step("test-alpha", "Run alpha tests");
    test_alpha.dependOn(&run_alpha.step);
    const test_beta = b.step("test-beta", "Run beta tests");
    test_beta.dependOn(&run_beta.step);
    const test_step = b.step("test", "Run all tests");
    test_step.dependOn(test_alpha);
    test_step.dependOn(test_beta);

    const exe = b.addExecutable(.{
        .name = "app",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/main.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{
                .{ .name = "alpha", .module = alpha },
                .{ .name = "beta", .module = beta },
            },
        }),
    });
    b.installArtifact(exe);
    const run_cmd = b.addRunArtifact(exe);
    run_cmd.step.dependOn(b.getInstallStep());
    if (b.args) |args| {
        run_cmd.addArgs(args);
    }
    const run_step = b.step("run", "Run the app");
    run_step.dependOn(&run_cmd.step);
}
`,
  "build.zig.zon": `.{
    .name = .app,
    .version = "0.1.0",
    .fingerprint = 0x1234abcd,
    .minimum_zig_version = "0.14.0",
    .dependencies = .{},
    .paths = .{ "build.zig", "build.zig.zon", "src" },
}
`,
  "src/alpha/root.zig": `const std = @import("std");
const util = @import("util.zig");
// @import("commented.zig") is not an import.
pub fn value() u32 {
    return util.one();
}
test "value" {
    try std.testing.expectEqual(@as(u32, 1), value());
}
`,
  "src/alpha/util.zig": "pub fn one() u32 {\n    return 1;\n}\n",
  "src/beta/root.zig": `const std = @import("std");
pub const greeting = @embedFile("greeting.txt");
const text = "@import(\\"not-an-import.zig\\")";
test "greeting" {
    try std.testing.expect(greeting.len > 0);
}
`,
  "src/beta/greeting.txt": "hello\n",
  "src/main.zig": `const alpha = @import("alpha");
const beta = @import("beta");
pub fn main() void {
    _ = alpha.value();
    _ = beta.greeting;
}
`,
  "README.md": "# app\n",
  "data/input.json": "{}\n",
};

describe("Zig adapter (#456)", () => {
  it("is registered and reads literal imports and embeds only", () => {
    assert.ok(REPOSITORY_ADAPTERS.includes(zigAdapter));
    assert.deepEqual(zigFileReferences(TWO_MODULES["src/alpha/root.zig"]!), { imports: ["std", "util.zig"], embeds: [], computed: false });
    assert.deepEqual(zigFileReferences(TWO_MODULES["src/beta/root.zig"]!), { imports: ["std"], embeds: ["greeting.txt"], computed: false });
    assert.equal(zigFileReferences("const x = @import(name);\n")?.computed, true);
    const zon = parseZon(`.{ .name = .x, .dependencies = .{ .lib = .{ .path = "libs/lib" }, .@"remote-dep" = .{ .url = "https://example.com/r.tar.gz", .hash = "abc", .lazy = true } } }`);
    assert.ok(typeof zon !== "string", String(zon));
    assert.deepEqual([...zon.dependencies], [["lib", { path: "libs/lib", url: undefined }], ["remote-dep", { path: undefined, url: "https://example.com/r.tar.gz" }]]);
    assert.equal(typeof parseZon(`.{ .dependencies = .{ .x = .{} } }`), "string");
  });

  it("selects only the changed module's test step", async () => {
    const root = repo(TWO_MODULES);
    try {
      assert.equal(classifyRepositoryProject(root).capable, true);
      const { graph, plan } = await planFor(root, "src/alpha/util.zig");
      assert.deepEqual(graph.adapterBlockers, []);
      assert.deepEqual(graph.profile.zigTestTargets, {
        "src/alpha/root.zig": [{ package: "", step: "test-alpha" }],
        "src/beta/root.zig": [{ package: "", step: "test-beta" }],
      });
      assert.equal(plan.mode, "SELECTIVE", JSON.stringify(plan.fallbackReasons));
      assert.deepEqual(plan.selectedTests, ["src/alpha/root.zig"]);
      assert.deepEqual(commands(plan), ["zig build test-alpha"]);

      const embedded = await planFor(root, "src/beta/greeting.txt");
      assert.equal(embedded.plan.mode, "SELECTIVE", JSON.stringify(embedded.plan.fallbackReasons));
      assert.deepEqual(embedded.plan.selectedTests, ["src/beta/root.zig"]);
      assert.deepEqual(commands(embedded.plan), ["zig build test-beta"]);

      const changedTest = await planFor(root, "src/beta/root.zig");
      assert.deepEqual(changedTest.plan.selectedTests, ["src/beta/root.zig"]);

      // The executable's root reaches no test compilation.
      const executable = await planFor(root, "src/main.zig");
      assert.equal(executable.plan.mode, "SELECTIVE", JSON.stringify(executable.plan.fallbackReasons));
      assert.deepEqual(executable.plan.selectedTests, []);

      const docs = await planFor(root, "README.md");
      assert.equal(docs.plan.mode, "SELECTIVE", JSON.stringify(docs.plan.fallbackReasons));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("falls back for build.zig, build.zig.zon, .zigversion and files outside the module graph", async () => {
    const root = repo({ ...TWO_MODULES, ".zigversion": "0.14.0\n" });
    try {
      for (const path of ["build.zig", "build.zig.zon", ".zigversion", "data/input.json"]) {
        const { plan } = await planFor(root, path);
        assert.equal(plan.mode, "FULL", path);
      }
      const { impact } = await planFor(root, "data/input.json");
      assert.ok(impact.fallbackReasons.includes("Zig runtime inputs outside the build.zig module graph require full validation: data/input.json"), JSON.stringify(impact.fallbackReasons));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("runs zig test for a standalone root and the shared step otherwise", async () => {
    const root = repo({
      "build.zig": `${HEADER}
    const alpha = b.createModule(.{ .root_source_file = b.path("src/alpha.zig"), .target = target, .optimize = optimize });
    const beta = b.createModule(.{ .root_source_file = b.path("src/beta.zig"), .target = target, .optimize = optimize });
    beta.addImport("alpha", alpha);
    const test_step = b.step("test", "Run unit tests");
    test_step.dependOn(&b.addRunArtifact(b.addTest(.{ .root_module = alpha })).step);
    test_step.dependOn(&b.addRunArtifact(b.addTest(.{ .root_module = beta })).step);
}
`,
      "src/alpha.zig": "pub const a = 1;\ntest \"a\" {}\n",
      "src/beta.zig": "const alpha = @import(\"alpha\");\npub const b = alpha.a + 1;\ntest \"b\" {}\n",
    });
    try {
      const { graph, plan } = await planFor(root, "src/alpha.zig");
      assert.deepEqual(graph.adapterBlockers, []);
      assert.deepEqual(plan.selectedTests, ["src/alpha.zig", "src/beta.zig"]);
      assert.deepEqual(commands(plan), ["zig build test", "zig test src/alpha.zig"]);
      const beta = await planFor(root, "src/beta.zig");
      assert.deepEqual(beta.plan.selectedTests, ["src/beta.zig"]);
      assert.deepEqual(commands(beta.plan), ["zig build test"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  for (const [name, body] of [
    ["a loop", `    for ([_][]const u8{ "a", "b" }) |n| {
        _ = b.addModule(n, .{ .root_source_file = b.path("src/a.zig") });
    }
`],
    ["a computed path", `    const m = b.addModule("a", .{ .root_source_file = b.path("src/" ++ "a.zig") });
    const s = b.step("test", "t");
    s.dependOn(&b.addRunArtifact(b.addTest(.{ .root_module = m })).step);
`],
    ["a C source", `    const m = b.addModule("a", .{ .root_source_file = b.path("src/a.zig") });
    m.addCSourceFile(.{ .file = b.path("src/a.c") });
`],
    ["an assignment", `    const t = b.addTest(.{ .root_source_file = b.path("src/a.zig") });
    t.filters = &.{"x"};
`],
  ] as const) {
    it(`falls back when build.zig has ${name}`, async () => {
      const root = repo({ "build.zig": `${HEADER}${body}}\n`, "src/a.zig": "test \"a\" {}\n", "src/a.c": "int a;\n" });
      try {
        const { graph, plan } = await planFor(root, "src/a.zig");
        assert.ok((graph.adapterBlockers ?? []).some((reason) => reason.startsWith("Zig build is not statically readable; full validation required: Zig build.zig")), JSON.stringify(graph.adapterBlockers));
        assert.equal(plan.mode, "FULL");
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }

  it("falls back for a helper function in build.zig and for an import no module declares", async () => {
    const helper = repo({ "build.zig": `${HEADER}    add(b);\n}\nfn add(b: *std.Build) void { _ = b; }\n`, "src/a.zig": "test \"a\" {}\n" });
    const unknown = repo({
      "build.zig": `${HEADER}    const m = b.addModule("a", .{ .root_source_file = b.path("src/a.zig") });
    const s = b.step("test", "t");
    s.dependOn(&b.addRunArtifact(b.addTest(.{ .root_module = m })).step);
}
`,
      "src/a.zig": "const options = @import(\"build_options\");\ntest \"a\" {}\n",
    });
    try {
      assert.equal((await planFor(helper, "src/a.zig")).plan.mode, "FULL");
      const { graph, plan } = await planFor(unknown, "src/a.zig");
      assert.ok((graph.adapterBlockers ?? []).includes("Zig src/a.zig: @import(\"build_options\") names no module its build declares; full validation required"), JSON.stringify(graph.adapterBlockers));
      assert.equal(plan.mode, "FULL");
    } finally {
      rmSync(helper, { recursive: true, force: true });
      rmSync(unknown, { recursive: true, force: true });
    }
  });

  it("follows a local path dependency and runs its own tests with its build file", async () => {
    const root = repo({
      "build.zig": `${HEADER}
    const lib = b.dependency("lib", .{ .target = target, .optimize = optimize });
    const remote = b.dependency("remote", .{});
    const app = b.addModule("app", .{ .root_source_file = b.path("src/app.zig"), .target = target, .optimize = optimize });
    app.addImport("lib", lib.module("lib"));
    app.addImport("remote", remote.module("remote"));
    const s = b.step("test", "t");
    s.dependOn(&b.addRunArtifact(b.addTest(.{ .root_module = app })).step);
}
`,
      "build.zig.zon": `.{ .name = .app, .version = "0.1.0", .dependencies = .{ .lib = .{ .path = "libs/lib" }, .remote = .{ .url = "https://example.com/r.tar.gz", .hash = "h" } } }\n`,
      "src/app.zig": "const lib = @import(\"lib\");\nconst remote = @import(\"remote\");\ntest \"app\" { _ = lib; _ = remote; }\n",
      "libs/lib/build.zig": `${HEADER}
    const lib = b.addModule("lib", .{ .root_source_file = b.path("src/lib.zig"), .target = target, .optimize = optimize });
    const s = b.step("test", "t");
    s.dependOn(&b.addRunArtifact(b.addTest(.{ .root_module = lib })).step);
}
`,
      "libs/lib/src/lib.zig": "const helper = @import(\"helper.zig\");\npub const x = helper.y;\ntest \"lib\" {}\n",
      "libs/lib/src/helper.zig": "pub const y = 1;\n",
      "examples/demo/build.zig": `${HEADER}}\n`,
      "examples/demo/main.zig": "pub fn main() void {}\n",
    });
    try {
      const { graph, plan } = await planFor(root, "libs/lib/src/helper.zig");
      assert.deepEqual(graph.adapterBlockers, []);
      assert.equal(plan.mode, "SELECTIVE", JSON.stringify(plan.fallbackReasons));
      assert.deepEqual(plan.selectedTests, ["libs/lib/src/lib.zig", "src/app.zig"]);
      assert.deepEqual(commands(plan), ["zig build test", "zig build --build-file libs/lib/build.zig test"]);
      // A package outside the root build's dependencies is confined to its directory.
      const reason = "Zig package outside the root build's local dependencies is not modelled; a change that reaches it requires full validation";
      assert.deepEqual(graph.scopedAdapterBlockers?.find((blocker) => blocker.reason === reason)?.directories, ["examples/demo"]);
      assert.equal((await planFor(root, "examples/demo/main.zig")).plan.mode, "FULL");
      assert.equal((await planFor(root, "libs/lib/build.zig")).plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("confines a Zig package without a root build.zig beside a JavaScript app", async () => {
    const root = repo({
      "package.json": JSON.stringify({ name: "app", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" } }),
      "src/value.js": "export const value = () => 1;\n",
      "test/value.test.js": "import { it } from 'vitest';\nimport { value } from '../src/value.js';\nit('works', () => { value(); });\n",
      "native/build.zig": `${HEADER}    const m = b.addModule("native", .{ .root_source_file = b.path("src/root.zig") });\n    _ = m;\n}\n`,
      "native/src/root.zig": "test \"native\" {}\n",
    });
    try {
      const reason = "Zig packages without a root build.zig are not modelled; a change that reaches one requires full validation";
      const { graph, plan } = await planFor(root, "src/value.js");
      assert.ok(!(graph.adapterBlockers ?? []).includes(reason), JSON.stringify(graph.adapterBlockers));
      assert.deepEqual(graph.scopedAdapterBlockers?.find((blocker) => blocker.reason === reason)?.directories, ["native"]);
      assert.ok(!(graph.profile.adapters ?? []).some((adapter) => adapter.id === "zig"), JSON.stringify(graph.profile.adapters));
      assert.equal(plan.mode, "SELECTIVE", JSON.stringify(plan.fallbackReasons));
      assert.deepEqual(plan.selectedTests, ["test/value.test.js"]);
      for (const path of ["native/src/root.zig", "native/build.zig"]) {
        assert.equal((await planFor(root, path)).plan.mode, "FULL", path);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("falls back for a root Zig package beside JavaScript code", async () => {
    const root = repo({ ...TWO_MODULES, "scripts/release.js": "console.log(1);\n" });
    try {
      const { graph, plan } = await planFor(root, "src/alpha/util.zig");
      assert.ok((graph.adapterBlockers ?? []).includes("Mixed Zig/language repositories require explicit cross-language dependencies; full validation required"), JSON.stringify(graph.adapterBlockers));
      assert.equal(plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("refuses a command for a Zig test root without a recorded step", () => {
    const plan = planSelectiveTestCommands({ zigTestTargets: {}, packageManager: "npm", packageJson: { scripts: {} }, testFilePaths: [] } as never, ["src/a.zig"]);
    assert.equal(plan.refusalReason, "Zig test roots require a statically read build.zig step");
  });
});
