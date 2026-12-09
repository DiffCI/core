// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { RUST_SELECTION_SCHEMA, rustSelectionHandoff } from "../../src/client/rust-selection.js";

const selection = {
  packages: ["vectorcraft-ui-egui", "xtask"],
  groups: [{ label: "Cargo package tests", packages: ["vectorcraft-ui-egui", "xtask"], cargoTestArgs: ["test", "-p", "vectorcraft-ui-egui", "-p", "xtask"],
    nextestFilter: "package(=vectorcraft-ui-egui) | package(=xtask)", paths: ["crates/ui-egui/src/lib.rs", "xtask/src/main.rs"] }],
  nextestFilter: "package(=vectorcraft-ui-egui) | package(=xtask)",
  doctestPackages: ["vectorcraft-ui-egui"],
};
const plan = (fields: Record<string, unknown>) => ({ mode: "SELECTIVE", selectedTests: ["crates/ui-egui/src/lib.rs", "xtask/src/main.rs"], skippedTests: [], ...fields });

test("a selective plan hands its Rust selection to the repository's wrapper", () => {
  assert.deepEqual(rustSelectionHandoff(plan({ rustSelection: selection, commandSynthesis: { status: "UNAVAILABLE", reason: "Rust tests require verified plain cargo test invocation evidence" } })), {
    schema: RUST_SELECTION_SCHEMA, mode: "SELECTIVE", selectedTests: ["crates/ui-egui/src/lib.rs", "xtask/src/main.rs"], ...selection,
  });
});

test("an empty Rust selection stays selective: no test target is reached", () => {
  const handoff = rustSelectionHandoff(plan({ selectedTests: [], rustSelection: { packages: [], groups: [], nextestFilter: "none()", doctestPackages: [] } }));
  assert.equal(handoff.mode, "SELECTIVE");
  assert.deepEqual(handoff.mode === "SELECTIVE" && handoff.packages, []);
});

test("everything else is FULL, never an empty selection", () => {
  assert.deepEqual(rustSelectionHandoff({ mode: "FULL", selectedTests: [], skippedTests: [], fallbackReasons: ["Cargo.lock changed"] }),
    { schema: RUST_SELECTION_SCHEMA, mode: "FULL", reason: "Cargo.lock changed" });
  // A Core that predates the field, or a refusal that withheld it, names why.
  assert.deepEqual(rustSelectionHandoff(plan({ commandSynthesis: { status: "UNAVAILABLE", reason: "Mixed Rust selective execution requires separate CI jobs" } })),
    { schema: RUST_SELECTION_SCHEMA, mode: "FULL", reason: "No Rust selection for this change: Mixed Rust selective execution requires separate CI jobs" });
  for (const malformed of [null, [], { ...selection, packages: "xtask" }, { ...selection, groups: [{ label: "x" }] }, { ...selection, doctestPackages: undefined },
    { ...selection, nextestFilter: 3 }, { ...selection, groups: "all" }]) {
    assert.deepEqual(rustSelectionHandoff(plan({ rustSelection: malformed })), { schema: RUST_SELECTION_SCHEMA, mode: "FULL", reason: "The plan's Rust selection is malformed" }, JSON.stringify(malformed));
  }
});
