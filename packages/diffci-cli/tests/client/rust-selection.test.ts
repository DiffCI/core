// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { checkRustSelection, RUST_SELECTION_CHECK_SCHEMA, RUST_SELECTION_SCHEMA, rustSelectionHandoff } from "../../src/client/rust-selection.js";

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

test("the targets a selection runs pass through, and malformed ones make it FULL", () => {
  const targets = [{ package: "xtask", kind: "bin", name: "xtask", src: "xtask/src/main.rs", nextestBinaryId: "xtask::bin/xtask" }];
  const handoff = rustSelectionHandoff(plan({ rustSelection: { ...selection, targets } }));
  assert.deepEqual(handoff.mode === "SELECTIVE" && handoff.targets, targets);
  for (const bad of [{ ...targets[0], name: 3 }, "xtask", null]) {
    assert.deepEqual(rustSelectionHandoff(plan({ rustSelection: { ...selection, targets: [bad] } })),
      { schema: RUST_SELECTION_SCHEMA, mode: "FULL", reason: "The plan's Rust selection is malformed" }, JSON.stringify(bad));
  }
  assert.equal(rustSelectionHandoff(plan({ rustSelection: { ...selection, targets: "xtask" } })).mode, "FULL");
});

test("forwards `reached`, and an unreadable one makes the hand-off FULL", () => {
  const targets = [{ package: "xtask", kind: "bin", name: "xtask", src: "xtask/src/main.rs", nextestBinaryId: "xtask::bin/xtask" }];
  const reached = { packages: ["xtask"], targets: [targets[0]], nextestFilter: "package(=xtask)", doctestPackages: [] };
  const handoff = rustSelectionHandoff(plan({ rustSelection: { ...selection, reached } }));
  assert.deepEqual(handoff.mode === "SELECTIVE" && handoff.reached, reached);
  // A Core that predates it simply has none.
  assert.equal(rustSelectionHandoff(plan({ rustSelection: selection })).mode === "SELECTIVE" && (rustSelectionHandoff(plan({ rustSelection: selection })) as { reached?: unknown }).reached, undefined);
  for (const bad of [null, [], { ...reached, packages: "xtask" }, { ...reached, targets: ["xtask"] }, { ...reached, nextestFilter: 3 }, { ...reached, doctestPackages: undefined }]) {
    assert.deepEqual(rustSelectionHandoff(plan({ rustSelection: { ...selection, reached: bad } })),
      { schema: RUST_SELECTION_SCHEMA, mode: "FULL", reason: "The plan's Rust selection is malformed" }, JSON.stringify(bad));
  }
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

test("a nextest list is checked against the selection's targets", () => {
  const selected = { schema: RUST_SELECTION_SCHEMA, mode: "SELECTIVE", selectedTests: [], packages: [], groups: [], doctestPackages: [], targets: [
    { package: "xtask", kind: "bin", name: "xtask", src: "xtask/src/main.rs", nextestBinaryId: "xtask::bin/xtask" },
    { package: "ui", kind: "lib", name: "ui", src: "ui/src/lib.rs", nextestBinaryId: "ui" },
  ] };
  const list = (...ids: string[]) => ({ "rust-suites": Object.fromEntries(ids.map((id) => [id, { "binary-id": id }])) });
  const check = (selection: unknown, nextest: unknown) => checkRustSelection(selection, nextest);
  assert.deepEqual(check(selected, list("ui", "xtask::bin/xtask")), { schema: RUST_SELECTION_CHECK_SCHEMA, status: "VERIFIED", expected: ["ui", "xtask::bin/xtask"], ran: ["ui", "xtask::bin/xtask"], missing: [], extra: [] });
  // Binaries beyond the selection cost time only.
  const more = check(selected, list("ui", "xtask::bin/xtask", "other"));
  assert.equal(more.status, "RAN_MORE");
  assert.deepEqual(more.status === "RAN_MORE" && more.extra, ["other"]);
  // A selected binary the runner will not run is a promised test that is skipped.
  const missing = check(selected, list("ui"));
  assert.equal(missing.status, "MISSING");
  assert.deepEqual(missing.status === "MISSING" && missing.missing, ["xtask::bin/xtask"]);
  // nextest marks binaries a filterset left out as skipped: they do not run.
  const skipped = { "rust-suites": { ui: { status: "listed" }, "xtask::bin/xtask": { status: "skipped" } } };
  assert.equal(check(selected, skipped).status, "MISSING");
  assert.equal(check({ schema: RUST_SELECTION_SCHEMA, mode: "FULL", reason: "lockfile" }, list("ui")).status, "FULL");
  for (const bad of [[selected, {}], [selected, null], [{ ...selected, targets: undefined }, list("ui")], [{ ...selected, targets: [{ package: 1 }] }, list("ui")], [{ schema: "other" }, list("ui")], [null, list("ui")]] as const) {
    assert.equal(check(bad[0], bad[1]).status, "INVALID", JSON.stringify(bad));
  }
});
