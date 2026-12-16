// SPDX-License-Identifier: MIT
/** Reference resolution skips every lockfile from the shared list (issue #97). */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { resolveFileReferences, type ReferenceResolutionInput } from "../../src/repo/file-references.js";
import { LOCKFILE_NAMES } from "../../src/repo/lockfiles.js";
import { workflowFeedsTests } from "../../src/repo/workflow-test-steps.js";

function input(files: Record<string, string>): ReferenceResolutionInput {
  return {
    files: Object.keys(files).sort(),
    read: (path) => files[path],
    isTestFile: (path) => /\.test\.[cm]?[jt]s$/.test(path),
    isDocumentation: (path) => /\.mdx?$/.test(path),
    inGraph: () => false,
    isCodeFile: (path) => /\.[cm]?[jt]sx?$/.test(path),
    workflowFeedsTests: (content, names) => workflowFeedsTests(content, names),
  };
}

describe("lockfiles in reference resolution", () => {
  for (const name of LOCKFILE_NAMES) {
    for (const path of [name, `packages/web/${name}`]) {
      it(`does not treat ${path} as a reader of a file it names`, () => {
        const result = resolveFileReferences("fixtures/data.csv", input({
          "fixtures/data.csv": "a,b",
          [path]: "resolved: fixtures/data.csv",
          "tests/a.test.ts": "x",
        }));
        assert.deepEqual(result.readers, []);
      });
    }
  }

  it("still follows a non-lockfile that names the file", () => {
    const result = resolveFileReferences("fixtures/data.csv", input({
      "fixtures/data.csv": "a,b",
      "notes/lock.txt": "resolved: fixtures/data.csv",
      "tests/a.test.ts": "x",
    }));
    assert.deepEqual(result.readers.map((reader) => reader.path), ["notes/lock.txt"]);
  });
});

describe("workflow cache keys (#350)", () => {
  const job = (cacheStep: string) => `jobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v6\n${cacheStep}      - run: pnpm install\n      - run: pnpm -r test\n`;
  const names = /pnpm-lock\.yaml/;
  it("does not count a lockfile named only in a cache key as feeding the tests", () => {
    const cache = "      - uses: actions/cache@v4\n        with:\n          path: ~/.pnpm-store\n          key: ${{ runner.os }}-pnpm-store-${{ hashFiles('**/pnpm-lock.yaml') }}\n          restore-keys: |\n            ${{ runner.os }}-pnpm-lock.yaml-\n";
    assert.equal(workflowFeedsTests(job(cache), names), false);
    const setupNode = "      - uses: actions/setup-node@v6\n        with:\n          cache: pnpm\n          cache-dependency-path: pnpm-lock.yaml\n";
    assert.equal(workflowFeedsTests(job(setupNode), names), false);
  });
  it("still counts a cache path, any other step and any other action that names it", () => {
    const path = "      - uses: actions/cache@v4\n        with:\n          path: pnpm-lock.yaml\n          key: lock\n";
    assert.equal(workflowFeedsTests(job(path), names), true);
    const run = "      - run: cp pnpm-lock.yaml /tmp/lock\n";
    assert.equal(workflowFeedsTests(job(run), names), true);
    const other = "      - uses: some/action@v1\n        with:\n          key: ${{ hashFiles('pnpm-lock.yaml') }}\n";
    assert.equal(workflowFeedsTests(job(other), names), true);
  });
});
