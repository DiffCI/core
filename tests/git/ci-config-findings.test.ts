import assert from "node:assert/strict";
import { test } from "node:test";

import { inspectCiConfigChanges } from "../../src/git/ci-config-findings.js";
import type { ChangedFile } from "../../src/git/types.js";

const changed = (path: string): ChangedFile => ({ path, changeType: "modified" });

function inspect(before: string | undefined, after: string | undefined, file = ".github/workflows/nightly.yml") {
  const texts = new Map<string, string | undefined>([[`base:${file}`, before], [`head:${file}`, after]]);
  return inspectCiConfigChanges({
    changes: [changed(file)],
    baseSha: "base",
    headSha: "head",
    read: (sha, path) => texts.get(`${sha}:${path}`),
    headWorkflows: after === undefined ? new Map() : new Map([[file, after]]),
  });
}

test("a changed schedule-only workflow names the unexercised job without changing fallback policy (#361)", () => {
  const before = "on: [schedule]\njobs:\n  nightly:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n";
  const after = before.replace("npm test", "npm run test:nightly");
  const result = inspect(before, after);
  assert.deepEqual(result.findings, [{
    workflow: ".github/workflows/nightly.yml",
    job: "nightly",
    trigger: "schedule",
    message: 'ci-config: job "nightly.yml / nightly" runs only on schedule; this PR does not exercise it',
  }]);
});

test("a dispatchable non-PR workflow suggests but never performs a proof run (#361)", () => {
  const before = "on: [schedule, workflow_dispatch]\njobs:\n  nightly:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n";
  const after = before.replace("npm test", "npm run test:nightly");
  const result = inspect(before, after);
  assert.equal(result.findings[0]?.dispatch_command, "gh workflow run nightly.yml --ref <branch>");
});

test("a changed pull-request workflow still names a job condition that excludes pull requests", () => {
  const before = "on: [pull_request]\njobs:\n  nightly:\n    if: github.event_name == 'push'\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n";
  const after = before.replace("npm test", "npm run test:nightly");
  const result = inspect(before, after, ".github/workflows/ci.yml");
  assert.match(result.findings[0]?.message ?? "", /is skipped on pull_request/);
  assert.equal(result.findings[0]?.trigger, "if: github.event_name == 'push'");
});

test("a changed external uses ref is retained for verify's resolver", () => {
  const before = "on: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n";
  const after = before.replace("actions/checkout@v4", "org/actions/x@does-not-exist");
  const result = inspect(before, after, ".github/workflows/ci.yml");
  assert.deepEqual(result.uses, [{ file: ".github/workflows/ci.yml", job: "test", step: 1, uses: "org/actions/x@does-not-exist", inputs: [] }]);
});

test("a changed local action reports a caller that only runs after merge", () => {
  const action = ".github/actions/release/action.yml";
  const caller = "on: [push]\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./.github/actions/release\n";
  const result = inspectCiConfigChanges({
    changes: [changed(action)],
    baseSha: "base",
    headSha: "head",
    read: (sha, path) => path === action ? (sha === "base" ? "name: release\nruns:\n  using: composite\n  steps: []\n" : "name: release\nruns:\n  using: composite\n  steps:\n    - run: echo changed\n") : undefined,
    headWorkflows: new Map([[".github/workflows/release.yml", caller]]),
  });
  assert.match(result.findings[0]?.message ?? "", /release.yml \/ release.*runs only on push/);
});
