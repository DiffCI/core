import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { adapterFiles, REPOSITORY_ADAPTERS } from "../../src/repo/adapters/index.js";
import { analyzeRustMetadata, rustAdapter } from "../../src/repo/adapters/rust.js";
import type { AdapterContext } from "../../src/repo/adapters/types.js";
import { rustTestInvocation } from "../../src/repo/adapters/rust-invocation.js";
import { buildDependencyGraph, classifyRepositoryProject, hydrateDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { testFileMatcherForProfile } from "../../src/repo/test-discovery.js";
import type { GitDelta, ChangedFile } from "../../src/git/types.js";

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-rust-integration-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}
function delta(path: string, extra: Partial<ChangedFile> = {}): GitDelta {
  return { baseSha: "base", headSha: "head", files: [{ path, changeType: "modified", ...extra }], directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false } };
}
const workflow = (run = "cargo test") => `name: test\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: ${run}\n`;

test("Rust registers independently and adds only its own targets to the test matcher", () => {
  assert.ok(REPOSITORY_ADAPTERS.includes(rustAdapter));
  assert.equal(rustAdapter.detect({ repoPath: "/unused", files: ["src/app.ts"], profile: {} as never }), false);
  const matcher = testFileMatcherForProfile({ goTestPackages: { "a_test.go": "a" }, rustTestPackages: { "src/lib.rs": "r" } });
  for (const path of ["a_test.go", "src/lib.rs", "a.test.ts"]) assert.ok(matcher(path), path);
  assert.equal(matcher("src/helper.rs"), false);
  // Other languages keep exactly the matcher they had without the Rust adapter.
  const withoutRust = testFileMatcherForProfile({ goTestPackages: { "a_test.go": "a" } });
  for (const path of ["Test.java", "test_a.py", "src/Main.java", "app.py"]) assert.equal(matcher(path), withoutRust(path), path);
});

test("Cargo target build output is excluded without hiding JavaScript target directories", () => {
  for (const rust of [false, true]) {
    const root = fixture({ ...(rust ? { "Cargo.toml": "[workspace]" } : {}), "target/generated.rs": "", "target/a.test.js": "" });
    try { assert.equal(adapterFiles(root).includes("target/a.test.js"), !rust); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
  // Cargo never writes `build/`: beside a Cargo.toml it is source; elsewhere it stays build output.
  const root = fixture({ "Cargo.toml": "[workspace]", "crates/text/Cargo.toml": "", "crates/text/build/web_fonts.rs": "", "web/build/bundle.js": "", "build/out.rs": "" });
  try {
    const files = adapterFiles(root);
    assert.ok(files.includes("crates/text/build/web_fonts.rs"));
    assert.ok(!files.includes("web/build/bundle.js"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Rust shared from another workspace crate with #[path] reaches both crates' tests (#413)", async t => {
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers=["cli", "app", "other"]\n', ".github/workflows/test.yml": workflow() };
  for (const name of ["cli", "app", "other"]) {
    files[`${name}/Cargo.toml`] = `[package]\nname="${name}"\nversion="0.1.0"\n`;
    files[`${name}/src/lib.rs`] = "pub fn value() {}";
    files[`${name}/tests/api.rs`] = "#[test] fn api() {}";
  }
  files["app/src/prefs.rs"] = "pub fn dir() {}\nmod nested;";
  files["app/src/prefs/nested.rs"] = "";
  files["cli/src/lib.rs"] += '\n#[path = "../../app/src/prefs.rs"]\nmod prefs;';
  const root = fixture(files);
  const packages = ["cli", "app", "other"].map(name => ({ id: name, name, manifest_path: join(root, name, "Cargo.toml"), dependencies: [], features: {}, targets: [
    { name, kind: ["lib"], src_path: join(root, name, "src/lib.rs"), test: true, doctest: true },
    { name: "api", kind: ["test"], src_path: join(root, name, "tests/api.rs"), test: true, doctest: false },
  ] }));
  const metadata = JSON.stringify({ packages, workspace_members: packages.map(p => p.id), workspace_default_members: packages.map(p => p.id), workspace_root: root, resolve: { nodes: packages.map(p => ({ id: p.id, dependencies: [] })) } });
  t.mock.method(rustAdapter, "analyze", (context: AdapterContext) => analyzeRustMetadata(context, metadata));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    // The shared file, a module it declares, or anything else in `app` reaches `cli`, which compiles it too.
    for (const path of ["app/src/prefs.rs", "app/src/prefs/nested.rs", "app/src/lib.rs"]) {
      const impact = new ImpactAnalyzer().analyze(delta(path), graph, graph.profile);
      assert.equal(impact.fallbackRequired, false, `${path}: ${impact.fallbackReasons}`);
      assert.deepEqual(impact.affectedTests.map(test => test.path).sort(), ["app/src/lib.rs", "app/tests/api.rs", "cli/src/lib.rs", "cli/tests/api.rs"], path);
    }
    const independent = new ImpactAnalyzer().analyze(delta("other/src/lib.rs"), graph, graph.profile);
    assert.deepEqual(independent.affectedTests.map(test => test.path).sort(), ["other/src/lib.rs", "other/tests/api.rs"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a unit test compiling a nested fuzz workspace's target with #[path] does not block other changes", async t => {
  // VectorCraft: crates/freehand/src/tests.rs compiles two cargo-fuzz targets; fuzz/Cargo.toml is its own workspace.
  const inert = '#![cfg_attr(not(test), no_main)]\n#[cfg(not(test))]\nuse libfuzzer_sys::fuzz_target;\n#[cfg(not(test))]\nfuzz_target!(|bytes: &[u8]| { let _ = exercise(bytes); });\n'
    + 'pub(crate) fn exercise(bytes: &[u8]) -> usize { bytes.len() }\n#[test]\nfn reads() { assert_eq!(exercise(b"ab"), 2, "two bytes"); }\n';
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers=["reader", "app", "other"]\n', ".github/workflows/test.yml": workflow() };
  for (const name of ["reader", "app", "other"]) {
    files[`${name}/Cargo.toml`] = `[package]\nname="${name}"\nversion="0.1.0"\n`;
    files[`${name}/src/lib.rs`] = "pub fn value() {}";
    files[`${name}/tests/api.rs`] = "#[test] fn api() {}";
  }
  files["reader/src/lib.rs"] = "pub fn value() {}\n#[cfg(test)]\nmod tests;";
  files["reader/src/tests.rs"] = 'use super::*;\n#[path = "../fuzz/fuzz_targets/read.rs"]\nmod fuzz_read;\n';
  files["reader/fuzz/Cargo.toml"] = '[package]\nname="reader-fuzz"\nversion="0.0.0"\n[workspace]\nmembers=["."]\n';
  files["reader/fuzz/fuzz_targets/read.rs"] = inert;
  files["reader/fuzz/seeds"] = "";
  const root = fixture(files);
  const packages = ["reader", "app", "other"].map(name => ({ id: name, name, manifest_path: join(root, name, "Cargo.toml"), dependencies: [], features: {}, targets: [
    { name, kind: ["lib"], src_path: join(root, name, "src/lib.rs"), test: true, doctest: true },
    { name: "api", kind: ["test"], src_path: join(root, name, "tests/api.rs"), test: true, doctest: false },
  ] }));
  const metadata = JSON.stringify({ packages, workspace_members: packages.map(p => p.id), workspace_default_members: packages.map(p => p.id), workspace_root: root,
    resolve: { nodes: packages.map(p => ({ id: p.id, dependencies: p.id === "app" ? ["reader"] : [] })) } });
  t.mock.method(rustAdapter, "analyze", (context: AdapterContext) => analyzeRustMetadata(context, metadata));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    const analyze = (path: string) => new ImpactAnalyzer().analyze(delta(path), graph, graph.profile);
    const other = analyze("other/src/lib.rs");
    assert.equal(other.fallbackRequired, false, `${other.fallbackReasons}`);
    assert.deepEqual(other.affectedTests.map(test => test.path).sort(), ["other/src/lib.rs", "other/tests/api.rs"]);
    // The borrowing crate and its dependents still run for a change to it.
    assert.deepEqual(analyze("reader/src/lib.rs").affectedTests.map(test => test.path).sort(), ["app/src/lib.rs", "app/tests/api.rs", "reader/src/lib.rs", "reader/tests/api.rs"]);
    // No package owns the fuzz target, so a change to it keeps the full suite.
    for (const path of ["reader/fuzz/fuzz_targets/read.rs", "reader/fuzz/Cargo.toml"]) assert.equal(analyze(path).fallbackRequired, true, path);
    // A borrowed file that reads, includes, climbs, runs programs, names a tracked file or declares modules still blocks.
    for (const body of ["mod nested;", 'const S: &str = include_str!("../seeds");', 'fn f() { let _ = std::fs::read("../other/src/lib.rs"); }',
      'fn f() { let _ = std::fs::read("seeds"); }', 'fn f() { let _ = std::process::Command::new("cargo").arg("build").status(); }',
      'pub fn root() -> std::path::PathBuf { std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")) }',
      'fn f() { let _ = std::fs::read_dir(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap()); }']) {
      writeFileSync(join(root, "reader/fuzz/fuzz_targets/read.rs"), body);
      const blocked = analyzeRustMetadata({ repoPath: root, files: Object.keys(files), profile: graph.profile }, metadata);
      assert.ok(blocked.blockers.some(reason => /Rust include outside its crate/.test(reason)), body);
    }
    writeFileSync(join(root, "reader/fuzz/fuzz_targets/read.rs"), inert);
    // A local dependency on the nested package makes it a bridge: it keeps blocking.
    const bridge = { ...packages[0]!, id: "fuzz", name: "reader-fuzz", manifest_path: join(root, "reader/fuzz/Cargo.toml"), source: null,
      targets: [{ name: "read", kind: ["bin"], src_path: join(root, "reader/fuzz/fuzz_targets/read.rs"), test: false, doctest: false }] };
    const bridged = JSON.stringify({ ...JSON.parse(metadata) as object, packages: [...packages, bridge], resolve: { nodes: [...packages, bridge].map(p => ({ id: p.id, dependencies: [] })) } });
    assert.deepEqual(analyzeRustMetadata({ repoPath: root, files: Object.keys(files), profile: graph.profile }, bridged).blockers, ["Rust include outside its crate or unavailable requires full validation: reader/src/tests.rs"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a self-contained Rust file shared from a crate that reads the repository reaches only its borrowers' tests", async t => {
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers=["cli", "app", "other"]\n', ".github/workflows/test.yml": workflow() };
  for (const name of ["cli", "app", "other"]) {
    files[`${name}/Cargo.toml`] = `[package]\nname="${name}"\nversion="0.1.0"\n`;
    files[`${name}/src/lib.rs`] = "pub fn value() {}";
    files[`${name}/tests/api.rs`] = "#[test] fn api() {}";
  }
  // VectorCraft: xtask reads the whole repository; crates/affinity's tests compile xtask/src/sha256.rs.
  files["app/src/lib.rs"] = 'pub fn value() { let _ = std::fs::read_dir(".."); }\nmod hash;';
  files["app/src/hash.rs"] = "pub fn hex(data: &[u8]) -> String { format!(\"{data:?}\") }";
  files["cli/tests/api.rs"] = '#[path = "../../app/src/hash.rs"]\nmod hash;\n#[test] fn api() {}';
  const root = fixture(files);
  const packages = ["cli", "app", "other"].map(name => ({ id: name, name, manifest_path: join(root, name, "Cargo.toml"), dependencies: [], features: {}, targets: [
    { name, kind: ["lib"], src_path: join(root, name, "src/lib.rs"), test: true, doctest: true },
    { name: "api", kind: ["test"], src_path: join(root, name, "tests/api.rs"), test: true, doctest: false },
  ] }));
  const metadata = JSON.stringify({ packages, workspace_members: packages.map(p => p.id), workspace_default_members: packages.map(p => p.id), workspace_root: root, resolve: { nodes: packages.map(p => ({ id: p.id, dependencies: [] })) } });
  t.mock.method(rustAdapter, "analyze", (context: AdapterContext) => analyzeRustMetadata(context, metadata));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    const affected = (path: string) => {
      const impact = new ImpactAnalyzer().analyze(delta(path), graph, graph.profile);
      assert.equal(impact.fallbackRequired, false, `${path}: ${impact.fallbackReasons}`);
      return impact.affectedTests.map(test => test.path).sort();
    };
    // What app reads reaches app, not the crate that only compiles app's self-contained file.
    assert.deepEqual(affected("other/src/lib.rs"), ["app/src/lib.rs", "app/tests/api.rs", "other/src/lib.rs", "other/tests/api.rs"]);
    assert.deepEqual(affected("app/src/lib.rs"), ["app/src/lib.rs", "app/tests/api.rs"]);
    // The shared file itself reaches both crates.
    assert.deepEqual(affected("app/src/hash.rs"), ["app/src/lib.rs", "app/tests/api.rs", "cli/src/lib.rs", "cli/tests/api.rs"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("what reads a crate's files is reached only from a change in that crate, and test-only reads reach only their test", async t => {
  // VectorCraft (#412): ui's i18n unit test walks the repository; tool (xtask) reads ui's sources in its
  // library code; audit reads tool's data; app depends on ui.
  const names = ["ui", "tool", "audit", "app", "other"];
  const files: Record<string, string> = { "Cargo.toml": `[workspace]\nmembers=${JSON.stringify(names)}\n`, ".github/workflows/test.yml": workflow() };
  for (const name of names) {
    files[`${name}/Cargo.toml`] = `[package]\nname="${name}"\nversion="0.1.0"\n`;
    files[`${name}/src/lib.rs`] = "pub fn value() {}";
    files[`${name}/tests/api.rs`] = "#[test] fn api() {}";
  }
  files["ui/src/lib.rs"] = "pub fn value() {}\nmod panel;\n#[cfg(test)]\nmod i18n;";
  files["ui/src/i18n.rs"] = '#[test] fn keys() { let _ = std::fs::read_dir(".."); }\nfn folder() -> std::path::PathBuf { std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")) }';
  // Library code: `folder` here is not the test helper above, and the inline test module reads other.
  files["ui/src/panel.rs"] = 'pub fn folder() -> String { String::new() }\npub fn show() { let f = folder(); let _ = std::path::Path::new(&f).parent(); }\n'
    + '#[cfg(test)]\nmod tests {\n    #[test]\n    fn walks() { let _ = std::fs::read_dir("../other/src"); }\n}\n#[test]\nfn loose() { let _ = std::fs::read_dir("../other/src"); }\n'
    // A test module embeds documentation (ui-egui unsaved.rs embeds docs/mcp.md).
    + '#[cfg(test)]\nmod embeds {\n    #[test]\n    fn guide() { let _ = include_str!("../../docs/guide.md"); }\n}\n'
    // `rows` calls a function starting at the crate but returns a list, not a path (ui-egui find_links.rs).
    + 'fn home() -> std::path::PathBuf { std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")) }\n'
    + 'pub fn rows() -> Vec<String> { let _ = home(); Vec::new() }\npub fn list() { let r = rows(); let _ = std::path::Path::new(&r[0]).parent(); }\n'
    // Test-only fields, ending at a comma or at the closing brace (VectorCraft ui-egui app.rs, menus/model.rs).
    + 'pub struct Panel { #[cfg(test)]\n    pub hits: u8,\n    pub name: u8, #[cfg(test)] pub last: u8 }\npub fn make() -> Panel { Panel { #[cfg(test)] hits: 0, name: 0, #[cfg(test)] last: 0 } }\n';
  files["tool/src/lib.rs"] = 'pub fn value() { let _ = std::fs::read_dir("../ui/src"); }';
  files["tool/data.txt"] = "data";
  files["docs/guide.md"] = "# Guide";
  files["audit/src/lib.rs"] = 'pub fn value() { let _ = std::fs::read_to_string("../tool/data.txt"); }';
  const root = fixture(files);
  const packages = names.map(name => ({ id: name, name, manifest_path: join(root, name, "Cargo.toml"), dependencies: [], features: {}, targets: [
    { name, kind: ["lib"], src_path: join(root, name, "src/lib.rs"), test: true, doctest: true },
    { name: "api", kind: ["test"], src_path: join(root, name, "tests/api.rs"), test: true, doctest: false },
  ] }));
  const metadata = JSON.stringify({ packages, workspace_members: names, workspace_default_members: names, workspace_root: root,
    resolve: { nodes: names.map(id => ({ id, dependencies: id === "app" ? ["ui"] : [] })) } });
  t.mock.method(rustAdapter, "analyze", (context: AdapterContext) => analyzeRustMetadata(context, metadata));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    const affected = (path: string) => {
      const impact = new ImpactAnalyzer().analyze(delta(path), graph, graph.profile);
      assert.equal(impact.fallbackRequired, false, `${path}: ${impact.fallbackReasons}`);
      return impact.affectedTests.map(test => test.path).sort();
    };
    // ui's walk reaches only the unit-test target it is compiled into: not ui's integration tests, not app.
    assert.deepEqual(affected("other/src/lib.rs"), ["other/src/lib.rs", "other/tests/api.rs", "ui/src/lib.rs"]);
    // tool reads ui's files; audit reads tool's, none of which changed.
    assert.deepEqual(affected("ui/src/lib.rs"), ["app/src/lib.rs", "app/tests/api.rs", "tool/src/lib.rs", "tool/tests/api.rs", "ui/src/lib.rs", "ui/tests/api.rs"]);
    assert.deepEqual(affected("tool/src/lib.rs"), ["audit/src/lib.rs", "audit/tests/api.rs", "tool/src/lib.rs", "tool/tests/api.rs", "ui/src/lib.rs"]);
    // Documentation only a test module embeds selects only the test target compiling it.
    assert.deepEqual(affected("docs/guide.md"), ["ui/src/lib.rs"]);
    // A test-only file: its own target, and tool, which reads it; not what reads tool.
    assert.deepEqual(affected("ui/src/i18n.rs"), ["tool/src/lib.rs", "tool/tests/api.rs", "ui/src/lib.rs"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Rust invocation evidence accepts only reproducible plain commands", () => {
  const cases: Array<[Record<string, string>, boolean]> = [
    [{ "Cargo.toml": "[workspace]" }, false],
    [{ ".github/workflows/test.yml": workflow() }, true],
    [{ "package.json": JSON.stringify({ scripts: { test: "cargo test" } }) }, true],
    [{ "package.json": JSON.stringify({ scripts: { test: "cargo test", pretest: "setup" } }) }, false],
    ...["cargo test --features extra", "cargo test --workspace", "RUSTFLAGS=x cargo test", "cargo test && echo done", "just test"].map(run => [{ ".github/workflows/test.yml": workflow(run) }, false] as [Record<string, string>, boolean]),
    ...["env: { RUSTFLAGS: x }", "defaults: { run: { working-directory: app } }"].map(context => [{ ".github/workflows/test.yml": `${context}\n${workflow()}` }, false] as [Record<string, string>, boolean]),
    ...["env: { RUSTFLAGS: x }", "shell: bash", "working-directory: app"].map(context => [{ ".github/workflows/test.yml": `${workflow()}        ${context}\n` }, false] as [Record<string, string>, boolean]),
    [{ ".github/workflows/test.yml": workflow().replace("      - run:", "      - run: echo setup\n      - run:") }, false],
    ...["cargo nextest run", "cargo make test", "just test", "./scripts/test.sh", "npm test", "echo cleanup"].flatMap(run => [
      [{ ".github/workflows/test.yml": `${workflow()}      - run: ${run}\n` }, false] as [Record<string, string>, boolean],
      [{ ".github/workflows/test.yml": `${workflow()}  other:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n` }, false] as [Record<string, string>, boolean],
      [{ ".github/workflows/test.yml": workflow(), ".github/workflows/other.yml": workflow(run) }, false] as [Record<string, string>, boolean],
    ]),
    [{ ".github/workflows/test.yml": `${workflow()}  delegated:\n    uses: org/project/.github/workflows/tests.yml@main\n` }, false],
    ...["./.github/actions/tests", "org/setup@v1", "actions/download-artifact@v4"].flatMap(action => [
      [{ ".github/workflows/test.yml": workflow().replace("      - run:", `      - uses: ${action}\n      - run:`) }, false] as [Record<string, string>, boolean],
      [{ ".github/workflows/test.yml": `${workflow()}      - uses: ${action}\n` }, false] as [Record<string, string>, boolean],
    ]),
    [{ ".github/workflows/test.yml": workflow().replace("      - run:", "        with: { path: elsewhere }\n      - run:") }, false],
    // Ordinary CI around a plain `cargo test`: toolchain and cache actions, a matrix, neutral
    // environment, and lint/format/build steps or jobs that run no tests.
    [{ ".github/workflows/ci.yml": `name: CI
on: [push, pull_request]
env:
  CARGO_TERM_COLOR: always
  RUST_BACKTRACE: 1
jobs:
  test:
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, windows-latest]
        toolchain: [stable, beta]
    runs-on: \${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: dtolnay/rust-toolchain@master
        with: { toolchain: "\${{ matrix.toolchain }}", components: "clippy, rustfmt" }
      - uses: Swatinem/rust-cache@v2
      - run: cargo build --locked
      - run: cargo test
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions-rust-lang/setup-rust-toolchain@v1
      - run: rustup component add clippy
      - run: cargo fmt --all --check
      - run: cargo clippy --all-targets -- -D warnings
` }, true],
    ...["      - run: cargo clippy && cargo test\n", "        if: github.event_name == 'push'\n", "        continue-on-error: true\n", "        env: { CARGO_TERM_COLOR: always, RUSTDOCFLAGS: x }\n"].map(extra =>
      [{ ".github/workflows/test.yml": `${workflow()}${extra}` }, false] as [Record<string, string>, boolean]),
    [{ ".github/workflows/test.yml": `${workflow()}    if: github.ref == 'refs/heads/main'\n` }, false],
    [{ ".github/workflows/test.yml": `${workflow()}    container: rust:latest\n` }, false],
    ...[
      { lint: "cargo test", test: "just test" },
      { lint: "cargo test" },
      { test: "cargo test", posttest: "./scripts/test.sh" },
      { test: "cargo test", "test:integration": "cargo nextest run" },
      { test: "cargo test", other: "./scripts/test.sh" },
    ].map(scripts => [{ "package.json": JSON.stringify({ scripts }), ".github/workflows/test.yml": workflow() }, false] as [Record<string, string>, boolean]),

  ];
  for (const [files, expected] of cases) {
    const root = fixture(files);
    try { assert.equal(rustTestInvocation(root, Object.keys(files)), expected ? "cargo test" : undefined, JSON.stringify(files)); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("Rust CI evidence accepts rustup chains, literal matrix toolchains and equivalent workspace flags", () => {
  const ci = (setup: string, run = "cargo test") => workflow(run).replace("      - run:", `      - run: ${setup}\n      - run:`)
    .replace("    runs-on: ubuntu-latest", '    strategy:\n      matrix:\n        channel: [stable, beta, nightly, "1.85.0"]\n    runs-on: ubuntu-latest');
  const cases: Array<[string, boolean]> = [
    [ci("rustup default stable && rustup update --no-self-update"), true],
    [ci("rustup default ${{ matrix.channel }} && rustup update --no-self-update"), true],
    [ci("rustup default ${{ matrix.channel }}").replace('channel: [stable, beta, nightly, "1.85.0"]', 'channel: ["stable; cargo test --features=extra"]'), false],
    [ci("rustup default ${{ matrix.channel }}").replace('channel: [stable, beta, nightly, "1.85.0"]', 'channel: [stable]\n        include:\n          - channel: "nightly && cargo test --features=extra"'), false],
    [ci("rustup default ${{ matrix.missing }}"), false],
    [ci("rustup default ${{ inputs.toolchain }}"), false],
    [ci("rustup default stable && cargo test --features extra"), false],
    [ci("rustup default stable; rustup update"), false],
    [ci("rustup default $(./toolchain.sh)"), false],
    ["env: { RUSTFLAGS: '-Dwarnings', RUSTDOCFLAGS: '-D warnings', CARGO_TERM_VERBOSE: true }\n" + workflow(), true],
    ["env: { RUSTFLAGS: '-Dwarnings --cfg=extra' }\n" + workflow(), false],
    ["env: { RUSTDOCFLAGS: '--cfg=extra' }\n" + workflow(), false],
  ];
  for (const [contents, expected] of cases) {
    const root = fixture({ ".github/workflows/ci.yml": contents });
    try { assert.equal(rustTestInvocation(root, [".github/workflows/ci.yml"]), expected ? "cargo test" : undefined, contents); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
  for (const flag of ["--workspace", "--all"]) {
    const root = fixture({ ".github/workflows/ci.yml": workflow(`cargo test ${flag}`) });
    try {
      assert.equal(rustTestInvocation(root, [".github/workflows/ci.yml"]), undefined);
      assert.equal(rustTestInvocation(root, [".github/workflows/ci.yml"], { allMembersTested: false }), undefined);
      assert.equal(rustTestInvocation(root, [".github/workflows/ci.yml"], { allMembersTested: true }), "cargo test");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("registered Rust graph propagates crate roots and manifests and fails closed on unmodeled changes", async t => {
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers=["core", "app", "other"]\n', ".github/workflows/test.yml": workflow() };
  for (const name of ["core", "app", "other"]) {
    files[`${name}/Cargo.toml`] = `[package]\nname="${name}"\nversion="0.1.0"\n`;
    files[`${name}/src/lib.rs`] = "pub fn value() {}";
    files[`${name}/src/helper.rs`] = "";
    files[`${name}/tests/api.rs`] = "#[test] fn api() {}";
  }
  files["core/src/lib.rs"] += ' const TEXT: &str = include_str!("../data.txt"); const ICON: &[u8] = include_bytes!("../../assets/icons/save.svg");';
  files["core/data.txt"] = "fixture";
  // A shared asset outside every crate, embedded by `core` (Storytold's assets/icons, #412).
  files["assets/icons/save.svg"] = "<svg/>";
  const root = fixture(files);
  const packages = ["core", "app", "other"].map(name => ({ id: name, name, manifest_path: join(root, name, "Cargo.toml"), dependencies: [], features: {}, targets: [
    { name, kind: ["lib"], src_path: join(root, name, "src/lib.rs"), test: true, doctest: true },
    { name: "api", kind: ["test"], src_path: join(root, name, "tests/api.rs"), test: true, doctest: false },
  ] }));
  const metadata = JSON.stringify({ packages, workspace_members: packages.map(p => p.id), workspace_default_members: packages.map(p => p.id), workspace_root: root, resolve: { nodes: packages.map(p => ({ id: p.id, dependencies: p.id === "app" ? ["core"] : [] })) } });
  t.mock.method(rustAdapter, "analyze", (context: AdapterContext) => analyzeRustMetadata(context, metadata));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    assert.equal(classifyRepositoryProject(root).capable, true);
    assert.deepEqual(graph.profile.goTestPackages, {});
    const restored = hydrateDependencyGraph(JSON.parse(JSON.stringify(graph.graph)), root, graph.profile.testPatterns);
    assert.deepEqual(restored.nodes.filter(n => n.isTest).map(n => n.path), graph.graph.nodes.filter(n => n.isTest).map(n => n.path));
    assert.equal(graph.profile.rustTestInvocation, "cargo test");
    assert.equal(graph.profile.rustTestPackages?.["core/src/lib.rs"], "core");
    for (const path of ["core/src/lib.rs", "core/src/helper.rs", "core/Cargo.toml", "core/data.txt", "assets/icons/save.svg"]) {
      const impact = new ImpactAnalyzer().analyze(delta(path), graph, graph.profile);
      assert.equal(impact.fallbackRequired, false, `${path}: ${impact.fallbackReasons}`);
      assert.deepEqual(impact.affectedTests.map(test => test.path).sort(), ["app/src/lib.rs", "app/tests/api.rs", "core/src/lib.rs", "core/tests/api.rs"]);
    }
    const independent = new ImpactAnalyzer().analyze(delta("other/src/lib.rs"), graph, graph.profile);
    assert.deepEqual(independent.affectedTests.map(test => test.path).sort(), ["other/src/lib.rs", "other/tests/api.rs"]);
    // Documentation follows the shared classification: no tests, no fallback.
    for (const path of ["README.md", "docs/guide.md", "core/CHANGELOG.md"]) {
      const docs = new ImpactAnalyzer().analyze(delta(path), graph, graph.profile);
      assert.equal(docs.fallbackRequired, false, `${path}: ${docs.fallbackReasons}`);
      assert.deepEqual(docs.affectedTests, []);
    }
    for (const change of [delta("Cargo.toml"), delta("Cargo.lock"), delta("app/Cargo.lock"), delta(".github/workflows/test.yml"), delta("data.bin", { changeType: "deleted" }), delta("core/src/lib.rs", { changeType: "renamed", oldPath: "old.rs" }), delta("target/generated.rs")]) {
      const impact = new ImpactAnalyzer().analyze(change, graph, graph.profile);
      assert.equal(impact.fallbackRequired, true, change.files[0]?.path);
      assert.ok(impact.fallbackReasons.some(reason => reason.startsWith("Rust runtime inputs")));
    }
    writeFileSync(join(root, "foreign.js"), "export const value = 1;");
    const mixed = await buildDependencyGraph({ repoPath: root });
    assert.ok(mixed.adapterBlockers?.some(reason => reason.includes("Mixed Rust")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("helper scripts and native sources in a Cargo-only workspace are confined to their crate", async t => {
  // A generator script inside a crate (servo/rust-url's data-url/src/make_base64_decode_table.py) and a
  // top-level tool script used to make every Rust change fall back.
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers=["core", "app", "other", "solo"]\n', ".github/workflows/test.yml": workflow(),
    "core/src/make_table.py": "print('table')\n", "other/native/shim.c": "int shim(void) { return 1; }\n", "tools/release.py": "print('release')\n" };
  for (const name of ["core", "app", "other", "solo"]) {
    files[`${name}/Cargo.toml`] = `[package]\nname="${name}"\nversion="0.1.0"\n`;
    files[`${name}/src/lib.rs`] = "pub fn value() {}";
  }
  const root = fixture(files);
  const packages = ["core", "app", "other", "solo"].map(name => ({ id: name, name, manifest_path: join(root, name, "Cargo.toml"), dependencies: [], features: {}, targets: [
    { name, kind: ["lib"], src_path: join(root, name, "src/lib.rs"), test: true, doctest: true },
  ] }));
  const metadata = JSON.stringify({ packages, workspace_members: packages.map(p => p.id), workspace_default_members: packages.map(p => p.id), workspace_root: root, resolve: { nodes: packages.map(p => ({ id: p.id, dependencies: p.id === "app" ? ["core"] : [] })) } });
  t.mock.method(rustAdapter, "analyze", (context: AdapterContext) => analyzeRustMetadata(context, metadata));
  const mixed = "Mixed Rust/language repositories require explicit cross-language dependencies; full validation required";
  const unmodeled = "Unmodeled languages alongside an adapter require full validation";
  try {
    let graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    assert.deepEqual(graph.scopedAdapterBlockers, [
      { reason: mixed, directories: ["core", "other", "tools"], reach: "dependents" },
      { reason: unmodeled, directories: ["core", "tools"], reach: "dependents" },
    ]);
    // solo reaches no crate that owns a script.
    const narrowed = new ImpactAnalyzer().analyze(delta("solo/src/lib.rs"), graph, graph.profile);
    assert.equal(narrowed.fallbackRequired, false, String(narrowed.fallbackReasons));
    assert.deepEqual(narrowed.affectedTests.map(test => test.path), ["solo/src/lib.rs"]);
    // A change inside a crate owning a script, or to the script itself, keeps the full suite. A crate that
    // only depends on one (app depends on core) does not reach the script (#415, Storytold).
    for (const path of ["core/src/lib.rs", "other/src/lib.rs", "core/src/make_table.py", "other/native/shim.c", "tools/release.py"]) {
      assert.equal(new ImpactAnalyzer().analyze(delta(path), graph, graph.profile).fallbackRequired, true, path);
    }
    assert.equal(new ImpactAnalyzer().analyze(delta("app/src/lib.rs"), graph, graph.profile).fallbackRequired, false);
    // Rust that runs programs, even one naming a script, leaves every script confined to its folder (#415,
    // Storytold): changing the script keeps the full suite, and the crate running it is selected through
    // the graph when it changes.
    for (const runner of ['#[test] fn gen() { std::process::Command::new("python3").arg("../tools/release.py").status().unwrap(); }',
      'pub fn open(cmd: &str) { std::process::Command::new("sh").arg("-c").arg(cmd).status().unwrap(); std::process::Command::new(cmd); }']) {
      writeFileSync(join(root, "solo/src/lib.rs"), runner);
      graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers, [], runner);
      assert.deepEqual(graph.scopedAdapterBlockers?.find(item => item.reason === mixed)?.directories, ["core", "other", "tools"], runner);
      const solo = new ImpactAnalyzer().analyze(delta("solo/src/lib.rs"), graph, graph.profile);
      assert.equal(solo.fallbackRequired, false, runner);
      assert.ok(new ImpactAnalyzer().analyze(delta("tools/release.py"), graph, graph.profile).fallbackRequired, runner);
    }
    // A Rust change that only depends on a file in a script's folder (an `include_str!` asset beside the
    // script) does not reach the script (#415, Storytold); changing that asset does.
    writeFileSync(join(root, "tools/notes.txt"), "notes\n");
    writeFileSync(join(root, "solo/src/lib.rs"), 'pub const NOTES: &str = include_str!("../../tools/notes.txt");');
    graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.scopedAdapterBlockers?.map(item => item.reach), ["dependents", "dependents"]);
    assert.equal(new ImpactAnalyzer().analyze(delta("solo/src/lib.rs"), graph, graph.profile).fallbackRequired, false);
    assert.ok(new ImpactAnalyzer().analyze(delta("tools/notes.txt"), graph, graph.profile).fallbackRequired);
    rmSync(join(root, "tools/notes.txt"));
    writeFileSync(join(root, "solo/src/lib.rs"), "pub fn value() {}");
    // A file named like a pytest test is confined like any script (#415, Storytold).
    mkdirSync(join(root, "core/tests"), { recursive: true });
    writeFileSync(join(root, "core/tests/test_table.py"), "");
    graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    assert.ok(new ImpactAnalyzer().analyze(delta("core/tests/test_table.py"), graph, graph.profile).fallbackRequired);
    assert.equal(new ImpactAnalyzer().analyze(delta("solo/src/lib.rs"), graph, graph.profile).fallbackRequired, false);
    rmSync(join(root, "core/tests/test_table.py"));
    // JavaScript and files at the root stay repository-wide.
    for (const extra of ["other/web/index.js", "setup.c"]) {
      mkdirSync(dirname(join(root, extra)), { recursive: true });
      writeFileSync(join(root, extra), "");
      graph = await buildDependencyGraph({ repoPath: root });
      assert.ok(graph.adapterBlockers?.includes(mixed), extra);
      rmSync(join(root, extra));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a file outside every Cargo package selects the sources naming it, and none when nothing names it (#463)", async t => {
  // PhotoCraft: a change to packaging/nightly-archive-tests.py and packaging/web/package.sh ran the full suite.
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers=["core", "app", "solo"]\nexclude=["fixtures/crate"]\n', ".github/workflows/test.yml": workflow(),
    "packaging/web/package.sh": "trunk build\n", "packaging/nightly-archive-tests.py": "print('ok')\n", "packaging/linux/flatpak/app.yml": "id: app\n",
    "packaging/notes.txt": "", "packaging/web/README.md": "# Web", ".github/scripts/ci.py": "", "fixtures/crate/Cargo.toml": '[package]\nname="fixture"\nversion="0.1.0"\n', "fixtures/crate/data.txt": "" };
  for (const name of ["core", "app", "solo"]) {
    files[`${name}/Cargo.toml`] = `[package]\nname="${name}"\nversion="0.1.0"\n`;
    files[`${name}/src/lib.rs`] = "pub fn value() {}";
  }
  // Prose and comments name nothing; a literal directory or a joined file name does.
  files["core/src/lib.rs"] = '// packaging/web/package.sh builds the web app\npub fn hint() { eprintln!("run packaging/web/package.sh first"); }\n#[test] fn script() { let _ = std::path::Path::new("packaging/web").join("package.sh"); }';
  files["solo/src/lib.rs"] = '#[test] fn flatpak() { let _ = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../packaging/linux/flatpak").join("app.yml")); }';
  const root = fixture(files);
  const repositoryFiles = new Set(Object.keys(files));
  const packages = ["core", "app", "solo"].map(name => ({ id: name, name, version: "0.1.0", manifest_path: join(root, name, "Cargo.toml"), dependencies: [], features: {}, targets: [
    { name, kind: ["lib"], src_path: join(root, name, "src/lib.rs"), test: true, doctest: true },
  ] }));
  const metadata = JSON.stringify({ packages, workspace_members: packages.map(p => p.id), workspace_default_members: packages.map(p => p.id), workspace_root: root, resolve: { nodes: packages.map(p => ({ id: p.id, dependencies: p.id === "app" ? ["core"] : [] })) } });
  t.mock.method(rustAdapter, "analyze", (context: AdapterContext) => analyzeRustMetadata(context, metadata));
  try {
    let graph = await buildDependencyGraph({ repoPath: root });
    const analyze = (change: GitDelta) => new ImpactAnalyzer().analyze(change, graph, graph.profile, { repositoryFiles });
    const selects = (path: string) => {
      const impact = analyze(delta(path));
      assert.equal(impact.fallbackRequired, false, `${path}: ${impact.fallbackReasons}`);
      return impact.affectedTests.map(test => test.path).sort();
    };
    assert.deepEqual(graph.profile.rustManifestDirectories, ["app", "core", "fixtures/crate", "solo"]);
    // No source names it: Cargo never builds or runs it, so no Rust test and no full suite.
    assert.deepEqual(selects("packaging/nightly-archive-tests.py"), []);
    assert.deepEqual(selects("packaging/notes.txt"), []);
    // A joined file name selects the crate naming it and its dependents; a named directory, what lies below it.
    assert.deepEqual(selects("packaging/web/package.sh"), ["app/src/lib.rs", "core/src/lib.rs"]);
    assert.deepEqual(selects("packaging/linux/flatpak/app.yml"), ["solo/src/lib.rs"]);
    // A bare top-level folder name (`root.join("packaging").join(name)`) may reach any file below it.
    writeFileSync(join(root, "app/src/lib.rs"), '#[test] fn any() { let _ = std::path::Path::new("packaging"); }');
    graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(selects("packaging/notes.txt"), ["app/src/lib.rs"]);
    writeFileSync(join(root, "app/src/lib.rs"), "pub fn value() {}");
    graph = await buildDependencyGraph({ repoPath: root });
    // Row 02's shape: both scripts and a README beside one in one change.
    const both = analyze({ ...delta("packaging/nightly-archive-tests.py"), files: ["packaging/nightly-archive-tests.py", "packaging/web/package.sh", "packaging/web/README.md"].map(path => ({ path, changeType: "modified" as const })) });
    assert.equal(both.fallbackRequired, false, String(both.fallbackReasons));
    // Deleted files (their readers are gone at HEAD), hidden directories (CI and Cargo configuration),
    // files inside any Cargo package (a non-member fixture crate too) and an analysis without the HEAD
    // inventory keep the full suite.
    assert.ok(analyze(delta("packaging/nightly-archive-tests.py", { changeType: "deleted" })).fallbackRequired);
    assert.ok(analyze(delta(".github/scripts/ci.py")).fallbackRequired);
    assert.ok(analyze(delta("fixtures/crate/data.txt")).fallbackRequired);
    assert.ok(new ImpactAnalyzer().analyze(delta("packaging/nightly-archive-tests.py"), graph, graph.profile).fallbackRequired);
    // A build script that declares no inputs may read any file: every such change keeps the full suite.
    writeFileSync(join(root, "solo/build.rs"), "fn main() {}");
    packages[2]!.targets.push({ name: "build-script-build", kind: ["custom-build"], src_path: join(root, "solo/build.rs"), test: false, doctest: false });
    const withBuild = JSON.stringify({ ...JSON.parse(metadata), packages });
    t.mock.method(rustAdapter, "analyze", (context: AdapterContext) => analyzeRustMetadata(context, withBuild));
    graph = await buildDependencyGraph({ repoPath: root });
    assert.ok(graph.profile.rustDocumentationReaders?.length);
    assert.ok(new ImpactAnalyzer().analyze(delta("packaging/nightly-archive-tests.py"), graph, graph.profile, { repositoryFiles: new Set([...repositoryFiles, "solo/build.rs"]) }).fallbackRequired);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a modelled Cargo.lock or pin-only Cargo.toml change selects the crates whose dependencies moved (#445)", async t => {
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers=["core", "app", "other", "xtask"]\n', "Cargo.lock": "", ".github/workflows/test.yml": workflow() };
  for (const name of ["core", "app", "other", "xtask"]) {
    files[`${name}/Cargo.toml`] = `[package]\nname="${name}"\nversion="0.1.0"\n`;
    files[`${name}/src/lib.rs`] = "pub fn value() {}";
  }
  // A pin check reading the lockfile as data.
  files["xtask/src/lib.rs"] = '#[test] fn pins() { let _ = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("Cargo.lock")); }';
  const root = fixture(files);
  const packages = ["core", "app", "other", "xtask"].map(name => ({ id: name, name, version: "0.1.0", manifest_path: join(root, name, "Cargo.toml"), dependencies: [], features: {}, targets: [
    { name, kind: ["lib"], src_path: join(root, name, "src/lib.rs"), test: true, doctest: true },
  ] }));
  const metadata = JSON.stringify({ packages, workspace_members: packages.map(p => p.id), workspace_default_members: packages.map(p => p.id), workspace_root: root, resolve: { nodes: packages.map(p => ({ id: p.id, dependencies: p.id === "app" ? ["core"] : [] })) } });
  t.mock.method(rustAdapter, "analyze", (context: AdapterContext) => analyzeRustMetadata(context, metadata));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.profile.rustLockPackages, { "app 0.1.0": "app/Cargo.toml", "core 0.1.0": "core/Cargo.toml", "other 0.1.0": "other/Cargo.toml", "xtask 0.1.0": "xtask/Cargo.toml" });
    assert.deepEqual(graph.profile.rustRootFileReaders?.["Cargo.lock"], ["xtask/src/lib.rs"]);
    const change = (paths: string[], analysis: Partial<GitDelta["analysis"]>) => {
      const base = delta(paths[0]!);
      return new ImpactAnalyzer().analyze({ ...base, files: paths.map(path => ({ path, changeType: "modified" as const })), analysis: { ...base.analysis, ...analysis } }, graph, graph.profile);
    };
    const tests = (impact: ReturnType<typeof change>) => { assert.equal(impact.fallbackRequired, false, String(impact.fallbackReasons)); return impact.affectedTests.map(test => test.path).sort(); };
    // core's dependencies moved: core, its dependent app, and the lockfile reader.
    assert.deepEqual(tests(change(["Cargo.lock"], { cargoLockChangedPackages: ["core 0.1.0"] })), ["app/src/lib.rs", "core/src/lib.rs", "xtask/src/lib.rs"]);
    assert.deepEqual(tests(change(["Cargo.lock"], { cargoLockChangedPackages: [] })), ["xtask/src/lib.rs"]);
    assert.deepEqual(tests(change(["Cargo.toml", "Cargo.lock"], { cargoLockChangedPackages: ["other 0.1.0"], cargoManifestPinsOnly: true })), ["other/src/lib.rs", "xtask/src/lib.rs"]);
    // Not modelled (no analysis, an unknown package, a root Cargo.toml beyond pins): the full suite.
    assert.ok(change(["Cargo.lock"], {}).fallbackRequired);
    assert.ok(change(["Cargo.lock"], { cargoLockChangedPackages: ["fixture 0.1.0"] }).fallbackRequired);
    assert.ok(change(["Cargo.toml", "Cargo.lock"], { cargoLockChangedPackages: ["other 0.1.0"] }).fallbackRequired);
    assert.ok(change(["app/Cargo.lock"], { cargoLockChangedPackages: [] }).fallbackRequired);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("documentation Rust code may read selects only the crates that read it, and excluded fixture crates are confined", async t => {
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers=["core", "app"]\nexclude=["tests/fixtures"]\n', ".github/workflows/test.yml": workflow(),
    "tests/fixtures/sample/Cargo.toml": '[package]\nname="sample"\nversion="0.1.0"\n', "tests/fixtures/sample/src/lib.rs": "pub fn sample() {}", "README.md": "# Readme", "docs/guide.md": "# Guide" };
  for (const name of ["core", "app"]) {
    files[`${name}/Cargo.toml`] = `[package]\nname="${name}"\nversion="0.1.0"\n`;
    files[`${name}/src/lib.rs`] = "pub fn value() {}";
  }
  const root = fixture(files);
  const packages = ["core", "app"].map(name => ({ id: name, name, manifest_path: join(root, name, "Cargo.toml"), dependencies: [], features: {}, targets: [
    { name, kind: ["lib"], src_path: join(root, name, "src/lib.rs"), test: true, doctest: true },
  ] }));
  const metadata = (extra: object[] = []) => JSON.stringify({ packages: [...packages, ...extra], workspace_members: packages.map(p => p.id), workspace_default_members: packages.map(p => p.id),
    workspace_root: root, resolve: { nodes: [...packages, ...extra].map(p => ({ id: (p as { id: string }).id, dependencies: [] })) } });
  let output = metadata();
  t.mock.method(rustAdapter, "analyze", (context: AdapterContext) => analyzeRustMetadata(context, output));
  try {
    let graph = await buildDependencyGraph({ repoPath: root });
    // No member depends on the excluded fixture crate, so it no longer blocks the repository.
    assert.deepEqual(graph.adapterBlockers, []);
    assert.equal(new ImpactAnalyzer().analyze(delta("core/src/lib.rs"), graph, graph.profile).fallbackRequired, false);
    const fixtureChange = new ImpactAnalyzer().analyze(delta("tests/fixtures/sample/src/lib.rs"), graph, graph.profile);
    assert.equal(fixtureChange.fallbackRequired, true);
    assert.equal(new ImpactAnalyzer().analyze(delta("README.md"), graph, graph.profile).fallbackRequired, false);
    // A test that names README.md may read it at run time: a README change selects that crate's tests,
    // not the whole suite and not the crates that never name it.
    const affectedBy = (path: string) => {
      const impact = new ImpactAnalyzer().analyze(delta(path), graph, graph.profile);
      assert.equal(impact.fallbackRequired, false, `${path}: ${impact.fallbackReasons}`);
      return impact.affectedTests.map(test => test.path).sort();
    };
    writeFileSync(join(root, "app/src/lib.rs"), '#[test] fn readme() { assert!(std::fs::read_to_string("../README.md").is_ok()); }');
    graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.profile.rustDocumentationReaders, []);
    assert.deepEqual(affectedBy("README.md"), ["app/src/lib.rs"]);
    // Another document it does not name is not read by it.
    assert.deepEqual(affectedBy("docs/guide.md"), []);
    // Paths that reach docs relative to the crate, or walk up and match the Markdown extension (review on #94):
    // any documentation file may be read, but only by this crate's tests.
    for (const body of ['let _ = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../docs");',
      'let _ = concat!(env!("CARGO_MANIFEST_DIR"), "/../docs");',
      'let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap(); for e in std::fs::read_dir(root).unwrap() { let p = e.unwrap().path(); if p.extension().map_or(false, |x| x == "md") { let _ = p; } }']) {
      writeFileSync(join(root, "app/src/lib.rs"), `#[test] fn docs() { ${body} }`);
      graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(affectedBy("docs/guide.md"), ["app/src/lib.rs"], body);
    }
    // An AsciiDoc file is found the same way: by name, or by its bare extension.
    writeFileSync(join(root, "GUIDE.adoc"), "= Guide");
    for (const body of ['let _ = std::fs::read_to_string("../GUIDE.adoc");', 'let p = std::path::Path::new("x"); let _ = p.extension().map_or(false, |x| x == "adoc");']) {
      writeFileSync(join(root, "app/src/lib.rs"), `#[test] fn docs() { ${body} }`);
      graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(affectedBy("GUIDE.adoc"), ["app/src/lib.rs"], body);
    }
    // Ordinary strings that merely contain "doc" or "md" are not documentation paths, and neither are
    // virtual file paths under an absolute /docs directory (Storytold: 62 sources named docs this way).
    writeFileSync(join(root, "app/src/lib.rs"), '#[test] fn names() { assert_eq!("cmd", "cmd"); let _ = "doctor/visit"; let _ = "doc"; let _ = "/docs/first.vectorcraft"; let _ = "/run/user/1000/doc/a1b2"; }');
    graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.profile.rustDocumentationReaders, []);
    assert.deepEqual(affectedBy("docs/guide.md"), []);
    assert.deepEqual(affectedBy("README.md"), []);
    // A member that path-depends on the fixture inside the repository: the fixture stays an
    // unmodelled boundary (its changes keep the full suite) and other changes still narrow.
    const sample = (manifest: string) => [{ id: "sample", name: "sample", manifest_path: manifest, dependencies: [], features: {},
      targets: [{ name: "sample", kind: ["lib"], src_path: join(dirname(manifest), "src/lib.rs"), test: true, doctest: true }] }];
    output = metadata(sample(join(root, "tests/fixtures/sample/Cargo.toml")));
    graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    assert.equal(new ImpactAnalyzer().analyze(delta("core/src/lib.rs"), graph, graph.profile).fallbackRequired, false);
    assert.equal(new ImpactAnalyzer().analyze(delta("tests/fixtures/sample/src/lib.rs"), graph, graph.profile).fallbackRequired, true);
    // One outside the repository can change without the diff showing it: repository-wide fallback.
    output = metadata(sample(join(dirname(root), "outside-sample/Cargo.toml")));
    graph = await buildDependencyGraph({ repoPath: root });
    assert.ok(graph.adapterBlockers?.some(reason => reason.startsWith("Cargo manifests outside workspace membership")));
    assert.ok(graph.adapterBlockers?.some(reason => reason.startsWith("Local Cargo path dependencies outside the workspace")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a change compiled only into test targets selects those targets, not the crates depending on its crate", async t => {
  // Storytold (2026-12-07): crates/ui-egui/src/canvas/tests.rs, a #[cfg(test)] module, selected 101 of 103
  // test files because every file stood for its whole crate.
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers=["core", "app", "tool"]\n', ".github/workflows/test.yml": workflow(),
    "core/Cargo.toml": '[package]\nname="core"\nversion="0.1.0"\n',
    "core/src/lib.rs": "pub mod util;\n#[cfg(test)]\nmod tests;\n",
    "core/src/util.rs": "pub fn value() -> u8 { 1 }\n#[cfg(test)] pub(crate) mod helpers;\n",
    "core/src/util/helpers.rs": "pub fn two() -> u8 { 2 }\n",
    "core/src/tests.rs": "mod nested;\n#[test] fn one() { assert_eq!(crate::util::value(), 1); }\n",
    "core/src/tests/nested.rs": "#[test] fn two() {}\n",
    "core/tests/it/main.rs": "mod common;\n#[test] fn it() { core::util::value(); }\n",
    "core/tests/it/common.rs": "pub fn setup() {}\n", "core/src/extra_tests.rs": "", "core/src/deeper.rs": "",
    "app/Cargo.toml": '[package]\nname="app"\nversion="0.1.0"\n', "app/src/lib.rs": "pub fn run() -> u8 { core::util::value() }\n",
    "tool/Cargo.toml": '[package]\nname="tool"\nversion="0.1.0"\n', "tool/src/lib.rs": "pub fn none() {}\n" };
  const root = fixture(files);
  const target = (name: string, kind: string, src: string) => ({ name, kind: [kind], src_path: join(root, src), test: true, doctest: kind === "lib" });
  const packages = [
    { id: "core", name: "core", manifest_path: join(root, "core/Cargo.toml"), dependencies: [], features: {}, targets: [target("core", "lib", "core/src/lib.rs"), target("it", "test", "core/tests/it/main.rs")] },
    { id: "app", name: "app", manifest_path: join(root, "app/Cargo.toml"), dependencies: [], features: {}, targets: [target("app", "lib", "app/src/lib.rs")] },
    { id: "tool", name: "tool", manifest_path: join(root, "tool/Cargo.toml"), dependencies: [], features: {}, targets: [target("tool", "lib", "tool/src/lib.rs")] },
  ];
  const metadata = (extra: Record<string, string[]> = {}) => JSON.stringify({ packages, workspace_members: packages.map(p => p.id), workspace_default_members: packages.map(p => p.id), workspace_root: root,
    resolve: { nodes: packages.map(p => ({ id: p.id, dependencies: p.id === "app" ? ["core"] : extra[p.id] ?? [] })) } });
  let current = metadata();
  t.mock.method(rustAdapter, "analyze", (context: AdapterContext) => analyzeRustMetadata(context, current));
  const selected = (graph: Awaited<ReturnType<typeof buildDependencyGraph>>, path: string) => {
    const impact = new ImpactAnalyzer().analyze(delta(path), graph, graph.profile);
    assert.equal(impact.fallbackRequired, false, `${path}: ${impact.fallbackReasons}`);
    return impact.affectedTests.map(test => test.path).sort();
  };
  try {
    let graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.profile.rustTestOnlyFiles, {
      "core/src/tests.rs": { tests: ["core/src/lib.rs"], readers: [] },
      "core/src/tests/nested.rs": { tests: ["core/src/lib.rs"], readers: [] },
      "core/src/util/helpers.rs": { tests: ["core/src/lib.rs"], readers: [] },
      "core/tests/it/common.rs": { tests: ["core/tests/it/main.rs"], readers: [] },
      "core/tests/it/main.rs": { tests: ["core/tests/it/main.rs"], readers: [] },
    });
    for (const path of ["core/src/tests.rs", "core/src/tests/nested.rs", "core/src/util/helpers.rs"]) assert.deepEqual(selected(graph, path), ["core/src/lib.rs"], path);
    assert.deepEqual(selected(graph, "core/tests/it/common.rs"), ["core/tests/it/main.rs"]);
    // Code the library builds still reaches the crates depending on it.
    assert.deepEqual(selected(graph, "core/src/util.rs"), ["app/src/lib.rs", "core/src/lib.rs", "core/tests/it/main.rs"]);
    // A crate that can read core's files without depending on it (a path literal) still sees the change.
    writeFileSync(join(root, "tool/src/lib.rs"), 'pub fn scan() -> String { std::fs::read_to_string("../core/src/tests.rs").unwrap() }\n');
    graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.profile.rustTestOnlyFiles?.["core/src/tests.rs"]?.readers, ["tool/Cargo.toml"]);
    assert.deepEqual(selected(graph, "core/src/tests.rs"), ["core/src/lib.rs", "tool/src/lib.rs"]);
    writeFileSync(join(root, "tool/src/lib.rs"), "pub fn none() {}\n");
    // A module tree the walk cannot follow leaves the whole package out.
    writeFileSync(join(root, "core/src/lib.rs"), 'pub mod util;\n#[cfg(test)]\nmod tests;\n#[cfg_attr(unix, path = "util/helpers.rs")] mod again;\n');
    graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(Object.keys(graph.profile.rustTestOnlyFiles ?? {}).filter(path => path.startsWith("core/src")), []);
    // A literal #[path] is followed (Storytold: `#[cfg(test)] #[path = "tests_three_d.rs"] mod tests;`), and the
    // loaded file's own modules resolve beside it. Reached from library code as well, it is not test-only.
    writeFileSync(join(root, "core/src/lib.rs"), 'pub mod util;\n#[cfg(test)]\nmod tests;\n#[cfg(test)]\n#[path = "extra_tests.rs"]\nmod extra;\n');
    writeFileSync(join(root, "core/src/extra_tests.rs"), "mod deeper;\n#[test] fn extra() {}\n");
    writeFileSync(join(root, "core/src/deeper.rs"), "pub fn d() {}\n");
    graph = await buildDependencyGraph({ repoPath: root });
    for (const path of ["core/src/extra_tests.rs", "core/src/deeper.rs", "core/src/tests.rs"]) {
      assert.deepEqual(graph.profile.rustTestOnlyFiles?.[path], { tests: ["core/src/lib.rs"], readers: [] }, path);
    }
    writeFileSync(join(root, "core/src/lib.rs"), 'pub mod util;\n#[cfg(test)]\nmod tests;\n#[cfg(test)]\n#[path = "extra_tests.rs"]\nmod extra;\n#[path = "deeper.rs"]\npub mod shared;\n');
    graph = await buildDependencyGraph({ repoPath: root });
    assert.equal(graph.profile.rustTestOnlyFiles?.["core/src/deeper.rs"], undefined);
    assert.ok(graph.profile.rustTestOnlyFiles?.["core/src/extra_tests.rs"]);
    // A module reached both ways is not test-only.
    writeFileSync(join(root, "core/src/lib.rs"), "pub mod util;\n#[cfg(test)]\nmod tests;\n");
    writeFileSync(join(root, "core/src/util.rs"), "pub fn value() -> u8 { 1 }\npub mod helpers;\n");
    graph = await buildDependencyGraph({ repoPath: root });
    assert.equal(graph.profile.rustTestOnlyFiles?.["core/src/util/helpers.rs"], undefined);
    assert.ok(graph.profile.rustTestOnlyFiles?.["core/src/tests.rs"]);
    // A file-level #![cfg(test)] counts as well.
    writeFileSync(join(root, "core/src/util/helpers.rs"), "#![cfg(test)]\npub fn two() -> u8 { 2 }\n");
    graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.profile.rustTestOnlyFiles?.["core/src/util/helpers.rs"], { tests: ["core/src/lib.rs"], readers: [] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a repository testing through its own wrapper gets the Rust selection in the plan, not a command (#412)", async t => {
  // Storytold runs `cargo xtask ci`: DiffCI cannot reproduce that invocation, so it emits no command,
  // but the plan still says which packages and targets the change reaches, for the wrapper to run.
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers=["cli", "other"]\n', ".github/workflows/test.yml": workflow("cargo xtask ci") };
  for (const name of ["cli", "other"]) {
    files[`${name}/Cargo.toml`] = `[package]\nname="${name}"\nversion="0.1.0"\n`;
    files[`${name}/src/lib.rs`] = "pub fn value() {}";
    files[`${name}/tests/api.rs`] = "#[test] fn api() {}";
  }
  files["docs/notes.md"] = "# Notes\n";
  const root = fixture(files);
  const packages = ["cli", "other"].map(name => ({ id: name, name, manifest_path: join(root, name, "Cargo.toml"), dependencies: [], features: {}, targets: [
    { name, kind: ["lib"], src_path: join(root, name, "src/lib.rs"), test: true, doctest: true },
    { name: "api", kind: ["test"], src_path: join(root, name, "tests/api.rs"), test: true, doctest: false },
  ] }));
  const metadata = JSON.stringify({ packages, workspace_members: packages.map(p => p.id), workspace_default_members: packages.map(p => p.id), workspace_root: root, resolve: { nodes: packages.map(p => ({ id: p.id, dependencies: [] })) } });
  t.mock.method(rustAdapter, "analyze", (context: AdapterContext) => analyzeRustMetadata(context, metadata));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.equal(graph.profile.rustTestInvocation, undefined);
    const plan = (path: string) => {
      const change = delta(path);
      return new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: change, impact: new ImpactAnalyzer().analyze(change, graph, graph.profile), profile: graph.profile });
    };
    const library = plan("other/src/lib.rs");
    assert.equal(library.mode, "SELECTIVE", library.fallbackReasons.join("; "));
    assert.deepEqual(library.commandSpecs, []);
    assert.deepEqual(library.commandSynthesis, { status: "UNAVAILABLE", reason: "Rust tests require verified plain cargo test invocation evidence" });
    assert.deepEqual(library.rustSelection?.packages, ["other"]);
    assert.equal(library.rustSelection?.nextestFilter, "package(=other)");
    assert.deepEqual(library.rustSelection?.doctestPackages, ["other"]);
    const integration = plan("other/tests/api.rs");
    assert.deepEqual(integration.rustSelection?.groups.map(group => group.cargoTestArgs), [["test", "-p", "other", "--test", "api"]]);
    assert.equal(integration.rustSelection?.nextestFilter, "binary_id(=other::api)");
    // A change that reaches no test is an empty selection, which the wrapper runs as nothing.
    const docs = plan("docs/notes.md");
    assert.equal(docs.mode, "SELECTIVE", docs.fallbackReasons.join("; "));
    assert.deepEqual(docs.selectedTests, []);
    assert.deepEqual(docs.rustSelection, { packages: [], groups: [], targets: [], nextestFilter: "none()", doctestPackages: [], reached: { packages: [], targets: [], nextestFilter: "none()", doctestPackages: [] } });
    // A full fallback hands nothing over: the wrapper runs everything.
    const workspace = plan("Cargo.toml");
    assert.equal(workspace.mode, "FULL");
    assert.equal(workspace.rustSelection, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Rust CI evidence accepts a plain `cargo nextest run`, with `cargo test --doc` beside it (DiffCI/core#436)", () => {
  const steps = (...lines: string[]) => `name: test\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n${lines.map(line => `      ${line}\n`).join("")}`;
  const install = "- uses: taiki-e/install-action@v2\n        with:\n          tool: nextest";
  const cases: Array<[string, string | undefined]> = [
    [steps(install, "- run: cargo nextest run"), "cargo nextest"],
    [steps("- uses: taiki-e/install-action@v2\n        with:\n          tool: cargo-nextest@0.9.150", "- run: cargo nextest run"), "cargo nextest"],
    [steps("- run: cargo install --locked cargo-nextest", "- run: cargo nextest run"), "cargo nextest"],
    [steps(install, "- run: cargo nextest run", "- run: cargo test --doc"), "cargo nextest and doctests"],
    // Not one invocation: both harnesses, doctests alone, or doctests twice.
    [steps(install, "- run: cargo nextest run", "- run: cargo test"), undefined],
    [steps("- run: cargo test --doc"), undefined],
    [steps(install, "- run: cargo test", "- run: cargo test --doc"), undefined],
    // Anything that changes which tests run, or what the install step does, stays advisory.
    ...["cargo nextest run --profile ci", "cargo nextest run -E 'package(a)'", "cargo nextest run --partition count:1/2", "cargo nextest run --archive-file x.tar.zst",
      "cargo nextest run --workspace", "cargo nextest run --no-fail-fast", "cargo nextest archive", "cargo nextest run && echo done"].map(run => [steps(install, `- run: ${run}`), undefined] as [string, undefined]),
    [steps("- uses: taiki-e/install-action@v2\n        with:\n          tool: nextest\n          fallback: none", "- run: cargo nextest run"), undefined],
    [steps("- uses: taiki-e/install-action@v2\n        with:\n          tool: just", "- run: cargo nextest run"), undefined],
    [steps("- uses: taiki-e/install-action@v2", "- run: cargo nextest run"), undefined],
    [steps("- run: cargo install cargo-nextest --features extra", "- run: cargo nextest run"), undefined],
  ];
  for (const [contents, expected] of cases) {
    const root = fixture({ ".github/workflows/ci.yml": contents });
    try { assert.equal(rustTestInvocation(root, [".github/workflows/ci.yml"]), expected, contents); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
  // `--workspace` is plain exactly when plain already covers every member, as for `cargo test`.
  const workspace = fixture({ ".github/workflows/ci.yml": steps(install, "- run: cargo nextest run --workspace") });
  try {
    assert.equal(rustTestInvocation(workspace, [".github/workflows/ci.yml"]), undefined);
    assert.equal(rustTestInvocation(workspace, [".github/workflows/ci.yml"], { allMembersTested: true }), "cargo nextest");
  } finally { rmSync(workspace, { recursive: true, force: true }); }
  // A package.json script counts too, and a script of another kind next to it does not.
  for (const [scripts, expected] of [[{ test: "cargo nextest run" }, "cargo nextest"], [{ test: "cargo nextest run", doc: "cargo test --doc" }, "cargo nextest and doctests"],
    [{ test: "cargo nextest run", other: "cargo test" }, undefined], [{ test: "cargo test --doc" }, undefined]] as const) {
    const root = fixture({ "package.json": JSON.stringify({ scripts }) });
    try { assert.equal(rustTestInvocation(root, ["package.json"]), expected, JSON.stringify(scripts)); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});
