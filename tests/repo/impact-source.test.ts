// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { IMPACT_REASON_SOURCE, impactReasonSource } from "../../src/repo/impact-types.js";

// DiffCI/core#409: every impact reason says how DiffCI knows the link.
describe("impact reason sources", () => {
  it("labels import edges static, conventions and configuration inferred, and unmodeled changes fallback", () => {
    assert.equal(impactReasonSource("DEPENDENCY"), "static");
    assert.equal(impactReasonSource("FILE_REFERENCE"), "static");
    assert.equal(impactReasonSource("NEXT_LAYOUT_ANCESTOR"), "inferred");
    assert.equal(impactReasonSource("DECLARED_INPUT"), "inferred");
    assert.equal(impactReasonSource("UNKNOWN_FILE"), "fallback");
    assert.equal(impactReasonSource("SCOPED_ADAPTER_BLOCKER"), "fallback");
  });

  it("uses only the three labels", () => {
    assert.deepEqual([...new Set(Object.values(IMPACT_REASON_SOURCE))].sort(), ["fallback", "inferred", "static"]);
  });

  it("a test that imports the changed file is selected with static evidence, and every piece of evidence is labelled", async () => {
    const root = mkdtempSync(join(tmpdir(), "diffci-impact-source-"));
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "fixture", version: "1.0.0" }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true }, include: ["**/*.ts"] }),
      "src/a.ts": "export const a = 1;",
      "tests/a.test.ts": "import { a } from \"../src/a\";\nexport const check = a;",
      "tests/b.test.ts": "export const b = 2;",
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const impact = new ImpactAnalyzer().analyze({
        baseSha: "base", headSha: "head", files: [{ path: "src/a.ts", changeType: "modified" }], directories: [],
        summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
        analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
      }, graph, graph.profile);
      assert.deepEqual(impact.affectedTests.map((test) => test.path), ["tests/a.test.ts"]);
      const evidence = impact.affectedTests[0]!.evidence;
      assert.ok(evidence.some((item) => item.reason === "DEPENDENCY" && item.source === "static"), JSON.stringify(evidence));
      for (const item of impact.evidence) assert.equal(item.source, IMPACT_REASON_SOURCE[item.reason], JSON.stringify(item));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
