import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { executableSelection, phaseCommand } from "../../src/client/verify.js";
import type { ObservationReport } from "../../src/client/report.js";

type Result = NonNullable<ObservationReport["result"]>;
const result = (fields: Partial<Result>) => ({
  mode: "SELECTIVE", selectedTests: ["src/a.test.js"], totalTestCount: 10, fallbackReasons: [],
  proposedCommands: ["node --test src/a.test.js"], ...fields,
}) as Result;

test("runs test-script phases after the selected test files", () => {
  const plan = executableSelection("/repo", result({ testPhases: ["node scripts/test-security.js", "tsx --import ./setup.mjs scripts/guard.ts"] }));
  assert.equal(plan.selection, "selected");
  assert.deepEqual(plan.commands, ["node --test src/a.test.js", "node scripts/test-security.js", "npx --no-install tsx --import ./setup.mjs scripts/guard.ts"]);
  assert.equal(plan.command, plan.commands.join(" && "));
  assert.match(plan.reason, /also ran 2 test-script phase\(s\)/);
});

test("a selection without phases and a full fallback are unchanged", () => {
  assert.deepEqual(executableSelection("/repo", result({})).commands, ["node --test src/a.test.js"]);
  const full = executableSelection("/repo", result({ mode: "FULL", testPhases: ["node scripts/test-security.js"], fallbackReasons: ["x"] }));
  assert.equal(full.selection, "full");
  assert.ok(!full.commands.includes("node scripts/test-security.js"));
});

test("phase commands reach repository-local runners", () => {
  assert.equal(phaseCommand("node scripts/a.js"), "node scripts/a.js");
  assert.equal(phaseCommand("tsx scripts/a.ts"), "npx --no-install tsx scripts/a.ts");
});

test("runs a reported workflow test command only after it matches the current workflow job", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-workflow-command-"));
  try {
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
    writeFileSync(join(dir, ".github", "workflows", "ci.yml"), `on: pull_request
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci && npm test
`);
    const plan = executableSelection(dir, result({
      selectedTests: [],
      proposedCommands: ["npm test"],
      workflowTestCommands: [{ workflow: ".github/workflows/ci.yml", job: "test", command: "npm test" }],
    }));
    assert.equal(plan.selection, "selected");
    assert.deepEqual(plan.commands, ["npm test"]);
    assert.match(plan.reason, /CI workflow test job/);

    const tampered = executableSelection(dir, result({
      selectedTests: [],
      proposedCommands: ["npm test -- --unsafe"],
      workflowTestCommands: [{ workflow: ".github/workflows/ci.yml", job: "test", command: "npm test -- --unsafe" }],
    }));
    assert.equal(tampered.selection, "full");
    assert.match(tampered.reason, /not the current test command/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
