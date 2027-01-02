// SPDX-License-Identifier: MIT
// Jest and Vitest load a file of a `__mocks__` folder in place of the module it is named after (#617, Jest).
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { planChanges } from "./component-fixture.js";

const run = (body: string) => `it("works", async () => { ${body} });\n`;
const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture", private: true, scripts: { test: "jest" }, devDependencies: { jest: "30.0.0", axios: "1.0.0" } }),
  "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {} }),
  "jest.config.js": "module.exports = {};\n",
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", target: "ES2022", noEmit: true }, include: ["src"] }),
  "__mocks__/axios.js": "module.exports = { get: () => 1 };\n",
  "src/changed.ts": "export const changed = 1;\n",
  "src/map.ts": "export class Files { static read(path: string) { return require(path); } }\n",
  "src/index.ts": "import { Files } from './map';\nexport default class Runtime { static make(path: string) { return Files.read(path); } }\nexport const plain = 1;\n",
  "src/api.ts": "export const call = () => 1;\n",
  "src/client.ts": "import axios from 'axios';\nexport const client = () => axios.get('/');\n",
  "src/__mocks__/api.ts": "export const call = () => 2;\n",
  "src/__mocks__/createRuntime.js": "import Runtime from '../';\nmodule.exports = async function createRuntime(file) { return Runtime.make(file); };\n",
  "src/__tests__/runtime.test.ts": `let createRuntime: any;\nbeforeEach(() => { createRuntime = require('createRuntime'); });\n${run("await createRuntime('a');")}`,
  "src/__tests__/typed.test.ts": `import type Runtime from '..';\nlet createRuntime: (path: string) => Promise<Runtime>;\nbeforeEach(() => { createRuntime = require('createRuntime'); });\n${run("await createRuntime('a');")}`,
  "src/__tests__/client.test.ts": `import { client } from '../client';\n${run("client();")}`,
  "src/__tests__/api.test.ts": `import { call } from '../api';\njest.mock('../api');\n${run("call();")}`,
  "src/__tests__/plain.test.ts": `import { plain } from '..';\n${run("expect(plain).toBe(1);")}`,
};
const T = (...names: string[]) => names.map((name) => `src/__tests__/${name}.test.ts`);

describe("modules replaced from a __mocks__ folder", () => {
  it("links a test to the mock it loads and to what the mock imports", async () => {
    const [changed, mock, map, api, axios] = await planChanges(FILES, "src/changed.ts", "src/__mocks__/createRuntime.js", "src/map.ts", "src/__mocks__/api.ts", "__mocks__/axios.js");
    assert.deepEqual(changed!.tests, T("runtime", "typed"), "the mock's own callers run the computed load");
    assert.deepEqual(mock!.tests, T("runtime", "typed"));
    assert.ok(T("runtime", "typed").every((test) => map!.tests.includes(test)));
    assert.deepEqual(api!.tests, T("api", "runtime", "typed"));
    assert.deepEqual(axios!.tests, T("client", "runtime", "typed"));
    assert.deepEqual([changed, mock, map, api, axios].flatMap((plan) => plan!.reasons), []);
  });

  it("leaves a built-in module alone unless it is mocked", async () => {
    const files = { ...FILES, "__mocks__/fs.js": "module.exports = { readFileSync: () => '' };\n",
      "src/__tests__/reads.test.ts": `import fs from 'fs';\n${run("fs.existsSync('.');")}`,
      "src/__tests__/mocked.test.ts": `import fs from 'fs';\njest.mock('fs');\n${run("fs.existsSync('.');")}` };
    const [plan] = await planChanges(files, "__mocks__/fs.js");
    assert.deepEqual(plan!.tests, T("mocked", "runtime", "typed"));
  });
});
