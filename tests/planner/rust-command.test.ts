// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";
import type { RepositoryProfile } from "../../src/repo/types.js";

function profile(): RepositoryProfile {
  return {
    adapters: [{ id: "rust", version: "1", blockers: [] }],
    rustTestInvocation: "cargo test",
    rustFeatureCoverage: { deficits: {}, units: [] },
    rustTestPackages: { "crates/core/src/lib.rs": "actual-core", "crates/core/tests/one.rs": "actual-core", "crates/core/tests/two.rs": "actual-core", "cli/src/main.rs": "cli" },
    rustTestTargets: { "crates/core/src/lib.rs": { name: "actual_core", kind: "lib" }, "crates/core/tests/one.rs": { name: "custom-integration", kind: "test" }, "crates/core/tests/two.rs": { name: "second", kind: "test" }, "cli/src/main.rs": { name: "cli", kind: "bin" } },
    packageManager: "unknown", packageJson: { scripts: {}, dependencies: [], devDependencies: [] },
    sourceRoots: [], tests: [], testFilePaths: ["crates/core/src/lib.rs", "crates/core/tests/one.rs", "crates/core/tests/two.rs", "cli/src/main.rs"],
    workflows: [], configFiles: ["Cargo.toml"], pathAliases: [], entryPoints: [],
    stats: { sourceFiles: 4, testFiles: 4, workflowFiles: 0, configFiles: 1 },
  };
}

function refuses(p: RepositoryProfile, paths = ["crates/core/src/lib.rs"]): void {
  const plan = planSelectiveTestCommands(p, paths);
  assert.ok(plan.refusalReason);
  assert.deepEqual(plan.commands, []);
  assert.deepEqual(plan.groups, []);
  assert.deepEqual(plan.unroutedPaths, paths);
}

describe("Rust selective command synthesis", () => {
  it("uses Cargo package names, retains crate unit tests and doctests, and sorts packages", () => {
    const plan = planSelectiveTestCommands(profile(), ["cli/src/main.rs", "crates/core/src/lib.rs", "crates/core/tests/one.rs"]);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.commands, [
      { executable: "cargo", args: ["test", "-p", "actual-core", "-p", "cli"] },
    ]);
    assert.deepEqual(plan.groups.flatMap(group => group.paths).sort(), ["cli/src/main.rs", "crates/core/src/lib.rs", "crates/core/tests/one.rs"]);
  });

  it("keeps a package whole when a selected target has required features", () => {
    const p = profile();
    p.rustTestTargets!["crates/core/tests/two.rs"] = { name: "second", kind: "test", requiredFeatures: ["extra"] };
    // Naming the gated target would make Cargo fail when the feature is off; `-p` lets Cargo skip it
    // exactly as the full run does, and still runs the other selected integration test.
    const plan = planSelectiveTestCommands(p, ["crates/core/tests/one.rs", "crates/core/tests/two.rs"]);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.commands, [{ executable: "cargo", args: ["test", "-p", "actual-core"] }]);
    // An unselected gated target does not widen an integration-only selection.
    assert.deepEqual(planSelectiveTestCommands(p, ["crates/core/tests/one.rs"]).commands, [{ executable: "cargo", args: ["test", "-p", "actual-core", "--test", "custom-integration"] }]);
    p.rustTestTargets!["crates/core/tests/two.rs"] = { name: "second", kind: "test", requiredFeatures: [] };
    refuses(p, ["crates/core/tests/two.rs"]);
  });

  it("selects custom integration target names instead of deriving names from paths", () => {
    const plan = planSelectiveTestCommands(profile(), ["crates/core/tests/one.rs"]);
    assert.deepEqual(plan.commands, [{ executable: "cargo", args: ["test", "-p", "actual-core", "--test", "custom-integration"] }]);
  });

  it("deduplicates and sorts multiple integration selections", () => {
    const plan = planSelectiveTestCommands(profile(), ["crates/core/tests/two.rs", "crates/core/tests/one.rs", "crates/core/tests/one.rs"]);
    assert.deepEqual(plan.commands[0]?.args, ["test", "-p", "actual-core", "--test", "custom-integration", "--test", "second"]);
    assert.equal(plan.groups[0]?.paths.length, 2);
  });

  it("explicitly invokes selected bench and example targets", () => {
    const p = profile();
    p.testFilePaths.push("benches/speed.rs", "examples/demo.rs");
    p.rustTestPackages!["benches/speed.rs"] = "actual-core";
    p.rustTestPackages!["examples/demo.rs"] = "actual-core";
    p.rustTestTargets!["benches/speed.rs"] = { name: "speed", kind: "bench" };
    p.rustTestTargets!["examples/demo.rs"] = { name: "demo", kind: "example" };
    const plan = planSelectiveTestCommands(p, ["crates/core/src/lib.rs", "benches/speed.rs", "examples/demo.rs"]);
    assert.deepEqual(plan.commands.map(command => command.args), [
      ["test", "-p", "actual-core"], ["test", "-p", "actual-core", "--bench", "speed"], ["test", "-p", "actual-core", "--example", "demo"],
    ]);
  });

  it("passes NAME@VERSION through when a dependency shares a member's name", () => {
    const p = profile();
    p.rustTestPackages!["crates/core/src/lib.rs"] = "actual-core@0.2.0";
    p.rustTestPackages!["crates/core/tests/one.rs"] = "actual-core@0.2.0-rc.1";
    assert.deepEqual(planSelectiveTestCommands(p, ["crates/core/src/lib.rs"]).commands, [{ executable: "cargo", args: ["test", "-p", "actual-core@0.2.0"] }]);
    assert.deepEqual(planSelectiveTestCommands(p, ["crates/core/tests/one.rs"]).commands, [{ executable: "cargo", args: ["test", "-p", "actual-core@0.2.0-rc.1", "--test", "custom-integration"] }]);
    for (const spec of ["actual-core@0.2", "actual-core@^0.2.0", "actual-core@0.2.0+build", "actual-core@0.2.0 --workspace"]) {
      const q = profile(); q.rustTestPackages!["crates/core/src/lib.rs"] = spec; refuses(q);
    }
  });
  it("refuses missing invocation evidence, including cached profiles", () => {
    const p = profile(); delete p.rustTestInvocation; refuses(p);
  });
  it("refuses profiles without the Rust adapter", () => {
    const p = profile(); delete p.adapters; refuses(p);
  });
  it("refuses missing package, target or discovered test identity", () => {
    for (const missing of ["package", "target", "identity"]) {
      const p = profile();
      if (missing === "package") delete p.rustTestPackages;
      if (missing === "target") delete p.rustTestTargets;
      if (missing === "identity") p.testFilePaths = [];
      refuses(p);
    }
  });
  it("never interprets unclaimed Rust files as JavaScript tests", () => {
    refuses(profile(), ["unknown.rs"]);
  });
  it("refuses mixed-language selections atomically", () => {
    refuses(profile(), ["crates/core/src/lib.rs", "unit.test.ts"]);
  });
  it("honors Rust adapter blockers even when aggregate blockers are empty", () => {
    const p = profile(); p.adapterBlockers = []; p.adapters![0]!.blockers.push("Unsupported Cargo features"); refuses(p);
  });
  it("refuses package specs, wildcard targets and option injection", () => {
    for (const name of ["--workspace", "*", "crate@1.0", "a/b", "a\nb", "a b"]) {
      const p = profile(); p.rustTestPackages!["crates/core/src/lib.rs"] = name; refuses(p);
      const q = profile(); q.rustTestTargets!["crates/core/src/lib.rs"]!.name = name; refuses(q);
    }
  });
  for (const command of ["cargo nextest run", "cargo make test", "just test", "./scripts/test.sh", "cargo test --features foo", "cargo test --all-features", "cargo test --no-default-features", "cargo test && ./verify.sh"]) {
    it(`refuses unsupported invocation: ${command}`, () => {
      const p = profile(); p.packageJson.scripts.test = command; refuses(p);
    });
  }
  it("refuses lifecycle phases instead of silently dropping them", () => {
    const p = profile(); p.packageJson.scripts.pretest = "./prepare.sh"; refuses(p);
  });
  it("accepts a verified plain Cargo script and produces nothing for an empty selection", () => {
    const p = profile(); p.packageJson.scripts.test = "cargo test";
    assert.equal(planSelectiveTestCommands(p, ["crates/core/src/lib.rs"]).refusalReason, undefined);
    assert.deepEqual(planSelectiveTestCommands(p, []).commands, []);
  });
  it("refuses profiles without Cargo feature resolution evidence", () => {
    const p = profile();
    delete p.rustFeatureCoverage;
    refuses(p);
  });

  it("checks every Cargo invocation against the full run's feature resolution", () => {
    // Testing actual-core alone drops a feature cli turns on; cli alone, or both together, keep it.
    const p = profile();
    p.rustFeatureCoverage = { deficits: { "actual-core": ["actual-core v0.1.0"] }, units: [{ crates: ["actual-core", "cli"], covers: ["actual-core v0.1.0"] }] };
    // Testing actual-core alone would drop the feature, so cli joins the command: more tests than
    // selected, the full run's features, and still fewer tests than the full run.
    const alone = planSelectiveTestCommands(p, ["crates/core/src/lib.rs"]);
    assert.equal(alone.refusalReason, undefined);
    assert.deepEqual(alone.commands, [{ executable: "cargo", args: ["test", "-p", "actual-core", "-p", "cli"] }]);
    assert.equal(alone.groups[0]?.label, "Cargo package tests (with cli for the full run's features)");
    assert.deepEqual(alone.groups[0]?.paths, ["crates/core/src/lib.rs"]);
    // Without a unit that covers the dependency, the plan is still refused.
    const uncovered = profile();
    uncovered.rustFeatureCoverage = { deficits: { "actual-core": ["actual-core v0.1.0"] }, units: [] };
    assert.match(planSelectiveTestCommands(uncovered, ["crates/core/src/lib.rs"]).refusalReason ?? "", /would build actual-core v0\.1\.0 with different features/);
    const together = planSelectiveTestCommands(p, ["crates/core/src/lib.rs", "cli/src/main.rs"]);
    assert.equal(together.refusalReason, undefined);
    assert.deepEqual(together.commands, [{ executable: "cargo", args: ["test", "-p", "actual-core", "-p", "cli"] }]);
    // An integration target runs as its own `cargo test -p actual-core --test …`; it widens the same way.
    const mixed = planSelectiveTestCommands(p, ["cli/src/main.rs", "crates/core/tests/one.rs"]);
    assert.equal(mixed.refusalReason, undefined);
    assert.deepEqual(mixed.commands, [
      { executable: "cargo", args: ["test", "-p", "cli"] },
      { executable: "cargo", args: ["test", "-p", "actual-core", "-p", "cli", "--test", "custom-integration"] },
    ]);
    const cli = planSelectiveTestCommands(p, ["cli/src/main.rs"]);
    assert.equal(cli.refusalReason, undefined);
  });

  it("widens commands that name targets, DiffCI/core#465", () => {
    // PhotoCraft: an integration-only crate cannot reproduce the full run's features alone, but a
    // unit that can exists. The named target stays literal; the extra crate only supplies features.
    const p = profile();
    p.rustFeatureCoverage = { deficits: { "actual-core": ["accesskit v0.25.2"] }, units: [{ crates: ["cli"], covers: ["accesskit v0.25.2"] }] };
    const integration = planSelectiveTestCommands(p, ["crates/core/tests/one.rs", "crates/core/tests/two.rs"]);
    assert.equal(integration.refusalReason, undefined);
    assert.deepEqual(integration.commands, [{ executable: "cargo", args: ["test", "-p", "actual-core", "-p", "cli", "--test", "custom-integration", "--test", "second"] }]);
    assert.equal(integration.groups[0]?.label, "Cargo tests (actual-core, with cli for the full run's features)");
    assert.deepEqual(integration.groups[0]?.paths, ["crates/core/tests/one.rs", "crates/core/tests/two.rs"]);
    // Bench and example commands widen the same way.
    const example = profile();
    example.rustTestPackages!["crates/core/examples/demo.rs"] = "actual-core";
    example.rustTestTargets!["crates/core/examples/demo.rs"] = { name: "demo", kind: "example" };
    example.testFilePaths.push("crates/core/examples/demo.rs");
    example.rustFeatureCoverage = p.rustFeatureCoverage;
    assert.deepEqual(planSelectiveTestCommands(example, ["crates/core/examples/demo.rs"]).commands,
      [{ executable: "cargo", args: ["test", "-p", "actual-core", "-p", "cli", "--example", "demo"] }]);
    // The nextest hand-off names only the selected target, not the crate added for features.
    const handoff = profile(); delete handoff.rustTestInvocation;
    handoff.rustFeatureCoverage = p.rustFeatureCoverage;
    const selection = planSelectiveTestCommands(handoff, ["crates/core/tests/one.rs"]).rustSelection!;
    assert.equal(selection.groups[0]?.nextestFilter, "binary_id(=actual-core::custom-integration)");
    // A crate with a same-named target gated by required-features would make Cargo fail on the name.
    const gated = profile();
    gated.rustFeatureCoverage = p.rustFeatureCoverage;
    gated.rustTestPackages!["cli/tests/one.rs"] = "cli";
    gated.rustTestTargets!["cli/tests/one.rs"] = { name: "custom-integration", kind: "test", requiredFeatures: ["extra"] };
    refuses(gated, ["crates/core/tests/one.rs"]);
    // Without any covering unit the command is still refused.
    const uncovered = profile();
    uncovered.rustFeatureCoverage = { deficits: { "actual-core": ["accesskit v0.25.2"] }, units: [] };
    refuses(uncovered, ["crates/core/tests/one.rs"]);
  });

  it("adds the smallest covering units, repeatedly, until every selected crate has the full run's features", () => {
    const p = profile();
    p.rustTestPackages = { "a/src/lib.rs": "a", "b/src/lib.rs": "b", "c/src/lib.rs": "c", "d/src/lib.rs": "d" };
    p.rustTestTargets = Object.fromEntries(["a", "b", "c", "d"].map(name => [`${name}/src/lib.rs`, { name, kind: "lib" as const }]));
    p.testFilePaths = Object.keys(p.rustTestPackages);
    // a needs shared's full features, which b (alone) or c with d give; b then needs other's, which only d gives.
    p.rustFeatureCoverage = {
      deficits: { a: ["shared v1.0.0"], b: ["other v1.0.0"] },
      units: [{ crates: ["c", "d"], covers: ["shared v1.0.0"] }, { crates: ["b"], covers: ["shared v1.0.0"] }, { crates: ["d"], covers: ["other v1.0.0"] }],
    };
    const plan = planSelectiveTestCommands(p, ["a/src/lib.rs"]);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.commands, [{ executable: "cargo", args: ["test", "-p", "a", "-p", "b", "-p", "d"] }]);
  });

  it("adds covering units whose crates are named NAME@VERSION, and never other unit names", () => {
    const p = profile();
    p.rustFeatureCoverage = { deficits: { "actual-core": ["shared v1.0.0"] }, units: [{ crates: ["actual-core", "cli@0.3.0"], covers: ["shared v1.0.0"] }] };
    const plan = planSelectiveTestCommands(p, ["crates/core/src/lib.rs"]);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.commands, [{ executable: "cargo", args: ["test", "-p", "actual-core", "-p", "cli@0.3.0"] }]);
    for (const name of ["cli@0.3", "--workspace", "cli 0.3.0"]) {
      const q = profile();
      q.rustFeatureCoverage = { deficits: { "actual-core": ["shared v1.0.0"] }, units: [{ crates: ["actual-core", name], covers: ["shared v1.0.0"] }] };
      refuses(q);
    }
  });
});

describe("Rust commands for a repository that runs cargo nextest run (DiffCI/core#436)", () => {
  const nextest = (invocation: "cargo nextest" | "cargo nextest and doctests") => { const p = profile(); p.rustTestInvocation = invocation; return p; };
  it("runs the same package and target selection through nextest", () => {
    const plan = planSelectiveTestCommands(nextest("cargo nextest"), ["cli/src/main.rs", "crates/core/src/lib.rs", "crates/core/tests/one.rs"]);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.commands, [{ executable: "cargo", args: ["nextest", "run", "-p", "actual-core", "-p", "cli"] }]);
    // The hand-off still speaks cargo test, as documented, and nextest runs no doctests here.
    assert.deepEqual(plan.rustSelection?.groups[0]?.cargoTestArgs, ["test", "-p", "actual-core", "-p", "cli"]);
    const named = planSelectiveTestCommands(nextest("cargo nextest"), ["crates/core/tests/one.rs", "crates/core/tests/two.rs"]);
    assert.deepEqual(named.commands, [{ executable: "cargo", args: ["nextest", "run", "-p", "actual-core", "--test", "custom-integration", "--test", "second"] }]);
  });
  it("adds the doctests only when the repository runs them, for the libraries tested whole", () => {
    const plan = planSelectiveTestCommands(nextest("cargo nextest and doctests"), ["cli/src/main.rs", "crates/core/src/lib.rs"]);
    assert.deepEqual(plan.commands, [
      { executable: "cargo", args: ["nextest", "run", "-p", "actual-core", "-p", "cli"] },
      { executable: "cargo", args: ["test", "--doc", "-p", "actual-core"] },
    ]);
    assert.deepEqual(plan.groups[1]?.paths, ["crates/core/src/lib.rs"]);
    // No library tested whole, no doctest command.
    assert.deepEqual(planSelectiveTestCommands(nextest("cargo nextest and doctests"), ["crates/core/tests/one.rs"]).commands,
      [{ executable: "cargo", args: ["nextest", "run", "-p", "actual-core", "--test", "custom-integration"] }]);
  });
  it("widens for the full run's features like cargo test does", () => {
    const p = nextest("cargo nextest");
    p.rustFeatureCoverage = { deficits: { "actual-core": ["shared v1.0.0"] }, units: [{ crates: ["actual-core", "cli"], covers: ["shared v1.0.0"] }] };
    assert.deepEqual(planSelectiveTestCommands(p, ["crates/core/src/lib.rs"]).commands, [{ executable: "cargo", args: ["nextest", "run", "-p", "actual-core", "-p", "cli"] }]);
  });
  it("accepts only the scripts the evidence was built from", () => {
    const p = nextest("cargo nextest"); p.packageJson.scripts.test = "cargo nextest run";
    assert.equal(planSelectiveTestCommands(p, ["crates/core/src/lib.rs"]).refusalReason, undefined);
    p.packageJson.scripts.test = "cargo test";
    assert.match(planSelectiveTestCommands(p, ["crates/core/src/lib.rs"]).refusalReason ?? "", /wrappers, scripts and Cargo options/);
    const doc = nextest("cargo nextest and doctests"); doc.packageJson.scripts.test = "cargo nextest run"; doc.packageJson.scripts.doc = "cargo test --doc";
    assert.equal(planSelectiveTestCommands(doc, ["crates/core/src/lib.rs"]).refusalReason, undefined);
    const plain = profile(); plain.packageJson.scripts.test = "cargo nextest run";
    assert.match(planSelectiveTestCommands(plain, ["crates/core/src/lib.rs"]).refusalReason ?? "", /wrappers, scripts and Cargo options/);
  });
});

describe("Rust selection for a repository's own test wrapper", () => {
  it("hands the selection to a wrapper DiffCI cannot reproduce, beside the refusal", () => {
    // DiffCI/core#412: Storytold runs its tests through `cargo xtask ci` and nextest archives.
    const p = profile(); delete p.rustTestInvocation;
    const plan = planSelectiveTestCommands(p, ["cli/src/main.rs", "crates/core/src/lib.rs", "crates/core/tests/one.rs"]);
    assert.equal(plan.refusalReason, "Rust tests require verified plain cargo test invocation evidence");
    assert.deepEqual(plan.commands, []);
    // Every target a whole package runs is listed with its nextest binary id, not only the selected roots.
    assert.deepEqual(plan.rustSelection?.targets.map(target => `${target.package} ${target.kind} ${target.name} ${target.src} ${target.nextestBinaryId}`), [
      "actual-core lib actual_core crates/core/src/lib.rs actual-core",
      "actual-core test custom-integration crates/core/tests/one.rs actual-core::custom-integration",
      "actual-core test second crates/core/tests/two.rs actual-core::second",
      "cli bin cli cli/src/main.rs cli::bin/cli",
    ]);
    assert.deepEqual({ ...plan.rustSelection, targets: undefined, reached: undefined }, {
      packages: ["actual-core", "cli"],
      groups: [{ label: "Cargo package tests", packages: ["actual-core", "cli"], cargoTestArgs: ["test", "-p", "actual-core", "-p", "cli"],
        nextestFilter: "package(=actual-core) | package(=cli)", paths: ["cli/src/main.rs", "crates/core/src/lib.rs", "crates/core/tests/one.rs"] }],
      nextestFilter: "package(=actual-core) | package(=cli)",
      doctestPackages: ["actual-core"],
      targets: undefined,
      reached: undefined,
    });
    // Nothing was added for features, so `reached` is the same selection.
    assert.deepEqual(plan.rustSelection?.reached, { packages: plan.rustSelection?.packages, targets: plan.rustSelection?.targets, nextestFilter: plan.rustSelection?.nextestFilter, doctestPackages: plan.rustSelection?.doctestPackages });
    const wrapped = profile(); wrapped.packageJson.scripts.test = "cargo xtask ci";
    const viaScript = planSelectiveTestCommands(wrapped, ["crates/core/src/lib.rs"]);
    assert.equal(viaScript.refusalReason, "Rust test wrappers, scripts and Cargo options require full validation");
    assert.deepEqual(viaScript.rustSelection?.packages, ["actual-core"]);
    // A reproducible invocation gets both: the commands, and the same selection.
    const verified = planSelectiveTestCommands(profile(), ["crates/core/src/lib.rs"]);
    assert.equal(verified.refusalReason, undefined);
    assert.deepEqual(verified.rustSelection?.groups[0]?.cargoTestArgs, verified.commands[0]?.args);
  });

  it("names integration, bench and example targets by nextest binary id", () => {
    const p = profile(); delete p.rustTestInvocation;
    p.testFilePaths.push("benches/speed.rs", "examples/demo.rs");
    p.rustTestPackages!["benches/speed.rs"] = "actual-core";
    p.rustTestPackages!["examples/demo.rs"] = "actual-core";
    p.rustTestTargets!["benches/speed.rs"] = { name: "speed", kind: "bench" };
    p.rustTestTargets!["examples/demo.rs"] = { name: "demo", kind: "example" };
    const selection = planSelectiveTestCommands(p, ["crates/core/tests/one.rs", "crates/core/tests/two.rs", "benches/speed.rs", "examples/demo.rs"]).rustSelection!;
    assert.deepEqual(selection.groups.map(group => group.nextestFilter), [
      "binary_id(=actual-core::custom-integration) | binary_id(=actual-core::second)",
      "binary_id(=actual-core::bench/speed)",
      "binary_id(=actual-core::example/demo)",
    ]);
    assert.equal(selection.nextestFilter, "(binary_id(=actual-core::custom-integration) | binary_id(=actual-core::second)) | (binary_id(=actual-core::bench/speed)) | (binary_id(=actual-core::example/demo))");
    // Integration tests alone are not the library, so its doctests are not part of the selection.
    assert.deepEqual(selection.doctestPackages, []);
  });

  it("keeps crates added for the full run's features, and omits nextest for NAME@VERSION", () => {
    const p = profile(); delete p.rustTestInvocation;
    p.rustFeatureCoverage = { deficits: { "actual-core": ["actual-core v0.1.0"] }, units: [{ crates: ["actual-core", "cli"], covers: ["actual-core v0.1.0"] }] };
    assert.deepEqual(planSelectiveTestCommands(p, ["crates/core/src/lib.rs"]).rustSelection?.packages, ["actual-core", "cli"]);
    const versioned = profile(); delete versioned.rustTestInvocation;
    versioned.rustTestPackages!["crates/core/src/lib.rs"] = "actual-core@0.2.0";
    const selection = planSelectiveTestCommands(versioned, ["crates/core/src/lib.rs"]).rustSelection!;
    assert.deepEqual(selection.packages, ["actual-core@0.2.0"]);
    assert.equal(selection.nextestFilter, undefined);
    assert.equal(selection.groups[0]?.nextestFilter, undefined);
  });

  it("keeps `reached` free of the crates added for the full run's features", () => {
    const p = profile(); delete p.rustTestInvocation;
    p.rustFeatureCoverage = { deficits: { "actual-core": ["actual-core v0.1.0"] }, units: [{ crates: ["actual-core", "cli"], covers: ["actual-core v0.1.0"] }] };
    const selection = planSelectiveTestCommands(p, ["crates/core/src/lib.rs"]).rustSelection!;
    assert.deepEqual(selection.packages, ["actual-core", "cli"]);
    assert.equal(selection.nextestFilter, "package(=actual-core) | package(=cli)");
    assert.deepEqual(selection.reached.packages, ["actual-core"]);
    assert.equal(selection.reached.nextestFilter, "package(=actual-core)");
    // A package named whole lists all its lib, bin and integration targets, as `targets` does.
    assert.deepEqual(selection.reached.targets.map(target => target.package), ["actual-core", "actual-core", "actual-core"]);
    assert.deepEqual(selection.reached.doctestPackages, ["actual-core"]);
    // A named-target command that was widened keeps its own target only.
    const named = planSelectiveTestCommands(p, ["crates/core/tests/one.rs"]).rustSelection!;
    assert.deepEqual(named.packages, ["actual-core", "cli"]);
    assert.deepEqual(named.reached.packages, ["actual-core"]);
    assert.equal(named.reached.nextestFilter, "binary_id(=actual-core::custom-integration)");
    // With nothing added, `reached` is the selection itself.
    const plain = planSelectiveTestCommands(profile(), ["crates/core/src/lib.rs"]);
    const same = { ...(plain.rustSelection ?? {}) } as { packages?: string[]; reached?: { packages: string[] } };
    assert.deepEqual(same.reached?.packages, same.packages);
  });

  it("hands nothing over when any other Rust check refuses", () => {
    const blocked = profile(); delete blocked.rustTestInvocation; blocked.adapters![0]!.blockers.push("Unsupported Cargo features");
    const unknownTarget = profile(); delete unknownTarget.rustTestInvocation;
    const noFeatures = profile(); delete noFeatures.rustTestInvocation; delete noFeatures.rustFeatureCoverage;
    const uncovered = profile(); delete uncovered.rustTestInvocation;
    uncovered.rustFeatureCoverage = { deficits: { "actual-core": ["actual-core v0.1.0"] }, units: [] };
    for (const [p, paths] of [[blocked, ["crates/core/src/lib.rs"]], [unknownTarget, ["unknown.rs"]], [noFeatures, ["crates/core/src/lib.rs"]],
      [uncovered, ["crates/core/src/lib.rs"]], [profile(), ["crates/core/src/lib.rs", "unit.test.ts"]]] as const) {
      const plan = planSelectiveTestCommands(p, [...paths]);
      assert.ok(plan.refusalReason);
      assert.equal(plan.rustSelection, undefined, plan.refusalReason);
    }
  });
});
