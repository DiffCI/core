// SPDX-License-Identifier: MIT
/**
 * Shared by the tool-config-*.test.ts files. Each case is a repository, two commits and an analysis, about a second
 * under Windows, and the cases of one file run one after another. So they are split by topic into files that run
 * side by side (2026-12-23): add a case to the file of its topic, and keep the files about the same length.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";
import { commitAll, initGitRepository } from "../git-fixture.js";

export const TESTS = ["src/math.test.js", "src/text.test.js"];

export function jestProject(toolFile: string, toolContent: string): Record<string, string> {
  return {
    "package.json": JSON.stringify({
      name: "tool-config-fixture",
      scripts: { test: "jest" },
      devDependencies: { jest: "29.7.0" },
    }),
    [toolFile]: toolContent,
    "src/math.js": "export const add = (a, b) => a + b;\n",
    "src/math.test.js": "import { add } from './math';\ntest('add', () => expect(add(1, 2)).toBe(3));\n",
    "src/text.js": "export const shout = (s) => s.toUpperCase();\n",
    "src/text.test.js": "import { shout } from './text';\ntest('shout', () => expect(shout('a')).toBe('A'));\n",
  };
}

export async function planForChanges(files: Record<string, string>, changes: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "diffci-tool-config-"));
  try {
    initGitRepository(root);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const base = commitAll(root, "base");
    for (const [path, content] of Object.entries(changes)) writeFileSync(join(root, path), content);
    const head = commitAll(root, "change files");
    return (await analyzeCheckout({ repoPath: root, base, head })).plan;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export interface ToolConfigCase { file: string; before: string; after: string; reason: string }

/** One test per case: a change to only that file runs every test, and the reason names what the file controls. */
export function testReasons(cases: readonly ToolConfigCase[]): void {
  for (const { file, before, after, reason } of cases) {
    test(`a change to only ${file} runs every test and names what the file controls`, async () => {
      const plan = await planForChanges(jestProject(file, before), { [file]: after });
      assert.equal(plan.mode, "FULL");
      assert.equal(plan.safety.fallbackRequired, true);
      assert.deepEqual([...plan.selectedTests].sort(), TESTS);
      assert.deepEqual(plan.skippedTests, []);
      assert.ok(
        plan.fallbackReasons.some((text) => text.startsWith(reason) && text.includes(file)),
        plan.fallbackReasons.join("; "),
      );
      assert.ok(
        !plan.fallbackReasons.some((text) => text.includes(`Unknown changed file: ${file}`)),
        `still reported as unknown: ${plan.fallbackReasons.join("; ")}`,
      );
    });
  }
}
