// SPDX-License-Identifier: MIT
// Issue #350: which root Vitest config edits are provably neutral for test selection.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { vitestConfigIsSelectionNeutral } from "../../src/git/vitest-config-change.js";

const PATH = "vitest.config.ts";
const wrap = (test: string, extra = "") => `import { defineConfig } from 'vitest/config';\n${extra}export default defineConfig({ test: { ${test} } });\n`;
const neutral = (before: string, after: string, path = PATH) => vitestConfigIsSelectionNeutral(path, before, after);

describe("vitestConfigIsSelectionNeutral (#350)", () => {
  const base = wrap("include: ['src/**/*.test.ts'], testTimeout: 5000");

  it("accepts adding, changing and removing built-in reporters", () => {
    assert.equal(neutral(base, wrap("include: ['src/**/*.test.ts'], reporters: ['verbose'], testTimeout: 5000")), true);
    assert.equal(neutral(wrap("reporters: 'dot', include: ['a']"), wrap("reporters: ['default', 'junit'], include: ['a']")), true);
    assert.equal(neutral(wrap("reporters: ['verbose'], include: ['a']"), wrap("include: ['a']")), true);
  });

  it("accepts a raised timeout, including one set where none was", () => {
    assert.equal(neutral(base, wrap("include: ['src/**/*.test.ts'], testTimeout: 10000")), true);
    assert.equal(neutral(wrap("include: ['a']"), wrap("include: ['a'], testTimeout: 9000")), true);
    assert.equal(neutral(base, base), true);
  });

  it("ignores formatting and comments", () => {
    assert.equal(neutral(base, wrap("include: ['src/**/*.test.ts'], // slower CI\n    testTimeout: 6000,")), true);
  });

  it("rejects a lowered or removed timeout", () => {
    assert.equal(neutral(base, wrap("include: ['src/**/*.test.ts'], testTimeout: 1000")), false);
    assert.equal(neutral(wrap("include: ['a'], testTimeout: 9000"), wrap("include: ['a']")), false);
    assert.equal(neutral(base, wrap("include: ['src/**/*.test.ts'], testTimeout: timeoutFromEnv")), false);
  });

  it("rejects custom or computed reporters", () => {
    assert.equal(neutral(base, wrap("include: ['src/**/*.test.ts'], reporters: ['./my-reporter.ts']")), false);
    assert.equal(neutral(base, wrap("include: ['src/**/*.test.ts'], reporters: [new CustomReporter()]")), false);
    assert.equal(neutral(base, wrap("include: ['src/**/*.test.ts'], reporters: pick()")), false);
  });

  it("rejects any other change, in or outside the test block", () => {
    assert.equal(neutral(base, wrap("include: ['lib/**/*.test.ts'], testTimeout: 5000")), false);
    assert.equal(neutral(base, wrap("include: ['src/**/*.test.ts'], testTimeout: 5000, setupFiles: ['./setup.ts']")), false);
    assert.equal(neutral(base, wrap("include: ['src/**/*.test.ts'], testTimeout: 5000", "import './polyfill';\n")), false);
  });

  it("rejects configs it cannot read statically", () => {
    const computed = "import { defineConfig } from 'vitest/config';\nconst config = { test: { include: ['a'] } };\nexport default defineConfig(config);\n";
    assert.equal(neutral(computed, computed.replace("['a']", "['a'], testTimeout: 9000")), false);
    assert.equal(neutral(base, undefined as unknown as string), false);
  });

  it("applies only to a root vitest.config file", () => {
    assert.equal(neutral(base, wrap("include: ['src/**/*.test.ts'], testTimeout: 10000"), "packages/a/vitest.config.ts"), false);
    assert.equal(neutral(base, wrap("include: ['src/**/*.test.ts'], testTimeout: 10000"), "vitest.workspace.ts"), false);
  });
});
