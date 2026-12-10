import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { executableSelection } from "../../src/client/verify.js";
import { delegationReason, type ObservationReport } from "../../src/client/report.js";

type Result = NonNullable<ObservationReport["result"]>;

test("a repository that selects its own tests runs its own test command and says why", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-delegated-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "turbo run test --affected" } }));
    const plan = executableSelection(dir, {
      mode: "FULL", selectedTests: [], totalTestCount: 10, fallbackReasons: [], proposedCommands: [],
      testSelection: { owner: "REPOSITORY", tool: "turbo", evidence: "turbo.json" },
    } as unknown as Result);
    assert.equal(plan.selection, "full");
    assert.match(plan.reason, /delegated to the repository's own turbo \(turbo\.json\)/);
    assert.equal(plan.commands.length, 1);
    assert.match(plan.command ?? "", /test/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the receipt reason and the verify reason are one sentence naming the tool and its evidence", () => {
  const reason = delegationReason("turbo", "package.json scripts.test");
  assert.match(reason, /delegated to the repository's own turbo \(package\.json scripts\.test\)/);
  assert.match(reason, /checks, reuse and red builds/);
});
