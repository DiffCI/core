// SPDX-License-Identifier: MIT
/**
 * Selected tests of an Angular CLI project run through `ng test` (#591).
 *
 * `vitest run app.spec.ts` fails there with `describe is not defined`: the builder compiles the components and
 * sets up the environment. DiffCI proposed that command, so a correct change failed verification.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { commandSpecToString, planSelectiveTestCommands } from "../../src/planner/test-command.js";
import { analyzeRepository } from "../../src/repo/analyzer.js";

const VITEST = "@angular/build:unit-test", KARMA = "@angular-devkit/build-angular:karma";
type Json = Record<string, unknown>;
const project = (root: string, builder: string | undefined, options: Json = {}, configurations?: Json) => ({
  projectType: "application", root, sourceRoot: root ? `${root}/src` : "src",
  architect: builder ? { test: { builder, options, ...(configurations ? { configurations } : {}) } } : {},
});
const APP = "src/app/app.spec.ts", LIB = "projects/ui/src/lib/ui.spec.ts", ADMIN = "projects/admin/src/app/app.spec.ts";

function plan(projects: Json, selected: string[], options: { test?: string; scripts?: Record<string, string>; dev?: Record<string, string>; files?: Record<string, string>; angular?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "diffci-angular-"));
  try {
    const spec = "describe('a', () => { it('b', () => {}); });\n";
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "shop", scripts: { test: options.test ?? "ng test", ...options.scripts }, devDependencies: { "@angular/cli": "21.2.0", vitest: "4.1.0", ...options.dev } }),
      "package-lock.json": "{}",
      [options.angular ?? "angular.json"]: JSON.stringify({ version: 1, projects }),
      ...Object.fromEntries(selected.map((path) => [path, spec])), ...options.files,
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const result = planSelectiveTestCommands(analyzeRepository({ repoPath: root }), selected);
    return { commands: result.commands.map(commandSpecToString), refusal: result.refusalReason };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const runs = (actual: ReturnType<typeof plan>, ...commands: string[]) => assert.deepEqual(actual, { commands, refusal: undefined });
const refuses = (actual: ReturnType<typeof plan>, reason: RegExp) => { assert.deepEqual(actual.commands, []); assert.match(actual.refusal ?? "", reason); };
const NG = "npx --no-install ng test";

describe("selected Angular tests", () => {
  it("runs them through ng test for the Vitest and Karma builders", () => {
    runs(plan({ shop: project("", VITEST) }, [APP, "src/app/cart.spec.ts"]), `${NG} shop --watch=false --include=${APP} --include=src/app/cart.spec.ts`);
    for (const builder of [KARMA, "@angular/build:karma"]) {
      runs(plan({ shop: project("", builder) }, [APP], { dev: { "jasmine-core": "5.0.0", karma: "6.0.0" } }), `${NG} shop --watch=false --include=${APP}`);
    }
  });

  it("runs one command per project", () => {
    const projects = { shop: project("", VITEST), ui: project("projects/ui", VITEST), admin: project("projects/admin", KARMA) };
    runs(plan(projects, [APP, LIB, ADMIN]),
      `${NG} admin --watch=false --include=${ADMIN}`, `${NG} shop --watch=false --include=${APP}`, `${NG} ui --watch=false --include=${LIB}`);
  });

  it("keeps the options of the test script that covers the project", () => {
    const shop = { shop: project("", KARMA) };
    runs(plan(shop, [APP], { test: "ng test --no-watch --browsers ChromeHeadless --configuration=ci --code-coverage" }), `${NG} shop --browsers ChromeHeadless --configuration=ci --watch=false --include=${APP}`);
    runs(plan(shop, [APP], { test: "npm run lint && npm run test:unit", scripts: { lint: "ng lint", "test:unit": "npx ng test shop --watch false -c ci" } }), `${NG} shop -c ci --watch=false --include=${APP}`);
    const two = { ...shop, ui: project("projects/ui", KARMA) };
    runs(plan(two, [APP, LIB], { test: "ng test shop --browsers=Chrome && ng test --project ui --browsers=Firefox" }),
      `${NG} shop --browsers=Chrome --watch=false --include=${APP}`, `${NG} ui --browsers=Firefox --watch=false --include=${LIB}`);
    runs(plan(two, [LIB], { test: "ng test --no-watch ui" }), `${NG} ui --watch=false --include=${LIB}`);
    // The builder decides when the script says nothing about it.
    runs(plan(shop, [APP], { test: "node tools/test.js" }), `${NG} shop --watch=false --include=${APP}`);
  });

  it("turns off coverage the target enables, whose thresholds cover the whole suite", () => {
    runs(plan({ shop: project("", VITEST, { coverage: true }) }, [APP]), `${NG} shop --coverage=false --watch=false --include=${APP}`);
    runs(plan({ shop: project("", KARMA, {}, { ci: { codeCoverage: true } }) }, [APP]), `${NG} shop --code-coverage=false --watch=false --include=${APP}`);
  });

  it("leaves the full suite to run when the selection cannot be repeated", () => {
    refuses(plan({ shop: project("", "@angular-builders/jest:run") }, [APP]), /@angular-builders\/jest:run, which DiffCI cannot narrow/);
    for (const test of ["cross-env TZ=UTC ng test", "node --max-old-space-size=8192 node_modules/@angular/cli/bin/ng test", "ng test --browsers 'Chrome Headless'", "ng test --include src/app"]) {
      refuses(plan({ shop: project("", KARMA) }, [APP], { test }), /cannot repeat/);
    }
    refuses(plan({ shop: project("", VITEST, { exclude: ["app/app.spec.ts"] }) }, [APP]), /may not run/);
    refuses(plan({ shop: project("", VITEST, { exclude: [APP] }) }, [APP]), /may not run/);
    refuses(plan({ shop: project("", VITEST, { include: ["**/*.unit.ts"] }) }, [APP]), /may not run/);
    refuses(plan({ shop: project("", VITEST) }, ["src/app/[id].spec.ts"]), /as a pattern/);
    refuses(plan({ web: project("", VITEST) }, ["web/src/app/app.spec.ts"], { angular: "web/angular.json" }), /not at the repository root/);
  });

  it("keeps a repository that runs Jest or Vitest itself", () => {
    runs(plan({ shop: project("", KARMA) }, [APP], { test: "jest", dev: { vitest: undefined as unknown as string, jest: "30.0.0" } }), `npx --no-install jest ${APP}`);
    runs(plan({ shop: project("", undefined) }, [APP], { test: "vitest run" }), `npx --no-install vitest run ${APP}`);
  });

  it("runs tests outside every project with their own runner", () => {
    runs(plan({ shop: project("", VITEST) }, [APP, "tools/build.test.ts"]), `${NG} shop --watch=false --include=${APP}`, "npx --no-install vitest run tools/build.test.ts");
  });
});
