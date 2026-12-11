// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// `npm run agent:check` as a test, so DiffCI's verify runs it when a file it reads changes (diffci.json maps
// those files here). Before this, those files were read only by a script a workflow runs, which DiffCI cannot
// route to tests, so every release version bump ran the whole suite on every push (2026-12-11).
test("agent packaging metadata and launchers agree on one CLI version", () => {
  const run = spawnSync(process.execPath, ["scripts/check-agent-packaging.mjs"], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /Agent packaging passed/);
});
