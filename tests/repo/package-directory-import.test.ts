// SPDX-License-Identifier: MIT
/** `require("..")` loads the package in that directory (#621): Jest's end-to-end tests start `packages/jest-cli/bin/jest.js`,
 * which loads its own package this way, and no plan selected them for a change to what the CLI runs. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { planChanges } from "./component-fixture.js";

const GO = "packages/core/src/go.ts", OTHER = "packages/other/src/o.ts", E2E = "e2e/__tests__/cli.test.ts";
const exported = { types: "./build/index.d.ts", require: "./build/index.js", default: "./build/index.js" };
const monorepo = (bin: string, extra: Record<string, string> = {}): Record<string, string> => ({
  ".gitignore": "packages/*/build/\n",
  "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"], scripts: { test: "jest" }, devDependencies: { jest: "30.0.0", execa: "5.0.0" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "preserve", moduleResolution: "bundler" } }),
  "packages/cli/package.json": JSON.stringify({ name: "cli", main: "./build/index.js", exports: { ".": exported }, dependencies: { core: "workspace:*" } }),
  "packages/cli/bin/cli.js": `#!/usr/bin/env node\n${bin}.run();\n`,
  "packages/cli/src/index.ts": 'import { go } from "core";\nexport const run = () => go();\n',
  "packages/core/package.json": JSON.stringify({ name: "core", main: "./build/index.js", exports: { ".": exported } }),
  "packages/core/src/index.ts": 'export { go } from "./go";\n',
  [GO]: "export const go = () => 1;\n",
  "packages/other/package.json": JSON.stringify({ name: "other" }),
  [OTHER]: "export const o = 1;\n",
  "packages/other/src/o.test.ts": 'import { o } from "./o";\ntest("o", () => expect(o).toBe(1));\n',
  "e2e/run.ts": 'import * as path from "node:path";\nimport execa from "execa";\nconst BIN = path.resolve(__dirname, "../packages/cli/bin/cli.js");\nexport default (dir: string, later = false) => (later ? execa : execa.sync)(process.execPath, [BIN], { cwd: dir });\n',
  [E2E]: 'import run from "../run";\ntest("cli", () => expect(run("x")).toBeDefined());\n',
  ...extra,
});

describe("an import of a package's directory (#621)", () => {
  for (const bin of ['require("..")', 'require("../")', 'require("../../cli")']) {
    it(`reaches the package's source before a build: ${bin}`, async () => {
      const [core, other] = await planChanges(monorepo(bin), GO, OTHER);
      assert.deepEqual(core, { mode: "SELECTIVE", tests: [E2E], reasons: [] });
      assert.deepEqual(other, { mode: "SELECTIVE", tests: ["packages/other/src/o.test.ts"], reasons: [] });
    });
  }

  it("reaches it after a build too", async () => {
    const built = { "packages/cli/build/index.js": 'exports.run = () => require("core").go();\n', "packages/cli/build/index.d.ts": "export declare const run: () => number;\n" };
    const [core] = await planChanges(monorepo('require("..")', built), GO);
    assert.ok(core!.mode === "FULL" || core!.tests.includes(E2E), JSON.stringify(core));
  });

  it("never drops the tests when the entry maps to no source", async () => {
    const files = monorepo('require("..")', { "packages/cli/package.json": JSON.stringify({ name: "cli", main: "./build/bundle.js" }) });
    const [cli] = await planChanges(files, "packages/cli/src/index.ts");
    assert.ok(cli!.mode === "FULL" || cli!.tests.includes(E2E), JSON.stringify(cli));
  });

  const single = (main: string, extra: Record<string, string> = {}): Record<string, string> => ({
    ".gitignore": "dist/\n",
    "package.json": JSON.stringify({ name: "tool", main, scripts: { test: "jest" }, devDependencies: { jest: "30.0.0" } }),
    "tsconfig.json": "{}",
    "bin/tool.js": 'require("..").run();\n',
    "src/index.ts": "export const run = () => 1;\n",
    "src/o.ts": "export const o = 1;\n",
    "src/o.test.ts": 'import { o } from "./o";\ntest("o", () => expect(o).toBe(1));\n',
    "test/bin.test.ts": 'test("bin", () => { require("../bin/tool.js"); });\n',
    ...extra,
  });

  it("runs the tests of a root package's bin file on every code change, built or not", async () => {
    const checkouts: Record<string, string>[] = [{}, { "dist/index.js": "exports.run = () => 1;\n" }];
    for (const extra of checkouts) {
      const plans = await planChanges(single("dist/index.js", extra), "src/index.ts", "src/o.ts");
      for (const plan of plans) assert.ok(plan!.mode === "FULL" || plan!.tests.includes("test/bin.test.ts"), JSON.stringify(plan));
    }
  });

  it("still narrows when the root package's entry is committed", async () => {
    const plans = await planChanges(single("index.js", { "index.js": 'exports.run = () => 1;\n' }), "index.js", "src/o.ts");
    assert.deepEqual(plans, [{ mode: "SELECTIVE", tests: ["test/bin.test.ts"], reasons: [] }, { mode: "SELECTIVE", tests: ["src/o.test.ts"], reasons: [] }]);
  });
});
