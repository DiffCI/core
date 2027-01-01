// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { computeAnalysis } from "../../src/git/git-diff.js";
import type { ChangedFile, GitDelta } from "../../src/git/types.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { matchesGlob } from "../../src/repo/test-discovery.js";

// matchesGlob passed `+`, `$` and `^` to RegExp as operators, and a bare `**` stayed in one segment.
// Expected values are picomatch 4's.
describe("matchesGlob keeps regex metacharacters literal", () => {
  it("matches `$`, `+` and `^` literally and never throws", () => {
    assert.equal(matchesGlob("app/routes/users.$id.tsx", "app/routes/users.$id.tsx"), true);
    assert.equal(matchesGlob("app/routes/_auth+/login.tsx", "app/routes/_auth+/**"), true);
    assert.equal(matchesGlob("app/routes/_auth/login.tsx", "app/routes/_auth+/**"), false);
    assert.equal(matchesGlob("c++/x.cc", "c++/**"), true);
    assert.equal(matchesGlob("^a/x.ts", "^a/**"), true);
    assert.equal(matchesGlob("a/x.ts", "^a/**"), false);
  });

  it("answers each path by itself when a pattern is used again", () => {
    for (let round = 0; round < 2; round += 1) {
      assert.equal(matchesGlob("src/a.ts", "src/*.{ts,js}"), true);
      assert.equal(matchesGlob("src/a.css", "src/*.{ts,js}"), false);
      assert.equal(matchesGlob("src/a.js", "src/*.{ts,js}"), true);
    }
  });

  it("keeps `[^...]` classes, groups and extglobs", () => {
    assert.equal(matchesGlob("src/a.ts", "src/[^b].ts"), true);
    assert.equal(matchesGlob("src/b.ts", "src/[^b].ts"), false);
    assert.equal(matchesGlob("a.spec.ts", "**/*.(test|spec).ts"), true);
    assert.equal(matchesGlob("src/a.test.tsx", "**/*.test.?(c|m)[jt]s?(x)"), true);
  });

  it("reads `[!...]` as a negated class that never matches `/` (DiffCI/core#355)", () => {
    assert.equal(matchesGlob("scripts/report.test.ts", "scripts/[!d]*.test.ts"), true);
    assert.equal(matchesGlob("scripts/d1-gateway.test.ts", "scripts/[!d]*.test.ts"), false);
    assert.equal(matchesGlob("scripts/!x.test.ts", "scripts/[!d]*.test.ts"), true);
    assert.equal(matchesGlob("scripts/deploy.test.ts", "scripts/d[!1]*.test.ts"), true);
    assert.equal(matchesGlob("scripts/d1-gateway.test.ts", "scripts/d[!1]*.test.ts"), false);
    assert.equal(matchesGlob("src/a/b.ts", "src[!x]a/b.ts"), false);
    assert.equal(matchesGlob("src/a/b.ts", "src[^x]a/b.ts"), false);
  });

  it("reads an unclosed `[` or `(` as a literal and never throws (DiffCI/core#459)", () => {
    // A Python f-string cut at its quote, read as a glob by the file-reference scan.
    const word = "console/api/api-based-extension/{create_response.json[";
    assert.equal(matchesGlob("console/api/api-based-extension/{create_response.json[", word), true);
    assert.equal(matchesGlob("console/api/api-based-extension/x.json", word), false);
    assert.equal(matchesGlob("a/[b/c.ts", "a/[b/*.ts"), true);
    assert.equal(matchesGlob("src/a.ts", "src/[ab].ts"), true);
    assert.equal(matchesGlob("x1/[y", "x[0-9]/[y"), true);
    assert.equal(matchesGlob("a(b/c.ts", "a(b/*.ts"), true);
    assert.equal(matchesGlob("ab/c.ts", "a(b/*.ts"), false);
  });

  it("matches every path with a bare **", () => {
    assert.equal(matchesGlob("a.ts", "**"), true);
    assert.equal(matchesGlob("a/b/c.ts", "**"), true);
  });
});

describe("a declared input that names a Remix route file", () => {
  it("selects its declared tests", async () => {
    const root = mkdtempSync(join(tmpdir(), "diffci-glob-literals-"));
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "x", type: "module", devDependencies: { vitest: "^3.0.0" }, scripts: { test: "vitest run" } }),
      "diffci.json": JSON.stringify({ inputs: [{ files: ["app/routes/users.$id.tsx"], tests: ["e2e/users.test.ts"] }] }),
      "app/routes/users.$id.tsx": "export default function User() { return null; }\n",
      "src/a.ts": "export const a = 1;\n",
      "src/a.test.ts": "import { a } from './a';\nimport { test } from 'vitest';\ntest('a', () => a);\n",
      "e2e/users.test.ts": "import { test } from 'vitest';\ntest('u', async () => { await fetch('http://localhost/users/1'); });\n",
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const changed: ChangedFile[] = [{ path: "app/routes/users.$id.tsx", changeType: "modified" }];
      const delta: GitDelta = {
        baseSha: "base", headSha: "head", files: changed, directories: [],
        summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
        analysis: computeAnalysis(changed),
      };
      const read = (path: string) => { try { return readFileSync(join(root, path), "utf8"); } catch { return undefined; } };
      const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile, { repositoryFiles: new Set(Object.keys(files)), readRepositoryFile: read });
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.deepEqual(impact.affectedTests.map((test) => test.path), ["e2e/users.test.ts"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
