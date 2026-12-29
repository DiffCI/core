import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { analyzeRepository } from "../../src/repo/analyzer.js";
import { hydrateDependencyGraph } from "../../src/repo/graph.js";
import type { DependencyGraph } from "../../src/repo/types.js";
import { analyzeRustMetadata, cargoConfigChangesBuild, cfgMatches, compilerEnvironmentApplies, parseCargoMetadata, rustAdapter, type CargoPackage, type RustHost } from "../../src/repo/adapters/rust.js";

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-rust-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

function target(root: string, source: string, name: string, kind = "lib", enabled = true) {
  return { name, kind: [kind], src_path: join(root, source), test: enabled, doctest: kind === "lib" && enabled };
}

function pkg(root: string, directory: string, name: string, targets = [target(root, `${directory ? `${directory}/` : ""}src/lib.rs`, name)]) {
  return { id: `path+${root}/${directory}#${name}@0.1.0`, name, manifest_path: join(root, directory, "Cargo.toml"), targets, dependencies: [], features: {} };
}

function metadata(root: string, packages: CargoPackage[], extra: Record<string, unknown> = {}) {
  const members = (extra.workspace_members as string[] | undefined) ?? packages.map(pkg => pkg.id);
  return JSON.stringify({ workspace_root: root, workspace_members: members, workspace_default_members: members, packages, resolve: { nodes: packages.map(pkg => ({ id: pkg.id, dependencies: [] })) }, ...extra });
}

const manifest = (name: string) => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`;

test("Cargo maps a single crate's targets without guessing helper files as runnable tests", () => {
  const files = {
    "Cargo.toml": manifest("example"), "src/lib.rs": "#[cfg(test)] mod tests {}", "src/value.rs": "pub const VALUE: i32 = 1;",
    "tests/api.rs": "#[test] fn test_api() {}", "tests/common/mod.rs": "pub fn helper() {}",
    "examples/demo.rs": "fn main() {}", "benches/speed.rs": "fn main() {}", "src/main.rs": "fn main() {}",
  };
  const root = fixture(files);
  try {
    const p = pkg(root, "", "example", [target(root, "src/lib.rs", "example"), target(root, "src/main.rs", "example-cli", "bin"),
      target(root, "tests/api.rs", "api", "test"), target(root, "examples/demo.rs", "demo", "example", false), target(root, "benches/speed.rs", "speed", "bench")]);
    const result = analyzeRustMetadata({ repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) }, metadata(root, [p]));
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(result.sourcePaths, Object.keys(files).sort());
    assert.deepEqual(result.testFiles, ["benches/speed.rs", "src/lib.rs", "src/main.rs", "tests/api.rs"]);
    assert.deepEqual(result.testPackages, { "src/lib.rs": "example", "src/main.rs": "example", "tests/api.rs": "example", "benches/speed.rs": "example" });
    assert.deepEqual(result.rustTestTargets?.["tests/api.rs"], { name: "api", kind: "test" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Cargo maps workspace members and gives nested packages precedence", () => {
  const files = {
    "Cargo.toml": '[workspace]\nmembers = ["parent", "parent/nested"]\nresolver = "2"\n',
    "parent/Cargo.toml": manifest("parent"), "parent/src/lib.rs": "", "parent/tests/api.rs": "",
    "parent/nested/Cargo.toml": manifest("child"), "parent/nested/src/lib.rs": "", "parent/nested/tests/api.rs": "",
  };
  const root = fixture(files);
  try {
    const packages = [pkg(root, "parent", "parent", [target(root, "parent/src/lib.rs", "parent"), target(root, "parent/tests/api.rs", "api", "test")]),
      pkg(root, "parent/nested", "child", [target(root, "parent/nested/src/lib.rs", "child"), target(root, "parent/nested/tests/api.rs", "api", "test")])];
    const result = analyzeRustMetadata({ repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) }, metadata(root, packages));
    assert.deepEqual(result.blockers, []);
    assert.equal(result.testPackages["parent/tests/api.rs"], "parent");
    assert.equal(result.testPackages["parent/nested/tests/api.rs"], "child");
    assert.equal(result.testPackages["parent/nested/src/lib.rs"], "child");
    assert.ok(result.edges.some(edge => edge.from === "parent/Cargo.toml" && edge.to === "parent/nested/Cargo.toml"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Cargo metadata cannot claim missing members, malformed targets or an empty workspace", () => {
  for (const output of ["not JSON", "{}", JSON.stringify({ workspace_root: tmpdir(), workspace_members: [], packages: [] }),
    JSON.stringify({ workspace_root: tmpdir(), workspace_members: ["missing"], packages: [] })]) {
    assert.throws(() => parseCargoMetadata(output));
  }
  const root = fixture({ "Cargo.toml": manifest("app"), "src/lib.rs": "" });
  try {
    const p = pkg(root, "", "app");
    assert.throws(() => parseCargoMetadata(metadata(root, [{ ...p, targets: [{ ...p.targets[0]!, test: undefined }] } as unknown as CargoPackage])));
    assert.throws(() => parseCargoMetadata(metadata(root, [p, p])));
    const invalid = analyzeRustMetadata({ repoPath: root, files: ["Cargo.toml", "src/lib.rs"], profile: analyzeRepository({ repoPath: root }) }, "{}");
    assert.ok(invalid.blockers.some(reason => /Invalid or incomplete/.test(reason)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Cargo blocks unowned Rust files and targets outside their owning package", () => {
  const files = { "Cargo.toml": '[workspace]\nmembers = ["app"]\n', "orphan.rs": "", "app/Cargo.toml": manifest("app"), "app/src/lib.rs": "" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const p = pkg(root, "app", "app");
    const result = analyzeRustMetadata(context, metadata(root, [p]));
    assert.ok(result.blockers.some(reason => reason.includes("orphan.rs")));
    for (const path of [join(root, "missing.rs"), join(root, "..", "outside.rs"), join(root, "orphan.rs")]) {
      const invalid = analyzeRustMetadata(context, metadata(root, [{ ...p, targets: [{ ...p.targets[0]!, src_path: path }] }]));
      assert.ok(invalid.blockers.some(reason => /unavailable, external or differently owned/.test(reason)));
      assert.deepEqual(invalid.testFiles, []);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Rust detection is specific and missing root manifest falls back", () => {
  const root = fixture({ "package.json": "{}" });
  try {
    const context = { repoPath: root, files: ["package.json"], profile: analyzeRepository({ repoPath: root }) };
    assert.equal(rustAdapter.detect(context), false);
    assert.equal(rustAdapter.detect({ ...context, files: ["src/lib.rs"] }), true);
    // A nested Cargo root is confined to its directory (#363); a stray .rs file in a subdirectory is
    // confined to its own directory (#565), while a root-level or .github/ .rs file stays global.
    const nested = rustAdapter.analyze({ ...context, files: ["nested/Cargo.toml"] });
    assert.deepEqual(nested.blockers, []);
    assert.equal(nested.confinedOnly, true);
    // The manifest is not on disk, so what it reads is unknown: its blocker is repository-wide.
    assert.deepEqual(nested.directoryBlockers?.map(item => item.directory), ["nested", ""]);
    const withStray = rustAdapter.analyze({ ...context, files: ["nested/Cargo.toml", "src/lib.rs"] });
    assert.deepEqual(withStray.blockers, []);
    assert.equal(withStray.confinedOnly, true);
    // Neither file is on disk, so what either reads is unknown: both blockers are repository-wide.
    assert.deepEqual(withStray.directoryBlockers?.map(item => item.directory), ["nested", "", "src", ""]);
    assert.deepEqual(rustAdapter.analyze({ ...context, files: ["nested/Cargo.toml", "lib.rs"] }).blockers, ["Rust support requires a root Cargo.toml"]);
    assert.deepEqual(rustAdapter.analyze({ ...context, files: [".github/scripts/check.rs"] }).blockers, ["Rust support requires a root Cargo.toml"]);
    const unavailable = rustAdapter.analyze({ ...context, files: ["Cargo.toml"] });
    assert.ok(unavailable.blockers.some(reason => reason.startsWith("Cargo metadata unavailable")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an excluded nested Cargo package cannot silently become part of its parent, and stays an unmodelled boundary", () => {
  const files = { "Cargo.toml": manifest("root"), "src/lib.rs": "", "excluded/Cargo.toml": manifest("excluded"),
    "excluded/src/lib.rs": "", "excluded/tests/api.rs": "" };
  const root = fixture(files);
  try {
    const result = analyzeRustMetadata({ repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) }, metadata(root, [pkg(root, "", "root")]));
    // No package depends on it, so its files stay unmodelled (a change to them keeps the full suite)
    // without blocking the repository.
    assert.deepEqual(result.blockers, []);
    assert.ok(!result.sourcePaths.includes("excluded/src/lib.rs"));
    assert.ok(!result.testFiles.includes("excluded/tests/api.rs"));
    const excluded = pkg(root, "excluded", "excluded");
    const used = analyzeRustMetadata({ repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) }, metadata(root, [pkg(root, "", "root"), excluded], { workspace_members: [`path+${root}/#root@0.1.0`] }));
    // Something depends on it: still no repository-wide blocker, and its files stay unmodelled.
    assert.deepEqual(used.blockers, []);
    assert.ok(!used.sourcePaths.includes("excluded/src/lib.rs"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Cargo maps a checkout reached through a symlinked directory", (t) => {
  const files = {
    "Cargo.toml": manifest("example"), "src/lib.rs": "#[cfg(test)] mod tests {}",
    "tests/api.rs": "#[test] fn test_api() {}",
  };
  const root = fixture(files);
  const links = mkdtempSync(join(tmpdir(), "diffci-rust-link-"));
  const linked = join(links, "repo");
  try {
    try {
      if (process.platform === "win32") symlinkSync(root, linked, "junction");
      else symlinkSync(root, linked);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES" || process.platform === "win32") {
        t.diagnostic("symlink privilege unavailable; skipping symlinked-checkout coverage");
        return;
      }
      throw error;
    }
    const physical = realpathSync(root);
    const p = pkg(physical, "", "example", [target(physical, "src/lib.rs", "example"), target(physical, "tests/api.rs", "api", "test")]);
    const result = analyzeRustMetadata({
      repoPath: linked, files: Object.keys(files), profile: analyzeRepository({ repoPath: linked }),
    }, metadata(physical, [p]));
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(result.testPackages, { "src/lib.rs": "example", "tests/api.rs": "example" });
    assert.deepEqual(result.testFiles, ["src/lib.rs", "tests/api.rs"]);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(links, { recursive: true, force: true }); }
});

test("Cargo dependency edges select the changed crate and transitive normal/dev/optional dependents", () => {
  const names = ["leaf", "consumer", "app", "other"];
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers = ["leaf", "consumer", "app", "other"]\n' };
  for (const name of names) Object.assign(files, { [`${name}/Cargo.toml`]: manifest(name), [`${name}/src/lib.rs`]: '#[cfg(feature = "extra")] pub fn optional() {}', [`${name}/tests/api.rs`]: "#[test] fn works() {}" });
  const root = fixture(files);
  try {
    const packages = names.map(name => pkg(root, name, name, [target(root, `${name}/src/lib.rs`, name), target(root, `${name}/tests/api.rs`, "api", "test")]));
    const dependencies = { leaf: [], consumer: [packages[0]!.id], app: [packages[1]!.id], other: [] };
    const output = metadata(root, packages, { resolve: { nodes: packages.map(p => ({ id: p.id, dependencies: dependencies[p.name as keyof typeof dependencies] })) } });
    const result = analyzeRustMetadata({ repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) }, output);
    assert.deepEqual(result.blockers, []);
    const tests = new Set(result.testFiles);
    const graph = hydrateDependencyGraph({ nodes: result.sourcePaths.map(path => ({ path, isSource: true, isAsset: false, isTest: tests.has(path), isEntryPoint: false })), edges: result.edges } as unknown as DependencyGraph, root);
    assert.deepEqual(graph.transitiveDependentsOf("leaf/src/lib.rs").filter(path => tests.has(path)), ["app/src/lib.rs", "app/tests/api.rs", "consumer/src/lib.rs", "consumer/tests/api.rs", "leaf/tests/api.rs"]);
    assert.deepEqual(graph.transitiveDependentsOf("app/src/lib.rs").filter(path => tests.has(path)), ["app/tests/api.rs"]);
    assert.deepEqual(graph.transitiveDependentsOf("other/Cargo.toml").filter(path => tests.has(path)), ["other/src/lib.rs", "other/tests/api.rs"]);
    const noResolve = analyzeRustMetadata({ repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) }, metadata(root, packages, { resolve: null }));
    assert.ok(noResolve.blockers.some(reason => reason.includes("dependency resolution is missing")));
    const unknownDep = analyzeRustMetadata({ repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) }, metadata(root, packages, { resolve: { nodes: packages.map(p => ({ id: p.id, dependencies: ["unknown"] })) } }));
    assert.ok(unknownDep.blockers.some(reason => reason.includes("dependency resolution is missing")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("workspace build scripts are scoped to their crate; proc macros and required-feature targets do not block", () => {
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers = ["gen", "leaf", "other"]\n' };
  for (const name of ["gen", "leaf", "other"]) Object.assign(files, { [`${name}/Cargo.toml`]: manifest(name), [`${name}/src/lib.rs`]: "", [`${name}/tests/api.rs`]: "#[test] fn works() {}" });
  files["gen/build.rs"] = 'fn main() { let _ = std::fs::read_dir("."); }';
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const packages = ["gen", "leaf", "other"].map(name => pkg(root, name, name, [target(root, `${name}/src/lib.rs`, name), target(root, `${name}/tests/api.rs`, "api", "test")]));
    packages[0]!.targets.push(target(root, "gen/build.rs", "build-script-build", "custom-build", false));
    const build = analyzeRustMetadata(context, metadata(root, packages));
    assert.deepEqual(build.blockers, []);
    assert.ok(build.sourcePaths.includes("gen/build.rs"));
    const tests = new Set(build.testFiles);
    const graph = hydrateDependencyGraph({ nodes: build.sourcePaths.map(path => ({ path, isSource: true, isAsset: false, isTest: tests.has(path), isEntryPoint: false })), edges: build.edges } as unknown as DependencyGraph, root);
    // The build-script crate runs for any Rust change; crates without one still narrow.
    assert.deepEqual(graph.transitiveDependentsOf("leaf/src/lib.rs").filter(path => tests.has(path)), ["gen/src/lib.rs", "gen/tests/api.rs", "leaf/tests/api.rs"]);
    assert.deepEqual(graph.transitiveDependentsOf("gen/build.rs").filter(path => tests.has(path)), ["gen/src/lib.rs", "gen/tests/api.rs"]);
    assert.ok(!graph.transitiveDependentsOf("leaf/src/lib.rs").includes("other/tests/api.rs"));
    // A build script that declares its inputs to Cargo reads what it declares and names (Storytold
    // crates/text, 2026-12-08); naming another crate still reaches it, and running Cargo still reaches all.
    const declared = (source: string) => {
      writeFileSync(join(root, "gen/build.rs"), source);
      const scanned = analyzeRustMetadata(context, metadata(root, packages));
      const declaredTests = new Set(scanned.testFiles);
      const declaredGraph = hydrateDependencyGraph({ nodes: scanned.sourcePaths.map(path => ({ path, isSource: true, isAsset: false, isTest: declaredTests.has(path), isEntryPoint: false })), edges: scanned.edges } as unknown as DependencyGraph, root);
      return declaredGraph.transitiveDependentsOf("leaf/src/lib.rs").filter(path => declaredTests.has(path));
    };
    try {
      assert.deepEqual(declared('fn main() { println!("cargo::rerun-if-changed=assets"); let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap(); let _ = std::fs::read_dir(root.join("assets")); }'), ["leaf/tests/api.rs"]);
      assert.deepEqual(declared('fn main() { println!("cargo:rerun-if-changed=../leaf/src"); }'), ["gen/src/lib.rs", "gen/tests/api.rs", "leaf/tests/api.rs"]);
      assert.deepEqual(declared('fn main() { println!("cargo:rerun-if-changed=build.rs"); let _ = std::process::Command::new("cargo"); }'), ["gen/src/lib.rs", "gen/tests/api.rs", "leaf/tests/api.rs"]);
    } finally { writeFileSync(join(root, "gen/build.rs"), files["gen/build.rs"]!); }
    const procMacro = analyzeRustMetadata(context, metadata(root, [packages[0]!, { ...packages[1]!, targets: [target(root, "leaf/src/lib.rs", "leaf", "proc-macro")] }, packages[2]!]));
    assert.deepEqual(procMacro.blockers, []);
    // A target with required features no longer blocks the repository: it is recorded so the planner
    // keeps its package whole, and Cargo decides whether it runs, as in the full run.
    const featureTarget = analyzeRustMetadata(context, metadata(root, [packages[0]!, { ...packages[1]!, targets: [packages[1]!.targets[0]!, { ...packages[1]!.targets[1]!, "required-features": ["extra", "base"] }] }, packages[2]!]));
    assert.deepEqual(featureTarget.blockers, []);
    assert.deepEqual(featureTarget.rustTestTargets?.["leaf/tests/api.rs"], { name: "api", kind: "test", requiredFeatures: ["base", "extra"] });
    assert.deepEqual(featureTarget.rustTestTargets?.["leaf/src/lib.rs"], { name: "leaf", kind: "lib" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("feature requests need Cargo's own feature resolution, not a repository-wide blocker", () => {
  const files = { "Cargo.toml": '[workspace]\nmembers = ["a", "b"]\n', "a/Cargo.toml": manifest("a"), "a/src/lib.rs": "", "b/Cargo.toml": manifest("b"), "b/src/lib.rs": "" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const a = pkg(root, "a", "a"), b = pkg(root, "b", "b");
    const plain = analyzeRustMetadata(context, metadata(root, [a, b]));
    assert.deepEqual(plain.blockers, []);
    assert.deepEqual(plain.rustFeatureCoverage, { deficits: {}, units: [] });
    const requested = [a, { ...b, dependencies: [{ name: "a", features: ["extra"], uses_default_features: true }] }];
    for (const variant of [requested, [{ ...a, features: { default: ["serde?/std"] } }, b], [a, { ...b, dependencies: [{ name: "a", features: [], uses_default_features: false }] }]]) {
      assert.ok(analyzeRustMetadata(context, metadata(root, variant)).blockers.includes("Cargo feature resolution is unavailable; full validation required"));
    }
    const resolve = { nodes: [{ id: a.id, dependencies: [] }, { id: b.id, dependencies: [a.id] }] };
    const trees: Record<string, string> = {
      "a": `a v0.1.0 (${root}/a)|\n`,
      "b": `b v0.1.0 (${root}/b)|\na v0.1.0 (${root}/a)|extra\n`,
      "a b": `a v0.1.0 (${root}/a)|extra\n\nb v0.1.0 (${root}/b)|\na v0.1.0 (${root}/a)|extra (*)\n`,
    };
    const asked: string[][] = [];
    const resolver = (units: string[][]) => {
      asked.push(...units);
      return { workspace: trees["a b"]!, units: units.map(crates => ({ crates, tree: trees[crates.join(" ")]! })) };
    };
    const resolved = analyzeRustMetadata(context, metadata(root, requested, { resolve }), resolver);
    assert.deepEqual(resolved.blockers, []);
    assert.deepEqual(asked.map(unit => unit.join(" ")).sort(), ["a", "a b", "b"]);
    // Testing `a` alone drops `extra`; `b` alone, or `a` with its dependent `b`, keeps it.
    assert.deepEqual(resolved.rustFeatureCoverage, { deficits: { a: ["a v0.1.0"] }, units: [{ crates: ["a", "b"], covers: ["a v0.1.0"] }, { crates: ["b"], covers: ["a v0.1.0"] }] });
    const failed = analyzeRustMetadata(context, metadata(root, requested, { resolve }), () => undefined);
    assert.ok(failed.blockers.some(reason => reason.includes("feature resolution is unavailable")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Rust includes model literal crate-local inputs and reject external or computed paths", () => {
  const files = { "Cargo.toml": '[workspace]\nmembers = ["app", "other"]\n', "app/Cargo.toml": manifest("app"),
    "app/src/lib.rs": 'const A: &str = include_str /* nested /* comment */ comment */ ! (r#"../data.txt"#);',
    "app/data.txt": "hello", "other/Cargo.toml": manifest("other"), "other/src/lib.rs": "", "other/data.txt": "outside",
    "other/gen.rs": "pub fn f() {}", "other/src/shared.rs": "pub fn shared() {}","assets/icons/save.svg": "<svg/>" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const output = metadata(root, [pkg(root, "app", "app"), pkg(root, "other", "other")]);
    const literal = analyzeRustMetadata(context, output);
    assert.deepEqual(literal.blockers, []);
    assert.deepEqual(literal.assetPaths, ["app/data.txt"]);
    assert.ok(literal.edges.some(edge => edge.from === "app/src/lib.rs" && edge.to === "app/data.txt"));
    // Data embedded from a tracked file outside the crate (a shared assets folder, another crate's
    // fixture) is an asset of the including source, as Cargo rebuilds the crate when it changes (#412).
    writeFileSync(join(root, "app/src/lib.rs"), 'const I: &[u8] = include_bytes!("../../assets/icons/save.svg");\nconst T: &str = include_str!("../../other/data.txt");\n');
    const shared = analyzeRustMetadata(context, output);
    assert.deepEqual(shared.blockers, []);
    assert.deepEqual(shared.assetPaths, ["assets/icons/save.svg", "other/data.txt"]);
    for (const asset of ["assets/icons/save.svg", "other/data.txt"]) assert.ok(shared.edges.some(edge => edge.from === "app/src/lib.rs" && edge.to === asset && edge.kind === "asset"), asset);
    // Rust code shared from another workspace crate makes this crate depend on that crate (#413), unless
    // the shared file is self-contained: then this crate depends on that file alone, and the file no longer
    // stands for its owner's manifest.
    for (const source of ['#[path = "../../other/src/shared.rs"] mod shared;', 'include!("../../other/gen.rs");']) {
      const file = source.includes("shared") ? "other/src/shared.rs" : "other/gen.rs";
      writeFileSync(join(root, "app/src/lib.rs"), source);
      const contained = analyzeRustMetadata(context, output);
      assert.deepEqual(contained.blockers, [], source);
      assert.ok(contained.edges.some(edge => edge.from === "app/src/lib.rs" && edge.to === file), source);
      assert.ok(!contained.edges.some(edge => edge.from === "app/Cargo.toml" && edge.to === "other/Cargo.toml"), source);
      assert.ok(!contained.edges.some(edge => edge.from === file && edge.to === "other/Cargo.toml"), source);
      for (const body of ["pub fn f() {}\nmod nested;",'pub fn f() -> String { std::fs::read_to_string("../data.txt").unwrap() }', 'include!("gen2.rs");']) {
        writeFileSync(join(root, file), body);
        const result = analyzeRustMetadata(context, output);
        assert.ok(result.edges.some(edge => edge.from === "app/Cargo.toml" && edge.to === "other/Cargo.toml"), `${source} ${body}`);
      }
      writeFileSync(join(root, file), files[file]!);
    }
    // Code from outside every crate, missing, or shared from a doctest still blocks.
    for (const source of ['include!("../../tools/gen.rs");', 'include!(concat!(env!("OUT_DIR"), "/generated.rs"));', '#[path = "../../tools/gen.rs"] mod external;',
      '/// ```\n/// include!("../../other/gen.rs");\n/// ```\npub fn f() {}\n', 'use std::include_str as renamed; const A: &str = renamed!("../../other/data.txt");', 'const A: &str = include_str!("missing.txt");',
      'use std::{include, include_bytes as bytes};', 'use core::include_str;']) {
      writeFileSync(join(root, "app/src/lib.rs"), source);
      assert.ok(analyzeRustMetadata(context, output).blockers.some(reason => /Rust (?:computed includes|include outside)/.test(reason)), source);
    }
    writeFileSync(join(root, "app/src/lib.rs"), '// include!("outside.rs");\nconst TEXT: &str = r###"include_str!(\"missing\")"###;\n');
    assert.deepEqual(analyzeRustMetadata(context, output).blockers, []);
    // A module that happens to be named `include` is a path segment, not the macro (VectorCraft's `script::include`).
    writeFileSync(join(root, "app/src/lib.rs"), "use crate::script::include::uri_forms;\nuse self::include_bytes::Reader;\n");
    assert.deepEqual(analyzeRustMetadata(context, output).blockers, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("byte and C raw strings cannot hide an include or path attribute", () => {
  const files = { "Cargo.toml": '[workspace]\nmembers = ["app", "other"]\n', "app/Cargo.toml": manifest("app"), "app/src/lib.rs": "",
    "other/Cargo.toml": manifest("other"), "other/src/lib.rs": "" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const output = metadata(root, [pkg(root, "app", "app"), pkg(root, "other", "other")]);
    // A raw string takes no escapes, so its closing quote follows the backslash. The trailing comment
    // keeps the quote count even, as an editor or rustfmt would leave it.
    for (const prefix of ["br", "cr", "br#", "cr#"]) {
      const close = prefix.endsWith("#") ? '"#' : '"';
      for (const hidden of ['include!(concat!(env!("OUT_DIR"), "/generated.rs"));', '#[path = "../../missing/lib.rs"] mod external;']) {
        writeFileSync(join(root, "app/src/lib.rs"), `pub const P: &[u8] = ${prefix}"\\${close};\n${hidden}\n// "\n`);
        assert.ok(analyzeRustMetadata(context, output).blockers.some(reason => /Rust (?:computed includes|include outside)/.test(reason)), `${prefix}: ${hidden}`);
      }
    }
    writeFileSync(join(root, "app/src/lib.rs"), 'pub const P: &[u8] = br#"include_str!("missing") and \\"#;\npub const C: &core::ffi::CStr = cr"\\";\n');
    assert.deepEqual(analyzeRustMetadata(context, output).blockers, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Rust runtime reads of another crate become dependencies; non-rs included code still falls back", () => {
  const files = { "Cargo.toml": '[workspace]\nmembers=["app", "other", "third"]\n', "app/Cargo.toml": manifest("app"), "app/src/lib.rs": "",
    "app/src/body.inc": 'const VALUE: &str = include_str!("../../other/src/lib.rs");', "other/Cargo.toml": manifest("other"), "other/src/lib.rs": "",
    "third/Cargo.toml": manifest("third"), "third/src/lib.rs": "" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const output = metadata(root, [pkg(root, "app", "app"), pkg(root, "other", "other"), pkg(root, "third", "third")]);
    writeFileSync(join(root, "app/src/lib.rs"), 'include!("body.inc");');
    assert.ok(analyzeRustMetadata(context, output).blockers.some(reason => reason.includes("Rust include code with a non-Rust extension")));
    const reads = (source: string) => {
      writeFileSync(join(root, "app/src/lib.rs"), source);
      const result = analyzeRustMetadata(context, output);
      assert.deepEqual(result.blockers, [], source);
      return result.edges.filter(edge => edge.from === "app/Cargo.toml" && edge.to !== "app/src/lib.rs").map(edge => edge.to).sort();
    };
    for (const source of ['fn read() { std::fs::read_to_string("../other/src/lib.rs").unwrap(); }',
      'use std::fs as filesystem; fn read() { filesystem::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../other/src/lib.rs")).unwrap(); }',
      'fn exists() -> bool { std::path::Path::new("../other/src/lib.rs").is_file() }', 'fn list() { let _ = glob::glob("../other/**/*.rs"); }']) {
      assert.deepEqual(reads(source), ["other/Cargo.toml"], source);
    }
    assert.deepEqual(reads('fn all() { let _ = std::fs::read_dir(".."); }'), ["other/Cargo.toml", "third/Cargo.toml"]);
    assert.deepEqual(reads('fn build() { std::process::Command::new("cargo").arg("build").status().unwrap(); }'), ["other/Cargo.toml", "third/Cargo.toml"]);
    assert.deepEqual(reads('fn build() { std::process::Command::new(env!("CARGO")).status().unwrap(); }'), ["other/Cargo.toml", "third/Cargo.toml"]);
    // Paths built in code that climb out of the crate can reach any crate without a literal naming it
    // (review on #92): they depend on every workspace crate, like code that runs Cargo.
    for (const source of [
      'use std::path::Path; fn scan() { let p = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("other").join("src").join("lib.rs"); std::fs::read_to_string(p).unwrap(); }',
      'use std::path::Path; fn scan() { let p = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("other/src/lib.rs"); std::fs::read_to_string(p).unwrap(); }',
      'use std::path::Path; fn scan() { let root = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(1).unwrap(); for entry in std::fs::read_dir(root).unwrap() { let _ = entry; } }',
      'fn scan(name: &str) { std::fs::read_to_string(format!("{}/../{}/src/lib.rs", env!("CARGO_MANIFEST_DIR"), name)).unwrap(); }',
      'use std::path::PathBuf; fn scan() { let mut p = PathBuf::from(env!("CARGO_MANIFEST_DIR")); p.pop(); p.push("other"); let _ = std::fs::read_dir(p); }',
    ]) assert.deepEqual(reads(source), ["other/Cargo.toml", "third/Cargo.toml"], source);
    // Crate-local paths built from the manifest directory, and tree `parent()` without paths, still narrow.
    assert.deepEqual(reads('use std::path::Path; fn fixture() { std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("data.bin")).unwrap(); }'), []);
    assert.deepEqual(reads('struct Node; impl Node { fn parent(&self) -> Option<&Node> { None } } fn up(n: &Node) { let _ = n.parent(); let mut v = vec![1]; v.pop(); }'), []);
    // Storytold (2026-12-08): a climb counts only from a path that starts at the crate. Temporary
    // directories, a file's own folder, compared or quoted `..` strings, and a current directory that is
    // only compared do not reach other crates.
    for (const source of [
      'use std::path::Path; fn save(path: &Path) { std::fs::create_dir_all(path.parent().unwrap()).unwrap(); }',
      'use std::path::Path; fn t() { let dir = std::env::temp_dir().join("x"); let file = dir.join("a.txt"); std::fs::create_dir_all(file.parent().unwrap()).unwrap(); }',
      'fn safe(name: &str) -> bool { name != ".." && name != "." && !matches!(name, "." | "..") }',
      // A crate function sharing a name with a std or method call (`new`, `join`) does not make those calls start at the crate.
      'struct S; impl S { fn new() -> Self { let _ = std::env::current_dir(); S } fn join(&self) {} } fn save(p: &str) { let _ = std::path::Path::new(p).parent(); let t = std::env::temp_dir(); let _ = t.join("a").parent(); }',
      // Function and macro names that are also Object.prototype keys (VectorCraft, 2026-12-08: a TypeError fell back to full validation).
      'struct S; impl S { fn toString(&self) {} fn constructor() {} fn hasOwnProperty() {} } macro_rules! valueOf { () => {} } fn f() { valueOf!(); }',
      'fn rel() -> String { std::iter::repeat_n(std::borrow::Cow::Borrowed(".."), 2).collect::<Vec<_>>().join("/") }',
      'use std::path::Path; fn same(file: &str) -> bool { let cwd = std::env::current_dir().unwrap(); Path::new(file).parent().unwrap() == cwd }',
      // VectorCraft crates/text: a helper that reads crate files but returns a font database or a name
      // built elsewhere does not hand out a crate path (anchor functions return a path from the crate).
      'struct Db; fn db() -> &\'static Db { let _ = std::fs::read(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fonts")); &Db } fn name(_: &Db) -> String { String::new() } fn f() { let _ = std::path::Path::new(&name(db())).parent(); }',
      'fn out() -> std::path::PathBuf { let _ = env!("CARGO_MANIFEST_DIR"); std::env::temp_dir() } fn f() { let _ = out().parent(); }',
      // VectorCraft crates/js: popping a collected list of paths is not climbing a path.
      'use std::path::PathBuf; fn f() { let mut dirs: Vec<PathBuf> = std::fs::read_dir(env!("CARGO_MANIFEST_DIR")).unwrap().map(|e| e.unwrap().path()).collect(); dirs.pop(); }',
      // VectorCraft crates/engine: formatted test-data paths that only climb (`"/../{}"`) name no folder.
      'fn normalized(n: &str) -> String { format!("/../{}", n) } fn other(n: &str) -> String { format!("../../{n}.txt") }',
      // VectorCraft crates/engine tests_screens.rs: hostile export names are data; a rooted `"/.."` is a climb, not a path.
      'fn hostile() { for text in ["/../../up", "\\\\..\\\\up", "/..", ".."] { let _ = serde_json::json!({"suffix": text}); } }',
    ]) assert.deepEqual(reads(source), [], source);
    // Still reaching every crate: a variable or `for` binding from the crate's location, a function of the
    // crate that returns one (even called from another statement), `..` given to a path function or joined
    // onto the crate path, `file!()` and the current directory climbed.
    for (const source of [
      'use std::path::Path; fn root() -> std::path::PathBuf { Path::new(env!("CARGO_MANIFEST_DIR")).join("x") } fn scan() { let r = root(); let _ = std::fs::read_dir(r.parent().unwrap()); }',
      'use std::path::Path; fn root() -> &\'static Path { Path::new(env!("CARGO_MANIFEST_DIR")) } fn scan() { let _ = std::fs::read_dir(root().parent().unwrap()); }',
      'use std::path::Path; fn scan() { for dir in [Path::new(env!("CARGO_MANIFEST_DIR"))] { let _ = std::fs::read_dir(dir.parent().unwrap()); } }',
      'use std::path::Path; fn scan() { let _ = std::fs::read_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")); }',
      'use std::path::Path; fn scan() { let _ = std::fs::read_dir(Path::new("../..")); }',
      'use std::path::Path; fn scan() { let _ = std::fs::read_dir(Path::new(file!()).parent().unwrap().parent().unwrap()); }',
      'fn scan() { let here = std::env::current_dir().unwrap(); let _ = std::fs::read_dir(here.parent().unwrap()); }',
    ]) assert.deepEqual(reads(source), ["other/Cargo.toml", "third/Cargo.toml"], source);
    // Data beside the running program (VectorCraft crates/text, 2026-12-24): Cargo builds programs at
    // least two directories below the repository root, so one or two steps up stay in target/.
    for (const source of [
      'fn data() { let exe = std::env::current_exe().unwrap(); let _ = std::fs::read(exe.parent().unwrap().join("fonts")); }',
      'fn data() { let exe = std::env::current_exe().unwrap(); let _ = std::fs::read(exe.parent().unwrap().join("../Resources").join("fonts")); }',
      `use std::path::{Path, PathBuf};
       fn beside(dir: &Path) -> [PathBuf; 3] { [dir.join("fonts"), dir.join("../Resources").join("fonts"), dir.join("../share/app").join("fonts")] }
       fn relocated(exe: &Path, folder: &Path) -> Option<PathBuf> {
         let original = folder.ancestors().find(|path| path.file_name().is_some_and(|name| name == "build"))?;
         let suffix = folder.strip_prefix(original).ok()?;
         let dir = exe.parent()?;
         let runtime = match dir.file_name()?.to_str()? {
           "deps" => dir.parent()?.join("build"),
           "out" => dir.ancestors().find(|path| path.file_name().is_some_and(|name| name == "build"))?.to_path_buf(),
           _ => return None,
         };
         Some(runtime.join(suffix))
       }
       fn candidates(folder: &Path) -> Vec<PathBuf> {
         let mut out = Vec::new();
         if let Ok(exe) = std::env::current_exe() {
           let resolved = exe.canonicalize().ok();
           let exes = [Some(exe), resolved];
           for exe in exes.iter().flatten() {
             if let Some(dir) = exe.parent() { for c in beside(dir) { if !out.contains(&c) { out.push(c); } } }
             if let Some(path) = relocated(exe, folder) && path != folder { out.push(path); }
           }
         }
         out
       }`,
      // Another type's `new` is not this file's.
      'use std::path::Path; struct Up; impl Up { fn new(p: &Path) -> Up { let _ = p.ancestors().last(); Up } } fn data() { let exe = std::env::current_exe().unwrap(); let _ = std::sync::Mutex::new(exe.parent().unwrap()); }',
    ]) assert.deepEqual(reads(source), [], source);
    // From the same start, three steps up, or steps that cannot be counted, can reach the sources.
    const exe = "let exe = std::env::current_exe().unwrap();";
    for (const source of [
      `fn scan() { ${exe} let _ = std::fs::read_dir(exe.parent().unwrap().parent().unwrap().parent().unwrap()); }`,
      `fn scan() { ${exe} let a = exe.parent().unwrap(); let b = a.parent().unwrap(); let _ = std::fs::read_dir(b.join("..")); }`,
      `fn scan() { ${exe} let _ = std::fs::read_dir(exe.parent().unwrap().join("../../..")); }`,
      `use std::path::Path; fn scan() { ${exe} let _ = exe.parent().and_then(Path::parent).and_then(Path::parent).map(std::fs::read_dir); }`,
      `use std::path::Path; fn scan() { ${exe} let a = exe.parent().unwrap(); let b = Path::parent(a).unwrap(); let c = Path::parent(b).unwrap(); let _ = std::fs::read_dir(c); }`,
      `fn scan() { ${exe} let root = exe.ancestors().find(|p| p.join("Cargo.toml").exists()).unwrap(); let _ = std::fs::read_dir(root); }`,
      `fn scan() { ${exe} let root = exe.ancestors().find(|p| !p.file_name().is_some_and(|name| name == "build")).unwrap(); let _ = std::fs::read_dir(root); }`,
      `fn scan() { ${exe} let build = exe.ancestors().find(|p| p.file_name().is_some_and(|name| name == "build")).unwrap(); let _ = std::fs::read_dir(build.parent().unwrap()); }`,
      `fn scan() { ${exe} let mut dir = exe.parent().unwrap(); while let Some(up) = dir.parent() { dir = up; } let _ = std::fs::read_dir(dir); }`,
      `fn scan() { ${exe} let mut dir = exe.parent().unwrap(); for _ in 0..4 { dir = dir.parent().unwrap(); } let _ = std::fs::read_dir(dir); }`,
      `fn scan() { let mut dir = std::env::current_exe().unwrap(); while !dir.join("Cargo.toml").exists() { dir.pop(); } let _ = std::fs::read_dir(dir); }`,
      `fn scan() { ${exe} let mut dir = exe.parent().unwrap().to_path_buf(); loop { dir.push(".."); if dir.join("Cargo.toml").exists() { break; } } }`,
      `fn scan() { ${exe} exe.parent().map(|d| d.parent().unwrap().parent().unwrap()).map(std::fs::read_dir); }`,
      `fn scan() { ${exe} match exe.parent() { Some(d) => { let _ = std::fs::read_dir(d.parent().unwrap().parent().unwrap()); } None => {} } }`,
      `use std::path::Path; fn root(p: &Path) -> &Path { p.parent().unwrap().parent().unwrap() } fn scan() { ${exe} let _ = std::fs::read_dir(root(exe.parent().unwrap())); }`,
      `use std::path::Path; fn root(p: &Path) -> &Path { p.ancestors().nth(3).unwrap() } fn scan() { ${exe} let _ = exe.parent().map(root); }`,
      `use std::path::Path; fn up(p: &Path) -> &Path { if p.join("Cargo.toml").exists() { p } else { up(p.parent().unwrap()) } } fn scan() { ${exe} let _ = std::fs::read_dir(up(exe.parent().unwrap())); }`,
      `use std::path::PathBuf; fn dir() -> PathBuf { ${exe} exe.parent().unwrap().parent().unwrap().to_path_buf() } fn scan() { let _ = std::fs::read_dir(dir().parent().unwrap()); }`,
      `struct S { dir: std::path::PathBuf } fn scan() { ${exe} let s = S { dir: exe.parent().unwrap().to_path_buf() }; let _ = std::fs::read_dir(s.dir.parent().unwrap()); }`,
      `static DIR: std::sync::LazyLock<std::path::PathBuf> = std::sync::LazyLock::new(|| std::env::current_exe().unwrap().parent().unwrap().to_path_buf()); fn scan() { let _ = std::fs::read_dir(DIR.parent().unwrap().parent().unwrap()); }`,
      `static DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new(); fn init() { ${exe} DIR.set(exe.parent().unwrap().to_path_buf()).unwrap(); } fn scan() { let dir = DIR.get().unwrap(); let _ = std::fs::read_dir(dir.parent().unwrap()); }`,
      `fn scan() { ${exe} let _ = helpers::root(exe.parent().unwrap()); }`,
      `fn scan() { ${exe} let _ = std::iter::successors(exe.parent(), |d| d.parent()).last(); }`,
      `fn scan() { ${exe} let dir = exe.parent().unwrap(); let root: std::path::PathBuf = dir.components().take(3).collect(); let _ = std::fs::read_dir(root); }`,
      `fn scan() { ${exe} let dir = exe.parent().unwrap(); let _ = std::fs::read_dir(format!("{}/../../..", dir.display())); }`,
      // The crate's own location is not the executable's, wherever else the file looks.
      `fn scan() { ${exe} let _ = exe.parent(); let _ = std::fs::read_dir(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap()); }`,
    ]) assert.deepEqual(reads(source), ["other/Cargo.toml", "third/Cargo.toml"], source);
    // A path kept in a field or a static may be climbed in another file; an unrelated field may be too.
    const stored = `pub struct Place { pub dir: std::path::PathBuf } pub static HOME: std::sync::LazyLock<Place> = std::sync::LazyLock::new(|| { ${exe} let dir = exe.parent().unwrap().to_path_buf(); Place { dir } });`;
    for (const [climb, expected] of [
      ["pub fn up(p: &crate::place::Place) { let _ = std::fs::read_dir(p.dir.parent().unwrap().parent().unwrap()); }", ["other/Cargo.toml", "third/Cargo.toml"]],
      ["pub fn up() { let home = &crate::place::HOME; let _ = std::fs::read_dir(home.dir.join(\"../../..\")); }", ["other/Cargo.toml", "third/Cargo.toml"]],
      ["pub fn up(node: &Node) { let _ = node.syntax.parent(); }", []],
    ] as Array<[string, string[]]>) {
      writeFileSync(join(root, "app/src/place.rs"), stored);
      writeFileSync(join(root, "app/src/up.rs"), climb);
      writeFileSync(join(root, "app/src/lib.rs"), "mod place;\nmod up;\n");
      const result = analyzeRustMetadata({ ...context, files: [...context.files, "app/src/place.rs", "app/src/up.rs"] }, output);
      assert.deepEqual(result.edges.filter(edge => edge.from === "app/Cargo.toml" && !edge.to.startsWith("app/")).map(edge => edge.to).sort(), expected, climb);
      rmSync(join(root, "app/src/place.rs"));
      rmSync(join(root, "app/src/up.rs"));
    }
    // The anchoring function may live in another file of the crate.
    writeFileSync(join(root, "app/src/paths.rs"), 'pub fn workspace() -> std::path::PathBuf { std::path::Path::new(env!("CARGO_MANIFEST_DIR")).to_path_buf() }\n');
    try {
      const withHelper = { ...context, files: [...context.files, "app/src/paths.rs"] };
      writeFileSync(join(root, "app/src/lib.rs"), 'mod paths;\nfn scan() { let _ = std::fs::read_dir(paths::workspace().parent().unwrap()); }');
      const result = analyzeRustMetadata(withHelper, output);
      assert.deepEqual(result.edges.filter(edge => edge.from === "app/Cargo.toml" && !edge.to.startsWith("app/")).map(edge => edge.to).sort(), ["other/Cargo.toml", "third/Cargo.toml"]);
    } finally { rmSync(join(root, "app/src/paths.rs"), { force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("OUT_DIR includes are accepted only from a package with its own build script (#414)", () => {
  const generated = 'pub static FONTS: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/fonts.bin"));\n'
    + 'include!(concat!(env!("OUT_DIR"), "/i18n_catalogs.rs",));\nconst C: &str = include_str! { concat!(env!("OUT_DIR"), "/credits.txt") };\n';
  const files = { "Cargo.toml": '[workspace]\nmembers=["text", "plain"]\n', "text/Cargo.toml": manifest("text"), "text/build.rs": "fn main() {}",
    "text/src/lib.rs": generated, "plain/Cargo.toml": manifest("plain"), "plain/src/lib.rs": "" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const text = pkg(root, "text", "text", [target(root, "text/src/lib.rs", "text"), target(root, "text/build.rs", "build-script-build", "custom-build", false)]);
    const output = metadata(root, [text, pkg(root, "plain", "plain")]);
    const accepted = analyzeRustMetadata(context, output);
    assert.deepEqual(accepted.blockers, []);
    // The generated name is neither an asset nor a literal path read; the build script's crate is already conservative.
    assert.ok(!accepted.assetPaths.some(path => /fonts\.bin|i18n|credits/.test(path)));
    assert.ok(accepted.edges.some(edge => edge.from === "text/Cargo.toml" && edge.to === "plain/Cargo.toml"));
    const computed = (reason: string) => /Rust computed includes/.test(reason);
    // The same include in a package without a build script, in a doctest, or in any other computed shape still blocks.
    writeFileSync(join(root, "plain/src/lib.rs"), generated);
    assert.ok(analyzeRustMetadata(context, output).blockers.some(computed));
    writeFileSync(join(root, "plain/src/lib.rs"), "");
    for (const source of ['/// ```\n/// include!(concat!(env!("OUT_DIR"), "/x.rs"));\n/// ```\npub fn f() {}\n',
      'include!(concat!(env!("OUT_DIR"), "/.", "./x.rs"));', 'include!(concat!(env!("OUT_DIR"), "/../x.rs"));', 'include!(concat!(env!("CARGO_MANIFEST_DIR"), "/x.rs"));',
      'include!(concat!(env!("OUT_DIR"), NAME));', 'include!(concat!(env!("OUT_DIR"), "/x.rs") ;']) {
      writeFileSync(join(root, "text/src/lib.rs"), source);
      assert.ok(analyzeRustMetadata(context, output).blockers.some(computed), source);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an OUT_DIR include inside a local macro is accepted when every call passes a safe literal", () => {
  // PhotoCraft crates/text/src/fonts.rs: fonts deflated by build.rs, named through a macro argument.
  const fonts = 'macro_rules! bundled_font {\n    ($file:literal) => {\n        include_bytes!(concat!(env!("OUT_DIR"), "/fonts/", $file, ".deflate"))\n    };\n}\n'
    + 'pub static A: &[u8] = bundled_font!("Inter-Regular.ttf");\npub static B: &[u8] = bundled_font!("JetBrainsMono-Regular.ttf");\n#[cfg(test)]\nmod tests;\n';
  const files = { "Cargo.toml": '[workspace]\nmembers=["text", "plain"]\n', "text/Cargo.toml": manifest("text"), "text/build.rs": "fn main() {}",
    "text/src/lib.rs": fonts, "text/src/tests.rs": '#[test] fn t() { let _ = bundled_font!("Inter-Regular.ttf"); }\n', "plain/Cargo.toml": manifest("plain"), "plain/src/lib.rs": "" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const text = pkg(root, "text", "text", [target(root, "text/src/lib.rs", "text"), target(root, "text/build.rs", "build-script-build", "custom-build", false)]);
    const output = metadata(root, [text, pkg(root, "plain", "plain")]);
    assert.deepEqual(analyzeRustMetadata(context, output).blockers, []);
    const computed = (reason: string) => /Rust computed includes/.test(reason);
    const blocks = (path: string, source: string) => {
      const before = readFileSync(join(root, path), "utf8");
      writeFileSync(join(root, path), source);
      try { assert.ok(analyzeRustMetadata(context, output).blockers.some(computed), source); } finally { writeFileSync(join(root, path), before); }
    };
    // A call anywhere that could leave OUT_DIR or is not a plain literal; a rename through `use`.
    blocks("text/src/tests.rs", '#[test] fn t() { let _ = bundled_font!("../../../src/secret"); }\n');
    blocks("text/src/tests.rs", "#[test] fn t() { let _ = bundled_font!(NAME); }\n");
    blocks("text/src/tests.rs", "use crate::bundled_font as font;\n");
    // An exported macro expands in its caller's crate; a metavariable not bound as a literal; no build script.
    blocks("text/src/lib.rs", `#[macro_export]\n${fonts}`);
    blocks("text/src/lib.rs", fonts.replace("$file:literal", "$file:expr"));
    blocks("plain/src/lib.rs", fonts.replace("#[cfg(test)]\nmod tests;\n", ""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("doctest code is scanned like other Rust code; prose and other languages are not", () => {
  const files = { "Cargo.toml": '[workspace]\nmembers=["app", "other"]\n', "app/Cargo.toml": manifest("app"), "app/src/lib.rs": "",
    "other/Cargo.toml": manifest("other"), "other/src/lib.rs": "" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const output = metadata(root, [pkg(root, "app", "app"), pkg(root, "other", "other")]);
    const scan = (source: string) => {
      writeFileSync(join(root, "app/src/lib.rs"), source);
      const result = analyzeRustMetadata(context, output);
      return { blockers: result.blockers, other: result.edges.some(edge => edge.from === "app/Cargo.toml" && edge.to === "other/Cargo.toml") };
    };
    // Rustdoc runs these from the crate directory, so a change to `other` must run app's doctests.
    for (const source of [
      '/// ```\n/// let b = std::fs::read_to_string("../other/src/lib.rs").unwrap();\n/// ```\npub fn documented() {}\n',
      '//! ```no_run\n//! # use std::fs;\n//! let _ = fs::read_dir("../other");\n//! ```\n',
      '/**\n * ```\n * let b = std::fs::read_to_string("../other/src/lib.rs").unwrap();\n * ```\n */\npub fn documented() {}\n',
      '/// Reads its neighbour:\n///\n///     let b = std::fs::read_to_string("../other/src/lib.rs").unwrap();\npub fn documented() {}\n',
    ]) assert.deepEqual(scan(source), { blockers: [], other: true }, source);
    for (const source of ['/// ```\n/// let b = include_str!("../../other/src/lib.rs");\n/// ```\npub fn documented() {}\n',
      '/// ```\n/// include!(concat!(env!("OUT_DIR"), "/generated.rs"));\n/// ```\npub fn documented() {}\n']) {
      assert.ok(scan(source).blockers.some(reason => /Rust (?:computed includes|include outside)/.test(reason)), source);
    }
    // Prose, other-language blocks and plain comments name no inputs.
    for (const source of ['/// Don\'t read "../other" here; see `fs::read_dir("../other")`.\npub fn documented() {}\n',
      '/// ```text\n/// include_str!("../../other/src/lib.rs")\n/// ```\n/// ```toml\n/// path = "../other"\n/// ```\npub fn documented() {}\n',
      '// ```\n// let b = std::fs::read_to_string("../other/src/lib.rs");\n// ```\npub fn plain() {}\n']) {
      assert.deepEqual(scan(source), { blockers: [], other: false }, source);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ordinary Rust code no longer blocks: fs, process, unsafe, extern crate and metadata fields", () => {
  const source = `extern crate alloc;
use std::fs::{self, File};
use std::io::Read;
use std::process;
pub struct Entry { pub metadata: u64, pub include: bool }
pub fn load(path: &std::path::Path) -> std::io::Result<String> {
    if !path.exists() || !path.is_file() { process::exit(2); }
    let mut text = String::new();
    File::open(path)?.read_to_string(&mut text)?;
    let _ = fs::metadata(path)?.len();
    Ok(text)
}
pub fn first(bytes: &[u8]) -> u8 { unsafe { *bytes.get_unchecked(0) } }
extern "C" { fn abs(input: i32) -> i32; }
pub fn magnitude(value: i32) -> i32 { unsafe { abs(value) } }
#[cfg(test)]
mod tests {
    #[test] fn reads_fixture() { assert!(std::fs::read_to_string("tests/data/input.txt").is_ok()); }
    #[test] fn content_type() { assert_eq!("application/json", "application/json"); }
}
`;
  const files = { "Cargo.toml": '[workspace]\nmembers=["app", "other"]\n', "app/Cargo.toml": manifest("app"), "app/src/lib.rs": source,
    "app/tests/data/input.txt": "x", "other/Cargo.toml": manifest("other"), "other/src/lib.rs": "" };
  const root = fixture(files);
  try {
    const result = analyzeRustMetadata({ repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) }, metadata(root, [pkg(root, "app", "app"), pkg(root, "other", "other")]));
    assert.deepEqual(result.blockers, []);
    assert.ok(!result.edges.some(edge => edge.from === "app/Cargo.toml" && edge.to === "other/Cargo.toml"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("literal paths from the workspace root reach the crate they name", () => {
  const files = { "Cargo.toml": '[workspace]\nmembers=["crates/app", "crates/other", "crates/third"]\n',
    ".cargo/config.toml": '[env]\nCARGO_WORKSPACE_DIR = { value = "", relative = true }\n',
    "crates/app/Cargo.toml": manifest("app"), "crates/app/src/lib.rs": "", "crates/other/Cargo.toml": manifest("other"), "crates/other/src/lib.rs": "",
    "crates/third/Cargo.toml": manifest("third"), "crates/third/src/lib.rs": "" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const output = metadata(root, [pkg(root, "crates/app", "app"), pkg(root, "crates/other", "other"), pkg(root, "crates/third", "third")]);
    const reads = (source: string) => {
      writeFileSync(join(root, "crates/app/src/lib.rs"), source);
      const result = analyzeRustMetadata(context, output);
      assert.deepEqual(result.blockers, [], source);
      // A `#[test]` function reads for the crate's unit-test target only; library code reads for the crate.
      const library = result.edges.filter(edge => edge.from === "crates/app/Cargo.toml" && edge.kind === "reads").map(edge => edge.to).sort();
      const tests = result.edges.filter(edge => edge.from === "crates/app/src/lib.rs" && edge.kind === "test-reads").map(edge => edge.to).sort();
      return [...library.map(to => `crate ${to}`), ...tests.map(to => `test ${to}`)];
    };
    assert.deepEqual(reads('pub fn header() -> String { std::fs::read_to_string(std::path::Path::new(env!("CARGO_WORKSPACE_DIR")).join("crates/other/src/lib.rs")).unwrap() }'), ["crate crates/other/Cargo.toml"]);
    assert.deepEqual(reads('#[test] fn header() { let p = std::path::Path::new(env!("CARGO_WORKSPACE_DIR")).join("crates/other/src/lib.rs"); std::fs::read_to_string(p).unwrap(); }'), ["test crates/other/Cargo.toml"]);
    assert.deepEqual(reads('#[test] fn all() { let _ = std::fs::read_dir(concat!(env!("CARGO_WORKSPACE_DIR"), "crates/")); }'), ["test crates/other/Cargo.toml", "test crates/third/Cargo.toml"]);
    assert.deepEqual(reads('#[cfg(test)]\nmod tests { #[test] fn all() { let _ = std::fs::read_dir("../third"); } }\npub fn value() {}'), ["test crates/third/Cargo.toml"]);
    // The root itself, or a path that only makes sense inside the crate, is not a read of another crate.
    assert.deepEqual(reads('#[test] fn local() { let _ = std::fs::read("tests/data/input.bin"); let _ = format!("{}/{}", "a", "b"); let _ = std::path::Path::new("/"); }'), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("registry dependencies narrow; local outside path dependencies, symlinked modules and discovery-excluded Rust sources fail closed", (t) => {
  const files = { "Cargo.toml": manifest("app"), "src/lib.rs": "mod helper;", "src/helper.rs": "pub fn helper() {}" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const app = pkg(root, "", "app");
    const external = { ...pkg(root, "registry/glob", "glob"), source: "registry+https://github.com/rust-lang/crates.io-index" };
    // Locked registry dependencies, including build scripts and procedural macros, do not block.
    const serdeDerive = { ...pkg(root, "registry/serde_derive", "serde_derive", [target(root, "registry/serde_derive/src/lib.rs", "serde_derive", "proc-macro")]), source: "registry+https://github.com/rust-lang/crates.io-index" };
    const libc = { ...pkg(root, "registry/libc", "libc", [target(root, "registry/libc/src/lib.rs", "libc"), target(root, "registry/libc/build.rs", "build-script-build", "custom-build", false)]), source: "registry+https://github.com/rust-lang/crates.io-index" };
    const registry = analyzeRustMetadata(context, metadata(root, [app, external, serdeDerive, libc], { workspace_members: [app.id] }));
    assert.deepEqual(registry.blockers, []);
    // A local path dependency outside the workspace has no modelled ownership.
    const local = analyzeRustMetadata(context, metadata(root, [app, pkg(root, "../vendor/local", "local")], { workspace_members: [app.id] }));
    assert.ok(local.blockers.includes("Local Cargo path dependencies outside the workspace require full validation: local"));
    const hidden = analyzeRustMetadata({ ...context, files: context.files.filter(file => file !== "src/helper.rs") }, metadata(root, [app]));
    assert.ok(hidden.blockers.some(reason => reason.includes("Incomplete Rust source inventory")));
    try { symlinkSync(join(root, "src/helper.rs"), join(root, "src/alias.rs")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { t.diagnostic("symlink privilege unavailable"); return; } throw error; }
    const alias = analyzeRustMetadata(context, metadata(root, [app]));
    assert.ok(alias.blockers.some(reason => reason.includes("Incomplete Rust source inventory")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("local path packages inside the repository are unmodelled boundaries; dependencies through them are followed", () => {
  // a -> vendor/bridge (a local path package outside the workspace) -> b; c is independent.
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers = ["a", "b", "c"]\nexclude = ["vendor"]\n',
    "vendor/bridge/Cargo.toml": manifest("bridge"), "vendor/bridge/src/lib.rs": "pub fn bridge() -> u8 { b::value() }" };
  for (const name of ["a", "b", "c"]) Object.assign(files, { [`${name}/Cargo.toml`]: manifest(name), [`${name}/src/lib.rs`]: "pub fn value() -> u8 { 1 }" });
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const [a, b, c] = ["a", "b", "c"].map(name => pkg(root, name, name));
    const bridge = pkg(root, "vendor/bridge", "bridge");
    const analyze = (bridgePackage: CargoPackage) => {
      const packages = [a!, b!, c!, bridgePackage];
      return analyzeRustMetadata(context, metadata(root, packages, { workspace_members: [a!.id, b!.id, c!.id],
        resolve: { nodes: [{ id: a!.id, dependencies: [bridgePackage.id] }, { id: bridgePackage.id, dependencies: [b!.id] }, { id: b!.id, dependencies: [] }, { id: c!.id, dependencies: [] }] } }));
    };
    const result = analyze(bridge);
    assert.deepEqual(result.blockers, []);
    // The bridge's files are not modelled sources, so a change to one keeps the full suite.
    assert.ok(!result.sourcePaths.includes("vendor/bridge/src/lib.rs"));
    const tests = new Set(result.testFiles);
    const graph = hydrateDependencyGraph({ nodes: result.sourcePaths.map(path => ({ path, isSource: true, isAsset: false, isTest: tests.has(path), isEntryPoint: false })), edges: result.edges } as unknown as DependencyGraph, root);
    assert.deepEqual(graph.transitiveDependentsOf("b/src/lib.rs").filter(path => tests.has(path)), ["a/src/lib.rs"]);
    assert.deepEqual(graph.transitiveDependentsOf("c/src/lib.rs").filter(path => tests.has(path)), []);
    // A bridge whose code may read other crates' files (a build script, a path literal, climbing out
    // of its directory, running Cargo) makes a depend on every workspace crate.
    const opaque = (source: string, extraTargets: ReturnType<typeof target>[] = []) => {
      writeFileSync(join(root, "vendor/bridge/src/lib.rs"), source);
      const opaqueResult = analyze({ ...bridge, targets: [...bridge.targets, ...extraTargets] });
      assert.deepEqual(opaqueResult.blockers, []);
      // b stays a code dependency of a, so what reaches b through its own dependencies reaches a too.
      assert.ok(opaqueResult.edges.some(edge => edge.from === "a/Cargo.toml" && edge.to === "b/Cargo.toml" && edge.kind === "import"));
      return [...new Set(opaqueResult.edges.filter(edge => edge.from === "a/Cargo.toml" && edge.to.endsWith("Cargo.toml")).map(edge => edge.to))].sort();
    };
    assert.deepEqual(opaque("pub fn bridge() {}"), ["b/Cargo.toml"]);
    assert.deepEqual(opaque("pub fn bridge() {}", [target(root, "vendor/bridge/build.rs", "build-script-build", "custom-build", false)]), ["b/Cargo.toml", "c/Cargo.toml"]);
    assert.deepEqual(opaque('pub const DATA: &str = "../../c/src/lib.rs";'), ["b/Cargo.toml", "c/Cargo.toml"]);
    assert.deepEqual(opaque('use std::path::Path;\npub fn up() { let _ = Path::new(env!("CARGO_MANIFEST_DIR")).parent(); }'), ["b/Cargo.toml", "c/Cargo.toml"]);
    assert.deepEqual(opaque('pub fn run() { std::process::Command::new("cargo"); }'), ["b/Cargo.toml", "c/Cargo.toml"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("local path packages inside the repository record their readers, reached or not", () => {
  // a -> vendor/bridge -> b, and vendor/loose is reached by no member. Before 2026-11-18 a bridge was
  // only scanned to decide whether it was opaque, so a docs change could select nothing even though
  // a's tests call bridge code that reads the docs.
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers = ["a", "b"]\nexclude = ["vendor"]\n',
    "vendor/bridge/Cargo.toml": manifest("bridge"), "vendor/bridge/src/lib.rs": "pub fn bridge() -> u8 { b::value() }",
    "vendor/bridge/build.rs": "fn main() {}",
    "vendor/loose/Cargo.toml": manifest("loose"), "vendor/loose/src/lib.rs": "pub fn loose() {}" };
  for (const name of ["a", "b"]) Object.assign(files, { [`${name}/Cargo.toml`]: manifest(name), [`${name}/src/lib.rs`]: "pub fn value() -> u8 { 1 }" });
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const [a, b] = ["a", "b"].map(name => pkg(root, name, name));
    const bridge = pkg(root, "vendor/bridge", "bridge");
    const loose = pkg(root, "vendor/loose", "loose");
    const analyze = (bridgeSource: string, looseSource = "pub fn loose() {}", bridgeTargets: ReturnType<typeof target>[] = []) => {
      writeFileSync(join(root, "vendor/bridge/src/lib.rs"), bridgeSource);
      writeFileSync(join(root, "vendor/loose/src/lib.rs"), looseSource);
      const bridgePackage = { ...bridge, targets: [...bridge.targets, ...bridgeTargets] };
      const result = analyzeRustMetadata(context, metadata(root, [a!, b!, bridgePackage, loose], { workspace_members: [a!.id, b!.id],
        resolve: { nodes: [{ id: a!.id, dependencies: [bridgePackage.id] }, { id: bridgePackage.id, dependencies: [b!.id] }, { id: b!.id, dependencies: [] }, { id: loose.id, dependencies: [] }] } }));
      assert.deepEqual(result.blockers, []);
      return result;
    };
    const plain = analyze("pub fn bridge() -> u8 { b::value() }");
    assert.deepEqual(plain.rustDocumentationReaders ?? [], []);
    const docs = analyze('pub fn guide() -> String { std::fs::read_to_string("docs/guide.md").unwrap() }');
    assert.ok(docs.rustDocumentationReaders?.includes("vendor/bridge/src/lib.rs"), JSON.stringify(docs.rustDocumentationReaders));
    const build = analyze("pub fn bridge() {}", "pub fn loose() {}", [target(root, "vendor/bridge/build.rs", "build-script-build", "custom-build", false)]);
    assert.ok(build.rustDocumentationReaders?.includes("vendor/bridge/build.rs"), JSON.stringify(build.rustDocumentationReaders));
    // The same holds for a local package no member reaches: a member could still reach it later
    // through a path no metadata shows, and the cost is only a full run for docs changes.
    const looseDocs = analyze("pub fn bridge() {}", 'pub fn guide() -> String { std::fs::read_to_string("docs/guide.md").unwrap() }');
    assert.ok(looseDocs.rustDocumentationReaders?.includes("vendor/loose/src/lib.rs"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a bridge with #[path] modules is opaque, wherever its module base resolves", () => {
  // rustc reads `mod inner { #[path = "y.rs"] mod y; }` in util.rs (neither a crate root nor mod.rs)
  // from a directory the scan does not model, so the bridge must make a depend on every crate.
  const files: Record<string, string> = { "Cargo.toml": '[workspace]\nmembers = ["a", "c"]\nexclude = ["vendor"]\n',
    "vendor/bridge/Cargo.toml": manifest("bridge"), "vendor/bridge/src/lib.rs": "mod util;",
    "vendor/bridge/src/util.rs": 'mod inner { #[path = "y.rs"] mod y; }' };
  for (const name of ["a", "c"]) Object.assign(files, { [`${name}/Cargo.toml`]: manifest(name), [`${name}/src/lib.rs`]: "pub fn value() -> u8 { 1 }" });
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const [a, c] = ["a", "c"].map(name => pkg(root, name, name));
    const bridge = pkg(root, "vendor/bridge", "bridge");
    const result = analyzeRustMetadata(context, metadata(root, [a!, c!, bridge], { workspace_members: [a!.id, c!.id],
      resolve: { nodes: [{ id: a!.id, dependencies: [bridge.id] }, { id: bridge.id, dependencies: [] }, { id: c!.id, dependencies: [] }] } }));
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(result.edges.filter(edge => edge.from === "a/Cargo.toml" && edge.to.endsWith("Cargo.toml")).map(edge => edge.to).sort(), ["c/Cargo.toml"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Cargo rejects symlink escapes and duplicate target source identities", (t) => {
  const files = { "Cargo.toml": manifest("root"), "src/lib.rs": "" };
  const root = fixture(files);
  const outside = fixture({ "escape.rs": "" });
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const p = pkg(root, "", "root");
    const duplicate = analyzeRustMetadata(context, metadata(root, [{ ...p, targets: [...p.targets, target(root, "src/lib.rs", "other", "bin")] }]));
    assert.ok(duplicate.blockers.some(reason => reason.includes("Multiple Cargo test targets")));
    try { symlinkSync(join(outside, "escape.rs"), join(root, "escape.rs")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") { t.diagnostic("symlink privilege unavailable; duplicate-target check completed"); return; }
      throw error;
    }
    const escaped = analyzeRustMetadata({ ...context, files: [...context.files, "escape.rs"] }, metadata(root, [{ ...p, targets: [target(root, "escape.rs", "escaped")] }]));
    assert.ok(escaped.blockers.some(reason => reason.includes("unavailable, external")));
    assert.deepEqual(escaped.testFiles, []);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

const cargoAvailable = spawnSync("cargo", ["--version"], { encoding: "utf8", windowsHide: true }).status === 0;
const hostTriple = /^host:\s*(\S+)/m.exec(spawnSync("rustc", ["-vV"], { encoding: "utf8", windowsHide: true }).stdout ?? "")?.[1] ?? "x86_64-unknown-linux-gnu";
// Windows can hold the test executables Cargo just ran (or an antivirus scan of them) open for a moment
// after they exit, so removing a built fixture fails with EPERM or EBUSY. Retry, as rimraf does.
const BUILT_FIXTURE = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 } as const;
/** A cold `cargo test` build of a small workspace can take over a minute on a hosted Windows runner. A
 * spawnSync timeout kills cargo but not the rustc processes it started, which then keep the fixture
 * locked, so the cleanup error hid the timeout (#253, `check (windows-latest, 24)`). */
const CARGO_BUILD_TIMEOUT = 300_000;
for (const nested of [false, true]) test(`Cargo executable maps ${nested ? "nested" : "two-member"} workspace without modifying manifests`, { skip: !cargoAvailable }, () => {
  const child = nested ? "parent/child" : "child";
  const files = { "Cargo.toml": `[workspace]\nmembers = ["parent", "${child}"]\nresolver = "2"\n`, "parent/Cargo.toml": manifest("parent"),
    "parent/src/lib.rs": "#[cfg(test)] mod tests { #[test] fn works() {} }", [`${child}/Cargo.toml`]: manifest("child"), [`${child}/src/lib.rs`]: "", [`${child}/tests/check.rs`]: "#[test] fn works() {}" };
  const root = fixture(files);
  try {
    assert.equal(spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: root, encoding: "utf8", windowsHide: true }).status, 0);
    const lock = readFileSync(join(root, "Cargo.lock"), "utf8");
    const result = rustAdapter.analyze({ repoPath: root, files: [...Object.keys(files), "Cargo.lock"], profile: analyzeRepository({ repoPath: root }) });
    assert.deepEqual(result.blockers, []);
    assert.equal(result.testPackages[`${child}/tests/check.rs`], "child");
    assert.equal(result.rustAllMembersTested, true);
    assert.equal(readFileSync(join(root, "Cargo.toml"), "utf8"), files["Cargo.toml"]);
    assert.equal(readFileSync(join(root, "Cargo.lock"), "utf8"), lock);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Cargo executable maps a single crate", { skip: !cargoAvailable }, () => {
  const files = { "Cargo.toml": manifest("single"), "src/lib.rs": "#[cfg(test)] mod tests { #[test] fn works() {} }", "tests/api.rs": "#[test] fn works() {}" };
  const root = fixture(files);
  try {
    assert.equal(spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: root, encoding: "utf8", windowsHide: true }).status, 0);
    const lock = readFileSync(join(root, "Cargo.lock"), "utf8");
    const result = rustAdapter.analyze({ repoPath: root, files: [...Object.keys(files), "Cargo.lock"], profile: analyzeRepository({ repoPath: root }) });
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(result.testPackages, { "src/lib.rs": "single", "tests/api.rs": "single" });
    assert.equal(readFileSync(join(root, "Cargo.lock"), "utf8"), lock);
  } finally { rmSync(root, BUILT_FIXTURE); }
});

test("Cargo executable includes optional and dev-dependencies without changing Cargo.lock", { skip: !cargoAvailable }, () => {
  const files = { "Cargo.toml": '[workspace]\nmembers=["leaf", "consumer", "app"]\nresolver="2"\n',
    "leaf/Cargo.toml": manifest("leaf"), "leaf/src/lib.rs": "pub fn leaf() {}",
    "consumer/Cargo.toml": manifest("consumer") + '\n[dependencies]\nleaf = { path = "../leaf", optional = true }\n', "consumer/src/lib.rs": '#[cfg(feature="leaf")] pub fn consumer() { leaf::leaf(); }',
    "app/Cargo.toml": manifest("app") + '\n[dev-dependencies]\nconsumer = { path = "../consumer" }\n', "app/src/lib.rs": "" };
  const root = fixture(files);
  try {
    assert.equal(spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: root, encoding: "utf8", windowsHide: true }).status, 0);
    const lock = readFileSync(join(root, "Cargo.lock"), "utf8");
    const result = rustAdapter.analyze({ repoPath: root, files: [...Object.keys(files), "Cargo.lock"], profile: analyzeRepository({ repoPath: root }) });
    assert.deepEqual(result.blockers, []);
    assert.ok(result.edges.some(edge => edge.from === "consumer/Cargo.toml" && edge.to === "leaf/Cargo.toml"));
    assert.ok(result.edges.some(edge => edge.from === "app/Cargo.toml" && edge.to === "consumer/Cargo.toml"));
    assert.equal(readFileSync(join(root, "Cargo.lock"), "utf8"), lock);
  } finally { rmSync(root, BUILT_FIXTURE); }
});

test("a member that shares its name with a dependency is named NAME@VERSION for Cargo", () => {
  const files = { "Cargo.toml": '[workspace]\nmembers=["dup", "app"]\n', "dup/Cargo.toml": manifest("dup"), "dup/src/lib.rs": "",
    "app/Cargo.toml": manifest("app"), "app/src/lib.rs": "" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const member = { ...pkg(root, "dup", "dup"), version: "0.2.0" };
    const older = { id: "registry+https://github.com/rust-lang/crates.io-index#dup@0.1.0", name: "dup", version: "0.1.0", source: "registry+https://github.com/rust-lang/crates.io-index",
      manifest_path: join(tmpdir(), "registry", "dup-0.1.0", "Cargo.toml"), targets: [target(tmpdir(), "registry/dup-0.1.0/src/lib.rs", "dup")], dependencies: [], features: {} };
    const app = pkg(root, "app", "app");
    const resolve = { nodes: [{ id: member.id, dependencies: [older.id] }, { id: older.id, dependencies: [] }, { id: app.id, dependencies: [] }] };
    const result = analyzeRustMetadata(context, metadata(root, [member, older, app], { workspace_members: [member.id, app.id], workspace_default_members: [member.id, app.id], resolve }));
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(result.testPackages, { "dup/src/lib.rs": "dup@0.2.0", "app/src/lib.rs": "app" });
    // Without a version, or with the same version, nothing can tell Cargo which one is meant.
    for (const version of [undefined, "0.1.0"]) {
      const unversioned = { ...member, version };
      const blocked = analyzeRustMetadata(context, metadata(root, [unversioned, older, app], { workspace_members: [member.id, app.id], workspace_default_members: [member.id, app.id], resolve }));
      assert.ok(blocked.blockers.some(reason => reason.includes("Cargo package dup has no unambiguous package specification")), String(version));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Cargo executable runs a member that shares its name with a Git dependency", { skip: !cargoAvailable || spawnSync("git", ["--version"]).status !== 0 }, () => {
  const upstream = mkdtempSync(join(tmpdir(), "diffci-rust-git-"));
  const files = { "Cargo.toml": '[workspace]\nmembers=["dup", "app"]\nresolver="2"\n', "dup/src/lib.rs": "#[cfg(test)] mod t { #[test] fn ok() {} }",
    "dup/Cargo.toml": '[package]\nname = "dup"\nversion = "0.2.0"\nedition = "2021"\n\n[dependencies]\n'
      + `old = { package = "dup", git = "${pathToFileURL(upstream).href}", default-features = false }\n`,
    "app/Cargo.toml": manifest("app") + '\n[dependencies]\ndup = { path = "../dup" }\n', "app/src/lib.rs": "" };
  const root = fixture(files);
  try {
    writeFileSync(join(upstream, "Cargo.toml"), '[package]\nname = "dup"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ndefault = ["std"]\nstd = []\n');
    mkdirSync(join(upstream, "src")); writeFileSync(join(upstream, "src/lib.rs"), "");
    const git = (...args: string[]) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: upstream, windowsHide: true }).status, 0, args.join(" "));
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "init");
    assert.equal(spawnSync("cargo", ["generate-lockfile"], { cwd: root, encoding: "utf8", windowsHide: true }).status, 0);
    const result = rustAdapter.analyze({ repoPath: root, files: [...Object.keys(files), "Cargo.lock"], profile: analyzeRepository({ repoPath: root }) });
    assert.deepEqual(result.blockers, []);
    assert.equal(result.testPackages["dup/src/lib.rs"], "dup@0.2.0");
    const run = spawnSync("cargo", ["test", "--offline", "--locked", "-p", result.testPackages["dup/src/lib.rs"]!], { cwd: root, encoding: "utf8", windowsHide: true });
    assert.equal(run.status, 0, run.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(upstream, { recursive: true, force: true }); }
});

test("Cargo configuration cannot silently change the metadata command or build context", () => {
  const files = { "Cargo.toml": manifest("app"), "src/lib.rs": "", ".cargo/config.toml": '[build]\nrustc-wrapper = "./wrapper"\n' };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    assert.ok(rustAdapter.analyze(context).blockers.some(reason => reason.includes("Custom Cargo configuration")));
    assert.ok(analyzeRustMetadata(context, metadata(root, [pkg(root, "", "app")])).blockers.some(reason => reason.includes("Custom Cargo configuration")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Cargo feature-unified unit tests are recorded per crate instead of blocking the repository", { skip: !cargoAvailable }, () => {
  const files = { "Cargo.toml": '[workspace]\nmembers=["a", "b", "c"]\nresolver="2"\n',
    "a/Cargo.toml": manifest("a") + '\n[features]\nextra=[]\n', "a/src/lib.rs": '#[cfg(all(test, feature="extra"))]\n#[test]\nfn feature_unified_test() {}\n',
    "b/Cargo.toml": manifest("b") + '\n[dependencies]\na={path="../a",features=["extra"]}\n', "b/src/lib.rs": "",
    "c/Cargo.toml": manifest("c"), "c/src/lib.rs": "#[cfg(test)] mod tests { #[test] fn works() {} }" };
  const root = fixture(files);
  try {
    assert.equal(spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: root, encoding: "utf8", windowsHide: true }).status, 0);
    const full = spawnSync("cargo", ["test", "--offline", "--locked", "--", "--list"], { cwd: root, encoding: "utf8", windowsHide: true, timeout: CARGO_BUILD_TIMEOUT });
    assert.equal(full.status, 0, full.stderr);
    assert.match(full.stdout, /feature_unified_test: test/);
    const result = rustAdapter.analyze({ repoPath: root, files: [...Object.keys(files), "Cargo.lock"], profile: analyzeRepository({ repoPath: root }) });
    assert.deepEqual(result.blockers, []);
    // Testing `a` alone would drop its `extra` feature; `b` sees `a` exactly as the full run does.
    assert.deepEqual(result.rustFeatureCoverage, { deficits: { a: ["a v0.1.0"] }, units: [{ crates: ["a", "b"], covers: ["a v0.1.0"] }, { crates: ["b"], covers: ["a v0.1.0"] }] });
  } finally { rmSync(root, BUILT_FIXTURE); }
});

test("literal #[path] modules inside their crate narrow; other path attributes still fall back", () => {
  const lib = '#[cfg_attr(unix, path = "sys/unix.rs")]\n#[cfg_attr(windows, path = "sys/windows.rs")]\n#[allow(dead_code)]\npub(crate) mod sys;\n'
    + 'mod a { #[path = "inner.rs"] pub mod b; }\n#[path = "../shared/x.rs"] mod shared;\n';
  const files = { "Cargo.toml": '[workspace]\nmembers = ["app", "other"]\n', "app/Cargo.toml": manifest("app"), "app/src/lib.rs": lib,
    "app/src/sys/unix.rs": "", "app/src/sys/windows.rs": "", "app/src/a/inner.rs": "", "app/shared/x.rs": "", "app/src/plain.rs": "",
    "other/Cargo.toml": manifest("other"), "other/src/lib.rs": "" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const output = metadata(root, [pkg(root, "app", "app"), pkg(root, "other", "other")]);
    const result = analyzeRustMetadata(context, output);
    assert.deepEqual(result.blockers, []);
    for (const module of ["app/src/sys/unix.rs", "app/src/sys/windows.rs", "app/src/a/inner.rs", "app/shared/x.rs"]) {
      assert.ok(result.sourcePaths.includes(module), module);
      assert.ok(result.edges.some(edge => edge.from === "app/src/lib.rs" && edge.to === module), module);
    }
    assert.ok(!result.edges.some(edge => edge.from === "app/Cargo.toml" && edge.to === "other/Cargo.toml"));
    // A path module outside the target's tree makes its own directory part of the inventory.
    writeFileSync(join(root, "app/shared/untracked.rs"), "");
    assert.ok(analyzeRustMetadata(context, output).blockers.some(reason => reason.includes("Incomplete Rust source inventory")));
    rmSync(join(root, "app/shared/untracked.rs"));
    for (const [file, source] of [
      ["app/src/lib.rs", '#[path = "../../missing/lib.rs"] mod external;'], ["app/src/lib.rs", '#[path = "missing.rs"] mod missing;'],
      ["app/src/lib.rs", '#[path = "sys"] mod sys { mod unix; }'], ["app/src/lib.rs", '#![path = "sys/unix.rs"]'],
      ["app/src/lib.rs", '#[path = concat!("sys/", "unix.rs")] mod sys;'], ["app/src/lib.rs", '#[doc(path = "sys/unix.rs")] mod sys;'],
      // Inside an inline module of a file that is not a crate root or mod.rs, the base depends on how it was loaded.
      ["app/src/plain.rs", 'mod q { #[path = "../sys/unix.rs"] mod z; }'],
    ]) {
      writeFileSync(join(root, file), source);
      assert.ok(analyzeRustMetadata(context, output).blockers.some(reason => /Rust (?:computed includes|include outside)/.test(reason)), source);
      writeFileSync(join(root, file), file === "app/src/lib.rs" ? lib : "");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("symlinks outside module trees and linked non-Rust files do not block", (t) => {
  const files = { "Cargo.toml": '[workspace]\nmembers=["app"]\n', "app/Cargo.toml": manifest("app"), "app/src/lib.rs": "", "LICENSE": "MIT", "docs/guide.md": "" };
  const root = fixture(files);
  try {
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const output = metadata(root, [pkg(root, "app", "app")]);
    try {
      symlinkSync(join(root, "LICENSE"), join(root, "app/src/LICENSE"));
      symlinkSync(join(root, "docs"), join(root, "website"), process.platform === "win32" ? "junction" : undefined);
    } catch (error) {
      if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) { t.diagnostic("symlink privilege unavailable"); return; }
      throw error;
    }
    assert.deepEqual(analyzeRustMetadata(context, output).blockers, []);
    symlinkSync(join(root, "docs"), join(root, "app/src/linked"), process.platform === "win32" ? "junction" : undefined);
    assert.ok(analyzeRustMetadata(context, output).blockers.some(reason => reason.includes("Incomplete Rust source inventory")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Cargo configuration blocks only build-changing keys, wherever Cargo reads it", () => {
  const outer = mkdtempSync(join(tmpdir(), "diffci-rust-config-"));
  const root = join(outer, "repo");
  const saved = { CARGO_HOME: process.env.CARGO_HOME, RUSTDOCFLAGS: process.env.RUSTDOCFLAGS, CARGO_BUILD_TARGET: process.env.CARGO_BUILD_TARGET };
  try {
    const home = join(outer, "cargo-home");
    mkdirSync(home, { recursive: true });
    process.env.CARGO_HOME = home;
    delete process.env.RUSTDOCFLAGS; delete process.env.CARGO_BUILD_TARGET;
    const files = { "Cargo.toml": manifest("app"), "src/lib.rs": "", ".cargo/config.toml": '[alias]\nxtask = "run -p xtask --"\n[term]\ncolor = "always"\n' };
    for (const [file, content] of Object.entries(files)) { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), content); }
    const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
    const blocked = () => rustAdapter.analyze(context).blockers.some(reason => reason.includes("Custom Cargo configuration"));
    assert.deepEqual(analyzeRustMetadata(context, metadata(root, [pkg(root, "", "app")])).blockers, []);
    writeFileSync(join(home, "config.toml"), '[net]\nretry = 3\n[profile.test]\ndebug = false\n');
    assert.equal(blocked(), false);
    writeFileSync(join(home, "config.toml"), '[build]\nrustflags = ["--cfg", "custom"]\n');
    assert.equal(blocked(), true);
    rmSync(join(home, "config.toml"));
    mkdirSync(join(outer, ".cargo"));
    // A stanza for the host's own triple applies (with no rustc the host is unknown, which also blocks).
    writeFileSync(join(outer, ".cargo/config.toml"), `[target.${hostTriple}]\nrunner = "qemu"\n`);
    assert.equal(blocked(), true);
    rmSync(join(outer, ".cargo"), { recursive: true });
    for (const key of ["RUSTDOCFLAGS", "CARGO_BUILD_TARGET"] as const) {
      process.env[key] = key === "RUSTDOCFLAGS" ? "--cfg docsrs" : "wasm32-unknown-unknown";
      assert.equal(blocked(), true, key);
      delete process.env[key];
    }
    // TOML lets the same keys be quoted or written as an inline table; Cargo applies them all.
    for (const config of ['build = { rustflags = ["--cfg", "custom"] }\n', '"build".rustflags = ["--cfg", "custom"]\n',
      "[build]\n'rustflags' = ['--cfg', 'custom']\n", `["target".${hostTriple}]\nrunner = "qemu"\n`, `["target".'cfg(all())']\nrunner = "qemu"\n`,
      'unstable = { build-std = ["std"] }\n', 'patch = { crates-io = { serde = { path = "../serde" } } }\n']) {
      writeFileSync(join(home, "config.toml"), config);
      assert.equal(blocked(), true, config);
    }
    writeFileSync(join(home, "config.toml"), '"net".retry = 3\nterm = { color = "always" }\n');
    assert.equal(blocked(), false);
    rmSync(join(home, "config.toml"));
    writeFileSync(join(root, ".cargo/config.toml"), '[build]\nrustc-wrapper = "./wrapper"\n');
    assert.ok(analyzeRustMetadata(context, metadata(root, [pkg(root, "", "app")])).blockers.some(reason => reason.includes("Custom Cargo configuration")));
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(outer, { recursive: true, force: true });
  }
});

// Storytold's configurations (#412), comments shortened: WASM-only SIMD flags and MSVC-only linker flags.
const VECTORCRAFT_CONFIG = '[alias]\nxtask = "run --package xtask --"\n\n# WebAssembly SIMD for the web build. A RUSTFLAGS environment variable replaces\n# these flags.\n'
  + '[target.wasm32-unknown-unknown]\nrustflags = ["-C", "target-feature=+simd128"]\n';
const PHOTOCRAFT_CONFIG = '[alias]\nxtask = "run -p xtask --"\n# Archive and doctest jobs do not need the framework\'s lockfile checks.\nxtask-gate = "run --locked -p xtask --no-default-features -- ci"\n\n'
  + "# Delay-load opengl32.dll. Cargo joins these with `CARGO_TARGET_<triple>_RUSTFLAGS`; the app's and CLI's build.rs keep theirs.\n"
  + '[target.\'cfg(all(windows, target_env = "msvc"))\']\nrustflags = ["-Clink-arg=/DELAYLOAD:opengl32.dll", "-Clink-arg=delayimp.lib"]\n';
const LINUX: RustHost = { triple: "x86_64-unknown-linux-gnu", cfg: new Set(['target_arch="x86_64"', 'target_env="gnu"', 'target_family="unix"', 'target_os="linux"', "unix", 'target_feature="sse2"']) };
const MSVC: RustHost = { triple: "x86_64-pc-windows-msvc", cfg: new Set(['target_arch="x86_64"', 'target_env="msvc"', 'target_family="windows"', 'target_os="windows"', "windows"]) };

test("Cargo cfg target specs evaluate against the host, and unreadable ones stay unknown", () => {
  assert.equal(cfgMatches('cfg(all(windows, target_env = "msvc"))', LINUX), false);
  assert.equal(cfgMatches('cfg(all(windows, target_env = "msvc"))', MSVC), true);
  assert.equal(cfgMatches('cfg(any(unix, target_os = "macos"))', LINUX), true);
  assert.equal(cfgMatches('cfg(not(target_arch = "wasm32"))', LINUX), true);
  assert.equal(cfgMatches("cfg(all())", LINUX), true);
  assert.equal(cfgMatches("cfg(any())", LINUX), false);
  for (const spec of ["cfg(not(unix, windows))", "cfg(unix", "cfg(target_os = linux)", "cfg(unix) extra", "cfg(all(unix,,))", "unix"]) {
    assert.equal(cfgMatches(spec, LINUX), undefined, spec);
  }
});

test("target-specific Cargo configuration for another platform does not block the host (#412)", () => {
  // The two Storytold configurations no longer block a Linux CI host; each still blocks where it applies.
  assert.equal(cargoConfigChangesBuild(VECTORCRAFT_CONFIG, LINUX), false);
  assert.equal(cargoConfigChangesBuild(PHOTOCRAFT_CONFIG, LINUX), false);
  assert.equal(cargoConfigChangesBuild(PHOTOCRAFT_CONFIG, MSVC), true);
  assert.equal(cargoConfigChangesBuild(VECTORCRAFT_CONFIG.replace("wasm32-unknown-unknown", LINUX.triple), LINUX), true);
  // An unknown host (no rustc) keeps every target stanza.
  assert.equal(cargoConfigChangesBuild(VECTORCRAFT_CONFIG, undefined), true);
  assert.equal(cargoConfigChangesBuild(PHOTOCRAFT_CONFIG, undefined), true);
  for (const config of [
    // A spec this reader cannot evaluate, or a bare `[target]` table, may apply.
    "[target.'cfg(target_os = linux)']\nrustflags = []\n", "[target]\n", 'target = { wasm32-unknown-unknown = { rustflags = [] } }\n',
    // Host-wide build settings next to an inert stanza still block, before or after it.
    VECTORCRAFT_CONFIG + '[build]\nrustflags = ["--cfg", "custom"]\n', '[build]\ntarget = "wasm32-unknown-unknown"\n' + VECTORCRAFT_CONFIG,
    VECTORCRAFT_CONFIG + "[patch.crates-io]\nserde = { path = \"../serde\" }\n", 'paths = ["../local"]\n' + VECTORCRAFT_CONFIG,
    // Dotted keys reach the same tables; multi-line strings are not followed.
    `target.${LINUX.triple}.runner = "qemu"\n`, 'target.\'cfg(unix)\'.rustflags = ["--cfg", "x"]\n', '[alias]\nx = """\n[target.wasm32-unknown-unknown]\n"""\n',
  ]) assert.equal(cargoConfigChangesBuild(config, LINUX), true, config);
  for (const config of [
    "target.wasm32-unknown-unknown.runner = \"wasm-bindgen-test-runner\"\n", "[target.aarch64-apple-darwin]\nlinker = \"clang\" # macOS 'only'\n",
    // A multi-line array under an inert key cannot open a table.
    '[target.wasm32-unknown-unknown]\nrustflags = [\n  "-C",\n  "target-feature=+simd128",\n]\n[alias]\nb = "build"\n',
    '[build]\njobs = 4\ntarget-dir = "out"\n[net]\nretry = 3\n',
  ]) assert.equal(cargoConfigChangesBuild(config, LINUX), false, config);
});

test("CARGO_TARGET_<TRIPLE> compiler variables for another triple do not block the host", () => {
  assert.equal(compilerEnvironmentApplies("CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS", LINUX), false);
  assert.equal(compilerEnvironmentApplies("CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUNNER", LINUX), false);
  assert.equal(compilerEnvironmentApplies("CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS", LINUX), true);
  assert.equal(compilerEnvironmentApplies("CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS", MSVC), true);
  assert.equal(compilerEnvironmentApplies("CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS", undefined), true);
  assert.equal(compilerEnvironmentApplies("RUSTFLAGS", LINUX), true);
  assert.equal(compilerEnvironmentApplies("CARGO_TARGET_DIR", LINUX), false);
});

test("a rooted workspace with Storytold's target stanzas reaches metadata analysis on a Linux host (#412)", () => {
  for (const config of [VECTORCRAFT_CONFIG, PHOTOCRAFT_CONFIG]) {
    const files = { "Cargo.toml": '[workspace]\nmembers=["app", "other"]\n', ".cargo/config.toml": config,
      "app/Cargo.toml": manifest("app"), "app/src/lib.rs": "", "other/Cargo.toml": manifest("other"), "other/src/lib.rs": "" };
    const root = fixture(files);
    try {
      const context = { repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) };
      const output = metadata(root, [pkg(root, "app", "app"), pkg(root, "other", "other")]);
      assert.deepEqual(analyzeRustMetadata(context, output, undefined, LINUX).blockers, []);
      assert.ok(analyzeRustMetadata(context, output).blockers.some(reason => reason.includes("Custom Cargo configuration")));
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("a realistic Cargo workspace now narrows: build script, local derive crate, feature requests and file I/O", { skip: !cargoAvailable }, () => {
  const files: Record<string, string> = {
    "Cargo.toml": '[workspace]\nmembers = ["core", "derive", "cli", "server", "codegen"]\nresolver = "2"\n',
    "core/Cargo.toml": manifest("core") + '\n[features]\ndefault = ["std"]\nstd = []\nserde = []\n',
    "core/src/lib.rs": 'pub fn parse(text: &str) -> usize { text.len() }\n#[cfg(test)] mod tests { #[test] fn parses() { assert_eq!(super::parse("ab"), 2); } }\n',
    "derive/Cargo.toml": manifest("derive") + '\n[lib]\nproc-macro = true\n',
    "derive/src/lib.rs": 'extern crate proc_macro;\nuse proc_macro::TokenStream;\n#[proc_macro_derive(Named)]\npub fn named(_input: TokenStream) -> TokenStream { TokenStream::new() }\n',
    "cli/Cargo.toml": manifest("cli") + '\n[dependencies]\ncore = { path = "../core", default-features = false, features = ["serde"] }\nderive = { path = "../derive" }\n',
    "cli/src/lib.rs": 'use std::{fs, process};\npub fn run(path: &str) -> usize { match fs::read_to_string(path) { Ok(text) => core::parse(&text), Err(_) => process::exit(2) } }\npub fn first(bytes: &[u8]) -> u8 { unsafe { *bytes.get_unchecked(0) } }\n',
    "cli/tests/run.rs": '#[test] fn runs() { assert_eq!(cli::first(b"x"), b\'x\'); }\n',
    "server/Cargo.toml": manifest("server") + '\n[dependencies]\ncore = { path = "../core" }\n',
    "server/src/lib.rs": 'pub fn serve() -> usize { core::parse("ok") }\n#[cfg(test)] mod tests { #[test] fn serves() { assert_eq!(super::serve(), 2); } }\n',
    "codegen/Cargo.toml": manifest("codegen"), "codegen/build.rs": 'fn main() { println!("cargo:rerun-if-changed=build.rs"); }\n',
    "codegen/src/lib.rs": "#[cfg(test)] mod tests { #[test] fn generated() {} }\n",
  };
  const root = fixture(files);
  try {
    assert.equal(spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: root, encoding: "utf8", windowsHide: true }).status, 0);
    const result = rustAdapter.analyze({ repoPath: root, files: [...Object.keys(files), "Cargo.lock"], profile: analyzeRepository({ repoPath: root }) });
    assert.deepEqual(result.blockers, []);
    const tests = new Set(result.testFiles);
    const graph = hydrateDependencyGraph({ nodes: result.sourcePaths.map(path => ({ path, isSource: true, isAsset: false, isTest: tests.has(path), isEntryPoint: false })), edges: result.edges } as unknown as DependencyGraph, root);
    // A change to the server crate selects only it: not cli or core, and not codegen, whose build script
    // declares its only input (`rerun-if-changed=build.rs`).
    assert.deepEqual(graph.transitiveDependentsOf("server/src/lib.rs").filter(path => tests.has(path)), []);
    assert.deepEqual(graph.transitiveDependentsOf("derive/src/lib.rs").filter(path => tests.has(path)), ["cli/src/lib.rs", "cli/tests/run.rs"]);
    // cli asks for core without defaults; server keeps them. Testing either alone changes core's
    // features; a change to core selects core with all its dependents, which Cargo resolves exactly
    // like the full run.
    assert.deepEqual(result.rustFeatureCoverage?.deficits, { cli: ["core v0.1.0"], core: ["core v0.1.0"], server: ["core v0.1.0"] });
    assert.deepEqual(result.rustFeatureCoverage?.units, [{ crates: ["cli", "core", "server"], covers: ["core v0.1.0"] }]);
  } finally { rmSync(root, BUILT_FIXTURE); }
});

test("only crates plain cargo test covers are test targets (root package or default-members)", { skip: !cargoAvailable }, () => {
  for (const layout of ["root-package", "default-members"] as const) {
    const files: Record<string, string> = layout === "root-package"
      ? { "Cargo.toml": manifest("root") + '\n[workspace]\nmembers = ["member"]\n', "src/lib.rs": "#[cfg(test)] mod tests { #[test] fn root() {} }" }
      : { "Cargo.toml": '[workspace]\nmembers = ["root", "member"]\ndefault-members = ["root"]\nresolver = "2"\n', "root/Cargo.toml": manifest("root"), "root/src/lib.rs": "#[cfg(test)] mod tests { #[test] fn root() {} }" };
    Object.assign(files, { "member/Cargo.toml": manifest("member"), "member/src/lib.rs": "", "member/tests/api.rs": "#[test] fn member() {}" });
    const root = fixture(files);
    try {
      assert.equal(spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: root, encoding: "utf8", windowsHide: true }).status, 0);
      const full = spawnSync("cargo", ["test", "--offline", "--locked", "--", "--list"], { cwd: root, encoding: "utf8", windowsHide: true, timeout: CARGO_BUILD_TIMEOUT });
      assert.equal(full.status, 0, full.stderr);
      assert.doesNotMatch(full.stdout, /member: test/, layout);
      const result = rustAdapter.analyze({ repoPath: root, files: [...Object.keys(files), "Cargo.lock"], profile: analyzeRepository({ repoPath: root }) });
      assert.deepEqual(result.blockers, [], layout);
      assert.deepEqual(Object.values(result.testPackages), ["root"], layout);
      assert.equal(result.rustAllMembersTested, false, layout);
      assert.ok(result.sourcePaths.includes("member/src/lib.rs"), layout);
    } finally { rmSync(root, BUILT_FIXTURE); }
  }
});

test("Cargo metadata without default members falls back", () => {
  const files = { "Cargo.toml": manifest("app"), "src/lib.rs": "" };
  const root = fixture(files);
  try {
    const app = pkg(root, "", "app");
    const output = JSON.stringify({ ...JSON.parse(metadata(root, [app])), workspace_default_members: undefined });
    const result = analyzeRustMetadata({ repoPath: root, files: Object.keys(files), profile: analyzeRepository({ repoPath: root }) }, output);
    assert.ok(result.blockers.some(reason => reason.includes("without default workspace members")));
    assert.deepEqual(result.testFiles, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a required-feature target keeps its package whole, so the selected command runs what plain cargo test runs", { skip: !cargoAvailable }, () => {
  // `gated` has an always-on integration test and one that needs the `extra` feature, which only the
  // `enabler` crate turns on. The full run enables it (feature unification across the workspace);
  // `cargo test -p gated` alone does not, and the feature check must catch that.
  for (const enabled of [false, true]) {
    const files: Record<string, string> = {
      "Cargo.toml": '[workspace]\nmembers = ["gated", "other"' + (enabled ? ', "enabler"' : "") + ']\nresolver = "2"\n',
      "gated/Cargo.toml": manifest("gated") + '\n[features]\nextra = []\n\n[[test]]\nname = "needs_extra"\nrequired-features = ["extra"]\n',
      "gated/src/lib.rs": "pub fn value() -> u8 { 1 }\n", "gated/tests/plain.rs": "#[test] fn plain() { assert_eq!(gated::value(), 1); }\n",
      "gated/tests/needs_extra.rs": "#[test] fn needs_extra() {}\n",
      "other/Cargo.toml": manifest("other"), "other/src/lib.rs": "#[cfg(test)] mod tests { #[test] fn other() {} }\n",
    };
    if (enabled) Object.assign(files, { "enabler/Cargo.toml": manifest("enabler") + '\n[dependencies]\ngated = { path = "../gated", features = ["extra"] }\n', "enabler/src/lib.rs": "pub use gated::value;\n" });
    const root = fixture(files);
    try {
      assert.equal(spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: root, encoding: "utf8", windowsHide: true }).status, 0);
      const result = rustAdapter.analyze({ repoPath: root, files: [...Object.keys(files), "Cargo.lock"], profile: analyzeRepository({ repoPath: root }) });
      assert.deepEqual(result.blockers, [], String(enabled));
      assert.deepEqual(result.rustTestTargets?.["gated/tests/needs_extra.rs"], { name: "needs_extra", kind: "test", requiredFeatures: ["extra"] });
      const list = (args: string[]) => {
        const run = spawnSync("cargo", ["test", "--offline", "--locked", ...args, "--", "--list"], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000 });
        assert.equal(run.status, 0, run.stderr);
        return [...run.stdout.matchAll(/^\w+: test$/gm)].map(match => match[0]).sort();
      };
      const full = list([]);
      assert.equal(full.includes("needs_extra: test"), enabled);
      if (!enabled) {
        // Without the enabler, the gated target is skipped by the full run and by `-p gated` alike.
        assert.deepEqual(result.rustFeatureCoverage, { deficits: {}, units: [] });
        assert.deepEqual(list(["-p", "gated"]).filter(name => name !== "other: test"), full.filter(name => name !== "other: test"));
      } else {
        // `-p gated` alone would skip needs_extra; the coverage record says gated needs enabler.
        assert.deepEqual(result.rustFeatureCoverage?.deficits.gated, ["gated v0.1.0"]);
        assert.ok(list(["-p", "gated", "-p", "enabler"]).includes("needs_extra: test"));
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
