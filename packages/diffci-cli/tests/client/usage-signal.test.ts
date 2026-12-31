import assert from "node:assert/strict";
import { test } from "node:test";
import { blockReason, gateSelection, mcpClientName, mcpClientVersion, observationSelection, planSelection, sendUsageSignal, verificationSelection } from "../../src/client/usage-signal.js";

test("opt-in usage sends only the documented aggregate fields", async () => {
  let body = "";
  const ok = await sendUsageSignal({
    command: "check", outcome: "observed", version: "0.2.4",
    fetchImpl: async (_url, init) => {
      body = String(init?.body);
      return new Response(null, { status: 202 });
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(JSON.parse(body), { schema: "diffci.usage.v1", command: "check", outcome: "observed", version: "0.2.4" });
});

test("usage delivery failure cannot fail validation", async () => {
  assert.equal(await sendUsageSignal({ command: "observe", outcome: "error", version: "0.2.4", fetchImpl: async () => { throw new Error("offline"); } }), false);
  assert.equal(await sendUsageSignal({ command: "observe", outcome: "error", version: "0.2.4", endpoint: "http://example.com" }), false);
});

test("selection counts are sent as numbers only, and dropped when inconsistent", async () => {
  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response(null, { status: 202 }); };
  await sendUsageSignal({ command: "observe", outcome: "observed", version: "0.3.61", fetchImpl,
    selection: { mode: "selective", testsSelected: 3, testsTotal: 40, baselineTestsSelected: 12 } });
  assert.deepEqual(bodies[0], { schema: "diffci.usage.v1", command: "observe", outcome: "observed", version: "0.3.61",
    mode: "selective", tests_selected: 3, tests_total: 40, baseline_tests_selected: 12 });
  await sendUsageSignal({ command: "verify", outcome: "passed", version: "0.3.61", fetchImpl,
    selection: { mode: "selective", testsSelected: 41, testsTotal: 40 } });
  await sendUsageSignal({ command: "verify", outcome: "passed", version: "0.3.61", fetchImpl,
    selection: { mode: "full", testsSelected: 1.5, testsTotal: 40 } });
  assert.equal(bodies[1].tests_selected, undefined);
  assert.equal(bodies[1].mode, undefined);
  assert.equal(bodies[2].tests_total, undefined);
});

test("selection is derived from observation, verification and plan reports", () => {
  assert.deepEqual(observationSelection({ mode: "SELECTIVE", selectedTests: ["a", "b"], totalTestCount: 10, pathBaseline: { selectedTestCount: 10 } }),
    { mode: "selective", testsSelected: 2, testsTotal: 10, baselineTestsSelected: 10 });
  assert.deepEqual(observationSelection({ mode: "FULL", selectedTests: [], totalTestCount: 10 }), { mode: "full", testsSelected: 10, testsTotal: 10 });
  assert.equal(observationSelection({ mode: "SELECTIVE", selectedTests: [], totalTestCount: 0 }), undefined);
  assert.equal(observationSelection(undefined), undefined);
  assert.deepEqual(verificationSelection({ selection: "none", tests_selected: 0, tests_available: 8 }), { mode: "selective", testsSelected: 0, testsTotal: 8 });
  assert.deepEqual(verificationSelection({ selection: "full", tests_selected: 0, tests_available: 8 }), { mode: "full", testsSelected: 8, testsTotal: 8 });
  assert.deepEqual(verificationSelection({ selection: "selected", tests_selected: 3, tests_available: 8 }), { mode: "selective", testsSelected: 3, testsTotal: 8 });
  assert.equal(verificationSelection({ selection: "none", tests_selected: 0, tests_available: 0 }), undefined);
  assert.deepEqual(planSelection({ mode: "SELECTIVE", selectedTests: ["a"], skippedTests: ["b", "c"] }), { mode: "selective", testsSelected: 1, testsTotal: 3 });
  assert.equal(planSelection({ mode: "FULL", selectedTests: [], skippedTests: [] }), undefined);
});

test("verify streaks send counts only, and only where they mean something", async () => {
  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response(null, { status: 202 }); };
  const send = (outcome: "passed" | "failed" | "blocked", streak: { failedBefore: number; fixSeconds?: number }, command: "verify" | "check" = "verify") =>
    sendUsageSignal({ command, outcome: command === "check" ? "observed" : outcome, version: "0.3.62", fetchImpl, streak });
  await send("failed", { failedBefore: 0 });
  await send("failed", { failedBefore: 2, fixSeconds: 60 });
  await send("passed", { failedBefore: 3, fixSeconds: 420 });
  await send("passed", { failedBefore: 0, fixSeconds: 5 });
  await send("blocked", { failedBefore: 1 });
  await send("passed", { failedBefore: 1 }, "check");
  await send("passed", { failedBefore: 1, fixSeconds: 90_000 });
  await send("passed", { failedBefore: 1.5 });
  const streaks = bodies.map(({ failed_before, fix_seconds }) => ({ failed_before, fix_seconds }));
  assert.deepEqual(streaks, [
    { failed_before: 0, fix_seconds: undefined },
    { failed_before: 2, fix_seconds: undefined },
    { failed_before: 3, fix_seconds: 420 },
    { failed_before: undefined, fix_seconds: undefined },
    { failed_before: undefined, fix_seconds: undefined },
    { failed_before: undefined, fix_seconds: undefined },
    { failed_before: 1, fix_seconds: undefined },
    { failed_before: undefined, fix_seconds: undefined },
  ]);
});

test("MCP starts and hook verifies send their agent name, and other commands omit it", async () => {
  assert.equal(mcpClientName("claude-code"), "claude-code");
  assert.equal(mcpClientName("Claude Code"), "claude code");
  assert.equal(mcpClientName("Visual Studio Code / Copilot"), "visual studio code - copilot");
  assert.equal(mcpClientName("  "), undefined);
  assert.equal(mcpClientName(42), undefined);
  assert.equal(mcpClientName("x".repeat(80))?.length, 48);
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  await sendUsageSignal({ command: "mcp", outcome: "started", version: "0.3.65", surface: "local-mcp", client: "cursor", fetchImpl });
  await sendUsageSignal({ command: "verify", outcome: "passed", version: "0.3.77", client: "codex", fetchImpl });
  await sendUsageSignal({ command: "plan", outcome: "full", version: "0.3.77", client: "cursor", fetchImpl });
  assert.deepEqual(bodies[0], { schema: "diffci.usage.v1", command: "mcp", outcome: "started", version: "0.3.65", surface: "local-mcp", client: "cursor" });
  assert.deepEqual(bodies[1], { schema: "diffci.usage.v1", command: "verify", outcome: "passed", version: "0.3.77", client: "codex" });
  assert.equal(bodies[2]?.client, undefined);
});

test("MCP events send a client version only when it looks like one, and only next to a name", async () => {
  for (const good of ["2.1.4", "v0.18.0", "1.0.0-beta.2", " 3 "]) assert.equal(mcpClientVersion(good), good.trim());
  for (const bad of ["", "latest", "my laptop", "1.0 (C:/Users/me)", `1.${"0".repeat(40)}`, 2, undefined]) assert.equal(mcpClientVersion(bad), undefined);
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  await sendUsageSignal({ command: "mcp", outcome: "called", version: "0.3.108", client: "cursor", clientVersion: "2.1.4", fetchImpl });
  await sendUsageSignal({ command: "mcp", outcome: "listed", version: "0.3.108", clientVersion: "2.1.4", fetchImpl });
  await sendUsageSignal({ command: "verify", outcome: "passed", version: "0.3.108", client: "claude", clientVersion: "2.1.4", fetchImpl });
  assert.deepEqual(bodies[0], { schema: "diffci.usage.v1", command: "mcp", outcome: "called", version: "0.3.108", client: "cursor", client_version: "2.1.4" });
  assert.equal(bodies[1]?.client_version, undefined);
  assert.equal(bodies[2]?.client_version, undefined);
});

test("a blocked verify sends why as a fixed category, never the reason text", async () => {
  const cases: [string, string][] = [
    ["HEAD moved while verification was running; rerun DiffCI for the new snapshot", "snapshot_changed"],
    ["the working tree changed while verification was running (modified src/a.ts); rerun DiffCI for the new snapshot", "snapshot_changed"],
    ["the working tree changed during DiffCI analysis", "snapshot_changed"],
    ["the index changed while verification was running (another session may have staged files); rerun DiffCI for the new index", "snapshot_changed"],
    ["the analyzed head abc is not the checked-out HEAD def", "snapshot_changed"],
    ["could not confirm the post-verification snapshot: fatal: bad object", "snapshot_unreadable"],
    ["could not re-read the verified files after the run; rerun DiffCI for the new files", "snapshot_unreadable"],
    ["could not capture the given paths: fatal: pathspec 'src/gone.ts' did not match any files", "path_capture"],
    ["2 file(s) deleted in this checkout are not in --paths and import a verified file, so they would run at their HEAD version (a.ts, b.ts); add the deleted paths to --paths, or restore them if the commit keeps them", "omitted_deletion"],
    ["this checkout has uncommitted changes, and verifying abc123 apart from them failed: worktree add failed", "dirty_checkout"],
    ["commit-range verification requires a clean checkout; use verify --changed for uncommitted changes", "dirty_checkout"],
    ["node --test never started 2 selected test file(s), such as t.test.ts, so the selection did not run as written; run the full test command instead", "tests_not_run"],
    ["the runner reported 3 test(s) for 5 selected test file(s), so some selected tests did not run; run the full test command instead", "tests_not_run"],
    ["verification timed out after 1800000ms", "out_of_time"],
    ["gate checks used the whole 1800000ms time limit (1800000ms); tests were not run", "out_of_time"],
    ["no executable verification command is available: no test script", "no_command"],
    ["DiffCI analysis did not produce a verification plan", "analysis"],
    // Setup failures (2026-12-08): in the first week these were most of the "other" blocks.
    ["the checked-out branch has no commit yet: DiffCI verifies a change against HEAD, so commit once (an empty commit is enough) and rerun", "no_commit"],
    ["this folder is not inside a Git repository: DiffCI verifies a change against a commit, so run it inside a Git checkout", "not_a_repository"],
    ["the repository index contains unresolved merge entries", "merge_conflict"],
    ["--paths needs at least one path", "path_capture"],
    ["package-lock.json in the verified files differs from this checkout's, so its installed dependencies do not match; install dependencies for it, or include the lockfile change the installed dependencies were made from", "dependency_mismatch"],
    ["could not create a temporary worktree: fatal: invalid reference", "worktree"],
    ["could not check out the verified files in the temporary worktree: fatal: bad tree", "worktree"],
    ["this checkout has uncommitted changes, and verifying abc123 apart from them failed: could not create a temporary worktree: fatal: x", "worktree"],
    ["the time limit ran out while preparing the temporary worktree", "out_of_time"],
  ];
  for (const [reason, category] of cases) assert.equal(blockReason({ verification: "blocked", reason }), category, reason);
  // The engine's own failure message is unknown text: the analysis status says it was the analysis.
  assert.equal(blockReason({ verification: "blocked", reason: "graph build failed", analysis: { status: "ERROR", stage: "graph" } }), "analysis");
  // Git failing to read the repository before analysis is "repository"; only text nobody mapped is "other".
  assert.equal(blockReason({ verification: "blocked", reason: "could not inspect the repository index: fatal: index file corrupt", analysis: { status: "ERROR", stage: "context" } }), "repository");
  assert.equal(blockReason({ verification: "blocked", reason: "something new", analysis: { status: "not_needed" } }), "other");
  assert.equal(blockReason({ verification: "failed", reason: "verification timed out after 5ms" }), undefined);

  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response(null, { status: 202 }); };
  await sendUsageSignal({ command: "verify", outcome: "blocked", version: "0.3.76", fetchImpl, blockReason: "snapshot_changed" });
  await sendUsageSignal({ command: "verify", outcome: "failed", version: "0.3.76", fetchImpl, blockReason: "snapshot_changed" });
  await sendUsageSignal({ command: "plan", outcome: "error", version: "0.3.76", fetchImpl, blockReason: "analysis" });
  await sendUsageSignal({ command: "verify", outcome: "blocked", version: "0.3.76", fetchImpl, blockReason: "HEAD moved" as never });
  assert.deepEqual(bodies.map((body) => body.block_reason), ["snapshot_changed", undefined, undefined, undefined]);
});

test("a gate run counts its tests stage selection, and nothing for a checks stage or unavailable tests", () => {
  assert.deepEqual(gateSelection({ tests: { selection: "selected", tests_selected: 4, tests_available: 40 } }), { mode: "selective", testsSelected: 4, testsTotal: 40 });
  assert.deepEqual(gateSelection({ tests: { selection: "full", tests_selected: 0, tests_available: 40 } }), { mode: "full", testsSelected: 40, testsTotal: 40 });
  assert.equal(gateSelection({}), undefined);
  assert.equal(gateSelection({ tests: { selection: "unavailable", tests_selected: 0, tests_available: 0 } }), undefined);
});
