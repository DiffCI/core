import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { unknownFileHint } from "../../src/client/fallback-hint.js";

describe("unknownFileHint", () => {
  it("names the file and both declarations, each with the condition that makes it true", () => {
    const hint = unknownFileHint(["Unknown changed file: examples/github-actions-check-plan.yml"])!;
    assert.match(hint, /^ {2}to narrow: if a test should cover this file, add to diffci\.json "inputs": \[\{ "files": \["examples\/github-actions-check-plan\.yml"\], "tests": \["<test file>"\] \}\]/);
    assert.match(hint, /only if no test reads it, "selectsNoTests": \[\{ "files": \["examples\/github-actions-check-plan\.yml"\], "because": "<why>" \}\]/);
  });

  it("lists at most three files", () => {
    const hint = unknownFileHint(["a", "b", "c", "d"].map((name) => `Unknown changed file: ${name}.yml`))!;
    assert.match(hint, /\["a\.yml","b\.yml","c\.yml"\]/);
    assert.doesNotMatch(hint, /d\.yml/);
    assert.match(hint, /these files/);
  });

  it("says nothing for other fallbacks", () => {
    assert.equal(unknownFileHint(["Lockfile changed; full validation required"]), undefined);
    assert.equal(unknownFileHint([]), undefined);
  });
});
