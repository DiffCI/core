// SPDX-License-Identifier: MIT
// npm run release:push skips the local pre-push verify, so it must accept only a bare version-bump commit on top of
// origin/main: anything else goes through a normal, verified push.
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error plain ESM script without type declarations
import { RELEASE_BUMP_FILES, releasePushProblem, selectionGateProblem } from "../scripts/release-push.mjs";

const base = {
  subject: "Release CLI 1.2.3",
  version: "1.2.3",
  parent: "a".repeat(40),
  originMain: "a".repeat(40),
  files: ["packages/diffci-cli/package.json", "packages/diffci-cli/package-lock.json", "server.json"],
};

test("a version-bump commit on top of origin/main may skip the local verify", () => {
  assert.equal(releasePushProblem(base), undefined);
});

test("anything else needs a normal, verified push", () => {
  assert.match(releasePushProblem({ ...base, subject: "fix: something" }), /normal git push/);
  assert.match(releasePushProblem({ ...base, subject: "Release CLI 1.2.4" }), /not "Release CLI 1.2.3"/);
  assert.match(releasePushProblem({ ...base, originMain: "b".repeat(40) }), /parent is not origin\/main/);
  assert.match(releasePushProblem({ ...base, files: ["server.json"] }), /does not change packages\/diffci-cli\/package.json/);
  assert.match(releasePushProblem({ ...base, files: [...base.files, "src/repo/impact.ts"] }), /src\/repo\/impact.ts/);
});

test("an engine without a passing Selection regression run is not released", () => {
  assert.equal(selectionGateProblem(["old", "same"], (sha: string) => sha === "same"), undefined);
  assert.match(selectionGateProblem(["old"], (sha: string) => sha === "same"), /No passing Selection regression run/);
  assert.match(selectionGateProblem([], () => true), /No passing Selection regression run/);
});

test("no source, test, script or workflow file is on the version-bump list", () => {
  const code = [...RELEASE_BUMP_FILES].filter((file: string) => /^(src|tests|scripts|\.github)\/|^packages\/diffci-cli\/(src|tests)\//.test(file));
  assert.deepEqual(code, []);
  assert.equal(RELEASE_BUMP_FILES.size, 28);
});
