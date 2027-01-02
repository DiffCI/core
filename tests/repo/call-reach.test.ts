// SPDX-License-Identifier: MIT
// A computed load inside a function runs only in a test that can call the function (#617, Strapi).
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { planChanges } from "./component-fixture.js";

const vitest = (body: string) => `import { expect, test } from "vitest";\n${body}\n`;
const uses = (name: string, module: string) => vitest(`import { ${name} } from "${module}";\ntest("it", () => expect(${name}).toBeDefined());`);

/** Strapi's shape: `importDefault` in a utils barrel, one caller in core, and tests all over that load both packages. */
const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.11" } }),
  "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {} }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", target: "ES2022", noEmit: true }, include: ["src"] }),
  "src/changed.ts": "export const changed = 1;\n",
  "src/utils/import-default.ts": "export default function importDefault(modName: string) {\n  const mod = require(modName);\n  return mod && mod.__esModule ? mod.default : mod;\n}\n",
  "src/utils/trim.ts": "export const trim = (text: string) => text.trim();\n",
  "src/utils/index.ts": "export { default as importDefault } from './import-default';\nexport * from './trim';\n",
  "src/core/load-files.ts": "import { importDefault } from '../utils';\nexport const loadFiles = (paths: string[]) => paths.map((path) => importDefault(path));\nexport const extension = '.js';\n",
  "src/core/server.ts": "import { loadFiles } from './load-files';\nexport class Server { start(paths: string[]) { return loadFiles(paths); } }\nexport const port = 1337;\n",
  "src/tests/trim.test.ts": uses("trim", "../utils"),
  "src/tests/extension.test.ts": uses("extension", "../core/load-files"),
  "src/tests/port.test.ts": uses("port", "../core/server"),
  "src/tests/server.test.ts": vitest("import { Server } from '../core/server';\ntest('it', () => expect(new Server().start([])).toEqual([]));"),
  "src/tests/import-default.test.ts": uses("importDefault", "../utils"),
};
const CALLERS = ["src/tests/import-default.test.ts", "src/tests/server.test.ts"];

const selected = async (files: Record<string, string>) => {
  const [plan] = await planChanges({ ...FILES, ...files }, "src/changed.ts");
  assert.deepEqual(plan!.reasons, []);
  return plan!.tests.filter((path) => path !== "src/tests/changed.test.ts");
};

describe("tests that can run a computed load inside a function (#617)", () => {
  it("selects the tests that name a function leading to it, not every test that loads its module", async () => {
    assert.deepEqual(await selected({}), CALLERS);
  });

  const ways: [string, Record<string, string>, string][] = [
    ["through a namespace import", { "src/tests/way.test.ts": vitest("import * as utils from '../utils';\ntest('it', () => expect(utils.trim('a')).toBe('a'));") }, "src/tests/way.test.ts"],
    ["through a module that passes a namespace on", { "src/core/ns.ts": "import * as utils from '../utils';\nexport const run = (path: string) => utils.importDefault(path);\n", "src/tests/way.test.ts": uses("run", "../core/ns") }, "src/tests/way.test.ts"],
    ["through a renamed export", { "src/core/rename.ts": "import { importDefault as load } from '../utils';\nfunction go(path: string) { return load(path); }\nexport { go as start };\n", "src/tests/way.test.ts": uses("start", "../core/rename") }, "src/tests/way.test.ts"],
    ["through an object that holds it", { "src/core/table.ts": "import { importDefault } from '../utils';\nexport const table = { js: importDefault };\n", "src/tests/way.test.ts": uses("table", "../core/table") }, "src/tests/way.test.ts"],
    ["through a subclass", { "src/core/sub.ts": "import { Server } from './server';\nexport class Sub extends Server {}\n", "src/tests/way.test.ts": uses("Sub", "../core/sub") }, "src/tests/way.test.ts"],
    ["through a dynamic import", { "src/core/lazy.ts": "export async function lazy() { return (await import('./server')).Server; }\n", "src/tests/way.test.ts": uses("lazy", "../core/lazy") }, "src/tests/way.test.ts"],
    ["through a destructured require", { "src/core/cjs.ts": "const { Server } = require('./server');\nexport const make = () => new Server();\n", "src/tests/way.test.ts": uses("make", "../core/cjs") }, "src/tests/way.test.ts"],
    ["through CommonJS exports", { "src/core/old.js": "const { loadFiles } = require('./load-files');\nmodule.exports = { old: (paths) => loadFiles(paths), other: 1 };\n", "src/tests/way.test.ts": vitest("import old from '../core/old.js';\ntest('it', () => expect(old.other).toBe(1));") }, "src/tests/way.test.ts"],
    ["because a module calls it while loading", { "src/core/boot.ts": "import { loadFiles } from './load-files';\nexport const booted = 1;\nloadFiles([]);\n", "src/tests/way.test.ts": uses("booted", "../core/boot") }, "src/tests/way.test.ts"],
    ["because a module hands it to a call while loading", { "src/core/wrap.ts": "import { loadFiles } from './load-files';\nconst registry = new Map<string, unknown>();\nexport const wrapped = registry.set('load', () => loadFiles([]));\nexport const other = 1;\n", "src/tests/way.test.ts": uses("other", "../core/wrap") }, "src/tests/way.test.ts"],
    ["because a class uses it in a static member", { "src/core/stat.ts": "import { Server } from './server';\nexport class Holder { static files = new Server().start([]); }\nexport const other = 1;\n", "src/tests/way.test.ts": uses("other", "../core/stat") }, "src/tests/way.test.ts"],
    ["through a helper two modules away", { "src/core/a.ts": "import { Server } from './server';\nconst make = () => new Server();\nexport const outer = () => make();\n", "src/core/b.ts": "export * from './a';\n", "src/tests/way.test.ts": uses("outer", "../core/b") }, "src/tests/way.test.ts"],
  ];
  const harmless: [string, string][] = [
    ["reads another member of a namespace while loading", "import * as utils from '../utils';\nconst { trim } = utils;\nconst again = utils.trim;\nexport const clean = () => trim(again(' a '));\n"],
    ["takes another member from a require while loading", "const { trim } = require('../utils');\nconst again = require('../utils').trim;\nexport const clean = () => trim(again(' a '));\n"],
  ];
  harmless.push(
    ["calls another package's default export while loading", "import * as utils from '../utils';\nimport path from 'node:path';\nimport start from './start';\nconst root = path.resolve('.');\nstart(root);\nexport const clean = () => utils.trim(root);\n"],
    ["reads another member of a required module while loading", "const utils = require('../utils');\nconst { trim } = utils;\nconst again = utils.trim;\nexport const clean = () => trim(again(' a '));\n"],
  );
  for (const [what, source] of harmless) {
    it(`leaves out a test whose module only ${what}`, async () => {
      assert.deepEqual(await selected({ "src/core/start.ts": "export default (root: string) => root;\n", "src/core/clean.ts": source, "src/tests/way.test.ts": uses("clean", "../core/clean") }), CALLERS);
    });
  }

  it("leaves out tests of a package that uses Jest, whose type checks cannot see the load", async () => {
    const jest = { "src/tests/jest.config.js": "export default {};\n" };
    assert.deepEqual((await selected(jest)).filter((path) => path.startsWith("src/tests/")), CALLERS);
  });

  const kept: [string, string][] = [
    ["spreads the namespace", "import * as utils from '../utils';\nexport const clean = { ...utils };\n"],
    ["passes the namespace to a call", "import * as utils from '../utils';\nexport const clean = 1;\nObject.keys(utils);\n"],
    ["exports the namespace", "import * as utils from '../utils';\nexport { utils as clean };\n"],
    ["exports a required module", "export const clean = require('../utils');\n"],
    ["calls a function of a required module", "const utils = require('../utils');\nexport const clean = () => utils.importDefault('x');\n"],
    ["passes a required module to a call", "const utils = require('../utils');\nexport const clean = 1;\nObject.keys(utils);\n"],
    ["takes the rest of the namespace", "import * as utils from '../utils';\nconst { trim, ...rest } = utils;\nexport const clean = () => [trim, rest];\n"],
    ["reads a member by a computed name", "import * as utils from '../utils';\nexport const clean = (name: string) => (utils as any)[name];\n"],
    ["renames the namespace", "import * as utils from '../utils';\nconst all = utils;\nexport const clean = () => all.importDefault('x');\n"],
    ["reads a default the module does not export", "export const clean = async () => (await import('../utils') as any).default;\n"],
    ["takes the function from a require", "const { importDefault: load } = require('../utils');\nexport const clean = () => load('x');\n"],
  ];
  for (const [what, source] of kept) {
    it(`selects a test whose module ${what}`, async () => {
      assert.deepEqual(await selected({ "src/core/clean.ts": source, "src/tests/way.test.ts": uses("clean", "../core/clean") }), [...CALLERS, "src/tests/way.test.ts"].sort());
    });
  }

  for (const [way, files, path] of ways) {
    it(`selects a test that reaches it ${way}`, async () => {
      assert.deepEqual(await selected(files), [...CALLERS, path].sort());
    });
  }

  it("selects every test that loads the module when the load runs at load time", async () => {
    const files = { "src/utils/import-default.ts": "const extra = require(process.argv[9] as string);\nexport default function importDefault(name: string) { return [extra, name]; }\n" };
    assert.ok((await selected(files)).includes("src/tests/trim.test.ts"));
  });

  it("keeps every test that loads the module when no export leads to the load", async () => {
    const files = { "src/utils/import-default.ts": "function hidden(name: string) { return require(name); }\nexport default function importDefault(name: string) { return name; }\n" };
    assert.ok((await selected(files)).includes("src/tests/trim.test.ts"));
  });
});

describe("a computed load bounded by its text (#617)", () => {
  const files = (loader: string): Record<string, string> => ({
    ...FILES,
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", target: "ES2022", noEmit: true }, include: ["src/**/*.ts"] }),
    "src/admin/app.ts": loader,
    "src/admin/translations/en-GB.js": "import en from './en.json';\nexport default en;\n",
    "src/admin/translations/en.json": "{}\n",
    "src/admin/translations/names.ts": "export default {};\n",
    "src/tests/app.test.ts": uses("loadTranslations", "../admin/app"),
  });
  const loader = "export const loadTranslations = (locale: string) => import(`./translations/${locale}.js`);\n";

  it("follows a JavaScript match outside the tsconfig, and its TypeScript siblings", async () => {
    const plans = await planChanges(files(loader), "src/changed.ts", "src/admin/translations/en-GB.js", "src/admin/translations/en.json", "src/admin/translations/names.ts");
    assert.deepEqual(plans.map((plan) => plan.tests.includes("src/tests/app.test.ts")), [false, true, true, true]);
    assert.deepEqual(plans.flatMap((plan) => plan.reasons), []);
  });

  it("stays unknown when a match cannot be read", async () => {
    const [plan] = await planChanges({ ...files(loader), "src/admin/translations/broken.js": "export default {\n" }, "src/changed.ts");
    assert.ok(plan!.tests.includes("src/tests/app.test.ts"));
    assert.deepEqual(plan!.reasons, []);
  });
});
