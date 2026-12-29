// SPDX-License-Identifier: MIT
/**
 * Nested Cargo roots without a root Cargo.toml (DiffCI/core#363 finding 1, #377).
 *
 * QM keeps one crate in `desktop/desk/` beside a TypeScript app, Scalar a nested crate, Langfuse four
 * crates (one vendored inside another), vLLM a Cargo workspace in `rust/` beside a Python package. None has
 * a root Cargo.toml, so the Rust adapter blocked the whole repository, marked it mixed Rust/language, and
 * listed every changed TypeScript or Python file as a Rust runtime input: every commit planned FULL.
 * Each top-most Cargo root is now confined to its directory instead.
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
import { nestedCargoScopes } from "../../src/repo/adapters/rust.js";
import type { GitDelta } from "../../src/git/types.js";

const reason = (root: string) => `Rust code without a root Cargo.toml is not modelled; a change that reaches ${root} requires full validation`;

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-rust-nested-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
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

async function planFor(root: string, path: string) {
  const graph = await buildDependencyGraph({ repoPath: root });
  const change = delta(path);
  const impact = new ImpactAnalyzer().analyze(change, graph, graph.profile);
  const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: change, impact, profile: graph.profile });
  return { graph, impact, plan };
}

const crate = (name: string) => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`;

/** QM's shape: a Vitest TypeScript app with one Tauri-style crate in desktop/desk. */
const QM_LIKE: Record<string, string> = {
  "package.json": JSON.stringify({ name: "qm", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8", typescript: "5.9.3" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "es2022", strict: true }, include: ["src", "test"] }),
  "src/swarm.ts": "export const swarm = () => 'swarm';\n",
  "src/other.ts": "export const other = () => 'other';\n",
  "test/swarm.test.ts": "import { it } from 'vitest';\nimport { swarm } from '../src/swarm';\nit('works', () => { swarm(); });\n",
  "test/other.test.ts": "import { it } from 'vitest';\nimport { other } from '../src/other';\nit('works', () => { other(); });\n",
  "desktop/desk/Cargo.toml": crate("desk"),
  "desktop/desk/src/main.rs": "fn main() { println!(\"desk\"); }\n",
};

describe("nested Cargo roots without a root Cargo.toml (#363, #377)", () => {
  it("plans a TypeScript change as if a nested crate were absent", async () => {
    const root = repo(QM_LIKE);
    try {
      const { graph, impact, plan } = await planFor(root, "src/swarm.ts");
      const global = graph.adapterBlockers ?? [];
      assert.ok(!global.some((item) => /Rust|Cargo/.test(item)), JSON.stringify(global));
      assert.deepEqual(graph.scopedAdapterBlockers?.find((blocker) => blocker.reason === reason("desktop/desk"))?.directories, ["desktop/desk"]);
      assert.ok(!(graph.profile.adapters ?? []).some((adapter) => adapter.id === "rust"), JSON.stringify(graph.profile.adapters));
      assert.ok(!impact.fallbackReasons.some((item) => /Rust|Cargo/.test(item)), JSON.stringify(impact.fallbackReasons));
      assert.equal(plan.mode, "SELECTIVE", JSON.stringify(impact.fallbackReasons));
      assert.deepEqual(plan.selectedTests, ["test/swarm.test.ts"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("falls back for a change inside the crate, naming its directory", async () => {
    const root = repo(QM_LIKE);
    try {
      for (const path of ["desktop/desk/src/main.rs", "desktop/desk/Cargo.toml"]) {
        const { impact, plan } = await planFor(root, path);
        assert.ok(impact.fallbackReasons.includes(reason("desktop/desk")), JSON.stringify(impact.fallbackReasons));
        // The crate's own reason, not the language-agnostic one for its top-level folder.
        assert.ok(!impact.fallbackReasons.some((item) => item.startsWith("Unmodeled languages")), JSON.stringify(impact.fallbackReasons));
        assert.equal(plan.mode, "FULL");
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("confines a stray .rs file next to a nested Cargo root to its own directory (#565)", async () => {
    const root = repo({
      ...QM_LIKE,
      "tools/stray.rs": "fn main() {}\n",
      "tools/helper.ts": "export const helper = () => 1;\n",
      "src/uses-tools.ts": "import { helper } from '../tools/helper';\nexport const run = () => helper();\n",
      "test/uses-tools.test.ts": "import { it } from 'vitest';\nimport { run } from '../src/uses-tools';\nit('works', () => { run(); });\n",
    });
    try {
      const { graph, impact, plan } = await planFor(root, "src/swarm.ts");
      assert.ok(!(graph.adapterBlockers ?? []).some((item) => /Rust|Cargo/.test(item)), JSON.stringify(graph.adapterBlockers));
      assert.deepEqual(graph.scopedAdapterBlockers?.find((blocker) => blocker.reason === reason("tools"))?.directories, ["tools"]);
      assert.ok(!impact.fallbackReasons.some((item) => /Rust|Cargo/.test(item)), JSON.stringify(impact.fallbackReasons));
      assert.equal(plan.mode, "SELECTIVE", JSON.stringify(impact.fallbackReasons));
      assert.deepEqual(plan.selectedTests, ["test/swarm.test.ts"]);
      // Changing the stray file itself stays FULL.
      const direct = await planFor(root, "tools/stray.rs");
      assert.ok(direct.impact.fallbackReasons.includes(reason("tools")), JSON.stringify(direct.impact.fallbackReasons));
      assert.equal(direct.plan.mode, "FULL");
      // A change reaching the stray file's directory stays FULL.
      const reached = await planFor(root, "src/uses-tools.ts");
      assert.ok(reached.impact.fallbackReasons.includes(reason("tools")), JSON.stringify(reached.impact.fallbackReasons));
      assert.equal(reached.plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("confines a stray .rs file (such as an email address) when there is no Cargo.toml anywhere (#565)", async (t) => {
    const root = repo({
      "pyproject.toml": "[project]\nname = \"pkg\"\nversion = \"0.1.0\"\n\n[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n",
      "pkg/__init__.py": "",
      "pkg/a.py": "def a():\n    return 1\n",
      "pkg/b.py": "def b():\n    return 2\n",
      "tests/test_a.py": "from pkg.a import a\n\ndef test_a():\n    assert a() == 1\n",
      "tests/test_b.py": "from pkg.b import b\n\ndef test_b():\n    assert b() == 2\n",
      "contributors/emails/name@example.rs": "name@example.rs\n",
    });
    try {
      const { graph, impact, plan } = await planFor(root, "pkg/a.py");
      if (!(graph.profile.adapters ?? []).some((adapter) => adapter.id === "python")) {
        t.skip(`Python adapter unavailable here: ${JSON.stringify(graph.adapterBlockers)}`);
        return;
      }
      assert.ok(!(graph.adapterBlockers ?? []).some((item) => /Rust|Cargo/.test(item)), JSON.stringify(graph.adapterBlockers));
      assert.deepEqual(
        graph.scopedAdapterBlockers?.find((blocker) => blocker.reason === reason("contributors/emails"))?.directories,
        ["contributors/emails"],
      );
      assert.ok(!impact.fallbackReasons.some((item) => /Rust|Cargo/.test(item)), JSON.stringify(impact.fallbackReasons));
      assert.equal(plan.mode, "SELECTIVE", JSON.stringify(impact.fallbackReasons));
      assert.deepEqual(plan.selectedTests, ["tests/test_a.py"]);
      // Changing the stray file itself stays FULL.
      const direct = await planFor(root, "contributors/emails/name@example.rs");
      assert.ok(direct.impact.fallbackReasons.includes(reason("contributors/emails")), JSON.stringify(direct.impact.fallbackReasons));
      assert.equal(direct.plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("widens a stray .rs file's scope when it names a parent-directory path outside its directory (#565)", async () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "app", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8", typescript: "5.9.3" } }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "es2022", strict: true }, include: ["src", "lib", "test"] }),
      "src/a.ts": "export const a = () => 'a';\n",
      "lib/b.ts": "export const b = () => 'b';\n",
      "test/gen.test.ts": "import { it } from 'vitest';\nimport { execSync } from 'node:child_process';\nit('runs gen', () => { execSync('rustc tools/gen.rs'); });\n",
      "test/b.test.ts": "import { it } from 'vitest';\nimport { b } from '../lib/b';\nit('works', () => { b(); });\n",
      "tools/gen.rs": "const SRC: &str = include_str!(\"../src/a.ts\");\nfn main() { println!(\"{}\", SRC); }\n",
      "contributors/emails/name@example.rs": "name@example.rs\n",
    };
    const root = repo(files);
    try {
      const scopes = nestedCargoScopes({ repoPath: root, files: Object.keys(files) })!;
      const byReason = (dir: string) => scopes.filter((item) => item.reason === reason(dir)).map((item) => item.directory);
      assert.deepEqual(byReason("tools"), ["tools", "src"]);
      // A stray file without a `..` path stays confined to its own directory.
      assert.deepEqual(byReason("contributors/emails"), ["contributors/emails"]);
      // Changing src/a.ts reaches tools/gen.rs through the widened scope and falls back to FULL.
      const widened = await planFor(root, "src/a.ts");
      assert.ok(widened.impact.fallbackReasons.includes(reason("tools")), JSON.stringify(widened.impact.fallbackReasons));
      assert.equal(widened.plan.mode, "FULL");
      // Changing an unrelated directory stays SELECTIVE.
      const unrelated = await planFor(root, "lib/b.ts");
      assert.ok(!unrelated.impact.fallbackReasons.some((item) => /Rust|Cargo/.test(item)), JSON.stringify(unrelated.impact.fallbackReasons));
      assert.equal(unrelated.plan.mode, "SELECTIVE", JSON.stringify(unrelated.impact.fallbackReasons));
      assert.deepEqual(unrelated.plan.selectedTests, ["test/b.test.ts"]);
      // A path leaving the repository root makes the stray file's blocker repository-wide.
      const escaping = { ...files, "tools/escape.rs": "const OUT: &str = include_str!(\"../../outside.txt\");\n" };
      writeFileSync(join(root, "tools/escape.rs"), escaping["tools/escape.rs"]);
      assert.ok(nestedCargoScopes({ repoPath: root, files: Object.keys(escaping) })!.some((item) => item.reason === reason("tools") && item.directory === ""));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps the repository-wide blocker for a root-level or .github/ stray .rs file (#565)", async () => {
    for (const stray of ["stray.rs", ".github/scripts/check.rs"]) {
      const root = repo({ ...QM_LIKE, [stray]: "fn main() {}\n" });
      try {
        const { graph, plan } = await planFor(root, "src/swarm.ts");
        assert.ok((graph.adapterBlockers ?? []).includes("Rust support requires a root Cargo.toml"), `${stray}: ${JSON.stringify(graph.adapterBlockers)}`);
        assert.equal(plan.mode, "FULL", stray);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });

  it("lets a build file that names the crate, and parent Cargo configuration, reach it", async () => {
    const root = repo({
      ...QM_LIKE,
      "package.json": JSON.stringify({ name: "qm", private: true, type: "module", scripts: { test: "vitest run", "desk:build": "cargo build --manifest-path desktop/desk/Cargo.toml" }, devDependencies: { vitest: "4.1.8", typescript: "5.9.3" } }),
      "desktop/package.json": JSON.stringify({ name: "desktop", private: true, scripts: { build: "cd desk && cargo build" } }),
      "rust-toolchain.toml": "[toolchain]\nchannel = \"1.83\"\n",
    });
    try {
      const { graph } = await planFor(root, "src/swarm.ts");
      const blocker = graph.scopedAdapterBlockers?.find((item) => item.reason === reason("desktop/desk"));
      assert.deepEqual(blocker?.files, ["desktop/package.json", "package.json", "rust-toolchain.toml"]);
      for (const path of ["desktop/package.json", "rust-toolchain.toml"]) {
        const { impact, plan } = await planFor(root, path);
        assert.ok(impact.fallbackReasons.includes(reason("desktop/desk")), `${path}: ${JSON.stringify(impact.fallbackReasons)}`);
        assert.equal(plan.mode, "FULL");
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("lets code importing a binding package inside the crate reach it through the graph", async () => {
    const root = repo({
      ...QM_LIKE,
      "desktop/desk/index.js": "export const native = () => 'native';\n",
      "src/uses-native.ts": "import { native } from '../desktop/desk/index.js';\nexport const run = () => native();\n",
      "test/uses-native.test.ts": "import { it } from 'vitest';\nimport { run } from '../src/uses-native';\nit('works', () => { run(); });\n",
    });
    try {
      const { impact, plan } = await planFor(root, "src/uses-native.ts");
      assert.ok(impact.fallbackReasons.includes(reason("desktop/desk")), JSON.stringify(impact.fallbackReasons));
      assert.equal(plan.mode, "FULL");
      assert.equal((await planFor(root, "src/other.ts")).plan.mode, "SELECTIVE");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("confines each top-most Cargo root, widened by paths its Rust code names outside it", () => {
    const files: Record<string, string> = {
      "ai-gateway/Cargo.toml": crate("gateway") + "\n[dependencies]\nrules = { path = \"../packages/rules\" }\n",
      "ai-gateway/src/lib.rs": "pub const SCHEMA: &str = include_str!(\"../../schemas/gateway.json\");\n",
      "packages/rules/Cargo.toml": crate("rules"),
      "packages/rules/src/lib.rs": "pub fn rules() {}\n",
      "packages/native/Cargo.toml": crate("native"),
      "packages/native/src/lib.rs": "pub fn native() {}\n",
      "packages/native/vendor/holomap/Cargo.toml": crate("holomap"),
      "packages/native/vendor/holomap/src/lib.rs": "pub fn holomap() {}\n",
      "packages/native/package.json": JSON.stringify({ name: "@x/native", scripts: { build: "napi build" } }),
      "schemas/gateway.json": "{}\n",
      "web/package.json": JSON.stringify({ name: "web", scripts: { "build:native": "pnpm --filter ../packages/native build" } }),
    };
    const root = repo(files);
    try {
      const scopes = nestedCargoScopes({ repoPath: root, files: Object.keys(files) })!;
      const byReason = (dir: string) => scopes.filter((item) => item.reason === reason(dir));
      assert.deepEqual(byReason("ai-gateway").map((item) => item.directory), ["ai-gateway", "packages/rules", "schemas"]);
      assert.deepEqual(byReason("packages/native").map((item) => item.directory), ["packages/native"]);
      assert.deepEqual(byReason("packages/native")[0]!.files, ["web/package.json"]);
      assert.deepEqual(byReason("packages/rules").map((item) => item.directory), ["packages/rules"]);
      assert.equal(byReason("packages/native/vendor/holomap").length, 0);
      // A path at or above the repository root makes that root's blocker repository-wide.
      const escaping = { ...files, "ai-gateway/build.rs": "fn main() { println!(\"cargo:rerun-if-changed=../../outside\"); }\n" };
      writeFileSync(join(root, "ai-gateway/build.rs"), escaping["ai-gateway/build.rs"]);
      assert.ok(nestedCargoScopes({ repoPath: root, files: Object.keys(escaping) })!.some((item) => item.reason === reason("ai-gateway") && item.directory === ""));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // vLLM's shape: a Cargo workspace in rust/ beside a pytest package. Every sampled commit planned FULL with
  // the Python files listed as Rust runtime inputs.
  it("plans a Python change beside a nested Cargo workspace with the Python adapter", async (t) => {
    const root = repo({
      "pyproject.toml": "[project]\nname = \"vllm\"\nversion = \"0.1.0\"\n\n[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n",
      "vllm/__init__.py": "",
      "vllm/lora.py": "def lora():\n    return 1\n",
      "vllm/other.py": "def other():\n    return 2\n",
      "tests/test_lora.py": "from vllm.lora import lora\n\ndef test_lora():\n    assert lora() == 1\n",
      "tests/test_other.py": "from vllm.other import other\n\ndef test_other():\n    assert other() == 2\n",
      "rust/Cargo.toml": "[workspace]\nmembers = [\"src/llm\", \"src/chat\"]\n",
      "rust/src/llm/Cargo.toml": crate("llm"),
      "rust/src/llm/src/lib.rs": "pub fn llm() {}\n",
      "rust/src/chat/Cargo.toml": crate("chat"),
      "rust/src/chat/src/lib.rs": "pub fn chat() {}\n",
    });
    try {
      const { graph, impact, plan } = await planFor(root, "vllm/lora.py");
      if (!(graph.profile.adapters ?? []).some((adapter) => adapter.id === "python")) {
        t.skip(`Python adapter unavailable here: ${JSON.stringify(graph.adapterBlockers)}`);
        return;
      }
      assert.ok(!(graph.adapterBlockers ?? []).some((item) => /Rust|Cargo/.test(item)), JSON.stringify(graph.adapterBlockers));
      assert.ok(!impact.fallbackReasons.some((item) => /Rust|Cargo/.test(item)), JSON.stringify(impact.fallbackReasons));
      assert.equal(plan.mode, "SELECTIVE", JSON.stringify(impact.fallbackReasons));
      assert.deepEqual(plan.selectedTests, ["tests/test_lora.py"]);
      const rust = await planFor(root, "rust/src/llm/src/lib.rs");
      assert.ok(rust.impact.fallbackReasons.includes(reason("rust")), JSON.stringify(rust.impact.fallbackReasons));
      assert.equal(rust.plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
