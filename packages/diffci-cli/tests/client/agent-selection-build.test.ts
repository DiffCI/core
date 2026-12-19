import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";

import { agentSelection } from "../../src/client/agent-selection.js";

/** diffci_select_tests reports whether the build runs next to the checks and tests (#346). */
it("diffci_select_tests says whether each build runs for the uncommitted change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-select-build-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" }).trim();
  const write = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text, "utf8"); };
  try {
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    write("package.json", JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }));
    write("tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowJs: true }, include: ["src", "test"] }));
    write("src/a.js", "export const a = () => 1;\n");
    write("test/a.test.js", "import test from 'node:test'; import { a } from '../src/a.js'; test('a', () => { a(); });\n");
    write("docs/guide.md", "guide\n");
    write("Dockerfile", "FROM node:24-alpine\nCOPY package.json ./\nCOPY src/ ./src/\n");
    git("add", "-A");
    git("commit", "-qm", "base");

    write("docs/guide.md", "guide, edited\n");
    const docs = await agentSelection(dir);
    assert.equal(docs.status, "planned", docs.reason);
    assert.deepEqual(docs.build?.map((build) => [build.target, build.decision]), [["Dockerfile", "reuse"]]);
    assert.match(docs.build?.[0]?.key ?? "", /^[0-9a-f]{64}$/);

    write("src/a.js", "export const a = () => 2;\n");
    const source = await agentSelection(dir);
    assert.deepEqual(source.build?.map((build) => [build.target, build.decision, build.evidence]), [["Dockerfile", "build", ["src/a.js"]]]);
    assert.match(source.build?.[0]?.reason ?? "", /changed, such as src\/a\.js/);

    git("checkout", "--", ".");
    assert.equal("build" in await agentSelection(dir), false, "nothing changed: nothing to plan");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
