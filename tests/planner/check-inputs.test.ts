// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { boundedCheckInputs, isCheckConfigurationPath } from "../../src/planner/check-inputs.js";
import { discoverGateChecks, type GateCheck } from "../../src/planner/pipeline-steps.js";

function input(scripts: Record<string, string>, sources: Record<string, string>, extra: string[] = []) {
  const files = [...new Set([...Object.keys(sources), ...extra])];
  return { scripts, changes: [], files, read: (path: string) => sources[path] };
}

describe("bounded check inputs", () => {
  it("exposes a static repository script's closure, concrete reads and package metadata", () => {
    const scripts = { check: "node scripts/check.mjs" };
    const sources = {
      "scripts/check.mjs": [
        "import { list } from './list.mjs';",
        "import { readFileSync } from 'node:fs';",
        "list();",
        "readFileSync('data/rules.json', 'utf8');",
      ].join("\n"),
      "scripts/list.mjs": "export const list = () => [];\n",
      "package.json": "{\"type\":\"module\"}\n",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "data/rules.json": "{}\n",
    };
    const check = discoverGateChecks(scripts).checks[0]!;
    const model = boundedCheckInputs(check, input(scripts, sources, ["src/a.ts"]));

    assert.deepEqual(model, {
      schema: "diffci.check-inputs.v1",
      kind: "script",
      files: ["data/rules.json", "scripts/check.mjs", "scripts/list.mjs"],
      directories: [],
      configuration: ["package.json", "pnpm-lock.yaml"],
    });
  });

  it("keeps a named directory as a directory input", () => {
    const scripts = { check: "node scripts/check.mjs" };
    const sources = {
      "scripts/check.mjs": "const source = 'src'; console.log(source);\n",
      "package.json": "{}\n",
      "src/a.ts": "export {};\n",
      "src/b.ts": "export {};\n",
    };
    const check = discoverGateChecks(scripts).checks[0]!;
    const model = boundedCheckInputs(check, input(scripts, sources));
    assert.deepEqual(model?.directories, ["src"]);
    assert.deepEqual(model?.files, ["scripts/check.mjs"]);
  });

  it("declines ambiguous and dynamic repository scripts", () => {
    const scripts = { check: "node scripts/check.mjs" };
    const cases = [
      "const name = 'rules.json'; console.log(name);",
      "const specifier = './helper.mjs'; require(specifier);",
      "import { readFileSync } from 'node:fs'; readFileSync(process.env.RULES);",
    ];
    for (const text of cases) {
      const check = discoverGateChecks(scripts).checks[0]!;
      assert.equal(boundedCheckInputs(check, input(scripts, { "scripts/check.mjs": text, "package.json": "{}\n" })), undefined, text);
    }
  });

  it("declines static scripts whose runner loads configuration or preload code", () => {
    const sources = {
      "scripts/check.mjs": "export const checked = true;\n",
      "scripts/register.mjs": "export const registered = true;\n",
      "scripts/check.ts": "export const checked = true;\n",
      "tsconfig.json": "{}\n",
      ".env": "RULES=config/rules.json\n",
      "package.json": "{}\n",
    };
    for (const command of [
      "tsx --tsconfig tsconfig.json scripts/check.ts",
      "tsx --tsconfig=tsconfig.json scripts/check.ts",
      "node --import scripts/register.mjs scripts/check.mjs",
      "node --env-file .env scripts/check.mjs",
    ]) {
      const scripts = { check: command };
      const check = discoverGateChecks(scripts).checks[0]!;
      assert.equal(boundedCheckInputs(check, input(scripts, sources)), undefined, command);
    }
  });

  it("models only concrete narrowed ESLint or Prettier targets and their relevant configuration", () => {
    const check: GateCheck = {
      id: "lint", script: "lint", runsScript: false, command: "eslint --cache src/a.ts src/b.ts",
      kind: "lint", decision: "NARROWED", reason: "two changed files",
    };
    const sources = {
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 1;\n",
      "eslint.config.mjs": "export default [];\n",
      "package.json": "{}\n",
      "package-lock.json": "{}\n",
    };
    assert.deepEqual(boundedCheckInputs(check, input({ lint: "eslint src" }, sources)), {
      schema: "diffci.check-inputs.v1",
      kind: "per-file",
      files: ["src/a.ts", "src/b.ts"],
      directories: [],
      configuration: ["eslint.config.mjs", "package-lock.json", "package.json"],
    });
    assert.equal(boundedCheckInputs({ ...check, command: "eslint src/**/*.ts" }, input({ lint: "eslint src" }, sources)), undefined, "a glob is not a finite target list");
    assert.equal(boundedCheckInputs({ ...check, command: "eslint --rule no-console src/a.ts" }, input({ lint: "eslint src" }, sources)), undefined, "unrecognised flags are not keyed");
  });

  it("declines a narrowed tool config that loads local repository code", () => {
    const check: GateCheck = {
      id: "format:check", script: "format:check", runsScript: false, command: "prettier --check src/a.ts",
      kind: "format", decision: "NARROWED", reason: "one changed file",
    };
    const sources = {
      "src/a.ts": "export const a = 1;\n",
      "prettier.config.mjs": "import config from './tools/prettier.mjs'; export default config;\n",
      "tools/prettier.mjs": "export default {};\n",
      "package.json": "{}\n",
    };
    assert.equal(boundedCheckInputs(check, input({ "format:check": "prettier --check src" }, sources)), undefined);
  });

  it("recognises package, lock and formatter configuration files", () => {
    for (const path of ["package.json", "packages/x/package.json", "pnpm-lock.yaml", "src/.prettierrc", "eslint.config.mjs", ".editorconfig"]) {
      assert.equal(isCheckConfigurationPath(path), true, path);
    }
    assert.equal(isCheckConfigurationPath("src/rules.json"), false);
  });
});
