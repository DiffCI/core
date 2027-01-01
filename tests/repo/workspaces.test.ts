// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it } from "node:test";
import { analyzeRepository } from "../../src/repo/analyzer.js";
import { nodeTestScriptRuns, planSelectiveTestCommands, rootRunsPackageTests, workspaceVitestPhases, workspaceVitestScript } from "../../src/planner/test-command.js";
import { declaredWorkspaceRoots } from "../../src/repo/workspaces.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { testDiscoveryErrors } from "../../src/repo/test-discovery.js";
import type { GitDelta } from "../../src/git/types.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "diffci-workspaces-"));
  const write = (path: string, content: string) => { mkdirSync(join(dir, path, ".."), { recursive: true }); writeFileSync(join(dir, path), content); };
  write("package.json", JSON.stringify({ scripts: { test: "pnpm -r run test" } }));
  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n  - '!packages/excluded'\n");
  for (const name of ["a", "b", "excluded"]) {
    write(`packages/${name}/package.json`, JSON.stringify({ scripts: { test: name === "a" ? "vitest --typecheck" : "vitest run" }, devDependencies: { vitest: "4.1.8" } }));
    write(`packages/${name}/vitest.config.ts`, "export default {test:{include:['src/**/*.test.ts']}};");
    write(`packages/${name}/src/value.test.ts`, "import {test} from 'vitest'; test('value',()=>{});");
  }
  return { dir, write };
}

function changed(path: string): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType: "modified" }], directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

it("uses each package's aliases and follows newly resolved implementations", async () => {
  const { dir, write } = fixture();
  try {
    for (const name of ["a", "b"]) {
      write(`packages/${name}/tsconfig.json`, JSON.stringify({ compilerOptions: { moduleResolution: "Bundler", module: "ESNext", paths: { alias: ["./src/value.ts"] } }, include: ["src/**/*.ts"] }));
      write(`packages/${name}/src/value.test.ts`, "import {value} from 'alias'; console.log(value);");
      write(`packages/${name}/src/value.ts`, "import {nested} from './nested'; export const value=nested;");
      write(`packages/${name}/src/nested.ts`, "export const nested=1;");
    }
    const result = await buildDependencyGraph({ repoPath: dir });
    assert.equal(result.unresolved.length, 0);
    for (const name of ["a", "b"]) assert.deepEqual(result.graph.dependenciesOf(`packages/${name}/src/value.test.ts`), [`packages/${name}/src/value.ts`]);
    write("packages/a/tsconfig.json", "{ broken");
    const invalid = await buildDependencyGraph({ repoPath: dir });
    assert.equal(invalid.confidence, "UNSAFE");
    assert.ok(invalid.adapterBlockers?.some(reason => reason.includes("Invalid importer")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("uses local importer options when a package-provided base config is unavailable", async () => {
  const { dir, write } = fixture();
  try {
    write("packages/a/tsconfig.json", JSON.stringify({
      extends: "@tsconfig/node20/tsconfig.json",
      compilerOptions: { moduleResolution: "Bundler", module: "ESNext", paths: { alias: ["./src/value.ts"] } },
      include: ["src/**/*.ts"],
    }));
    write("packages/a/src/value.test.ts", "import {value} from 'alias'; console.log(value);");
    write("packages/a/src/value.ts", "export const value=1;");

    const result = await buildDependencyGraph({ repoPath: dir });
    assert.ok(!result.adapterBlockers?.some(reason => reason.includes("Invalid importer")), JSON.stringify(result.adapterBlockers));
    assert.deepEqual(result.graph.dependenciesOf("packages/a/src/value.test.ts"), ["packages/a/src/value.ts"]);

    write("packages/a/tsconfig.json", JSON.stringify({ extends: "./missing-base.json", include: ["src/**/*.ts"] }));
    const invalidLocalBase = await buildDependencyGraph({ repoPath: dir });
    assert.ok(invalidLocalBase.adapterBlockers?.some(reason => reason.includes("Invalid importer")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("routes npm projects while retaining entire type and property suites", () => {
  const { dir, write } = fixture();
  try {
    write("package.json", JSON.stringify({ workspaces: ["packages/a"] }));
    // Package-manager selection follows lockfiles; remove the pnpm declaration.
    rmSync(join(dir, "pnpm-lock.yaml")); rmSync(join(dir, "pnpm-workspace.yaml"));
    write("package-lock.json", "{}");
    write("packages/a/package.json", JSON.stringify({ scripts: { test: "vitest" }, devDependencies: { vitest: "4.1.8" } }));
    write("packages/a/vitest.config.ts", "export default {test:{projects:[{extends:true,test:{name:'runtime',include:['src/**/*.test.ts']}},{extends:true,test:{name:'types',include:['src/**/*.test-d.ts']}},{extends:true,test:{name:'prop',include:['src/**/*.test-prop.ts']}}]}};");
    const plan = planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), ["packages/a/src/value.test.ts"]);
    assert.equal(plan.refusalReason, undefined);
    assert.equal(plan.commands.length, 3);
    assert.ok(plan.commands.every(command => command.executable === "npm" && command.args.includes("--offline") && command.args.includes("--workspace=packages/a")));
    assert.ok(plan.commands[0]!.args.includes("src/value.test.ts"));
    assert.ok(!plan.commands[1]!.args.includes("src/value.test.ts"));
    assert.deepEqual(plan.commands.map(command => command.args[command.args.indexOf("--project") + 1]), ["runtime", "types", "prop"]);
    write("packages/a/vitest.config.ts", "export default {test:{projects:[{extends:true,test:{name:'runtime',include:['src/**/*.test.ts'],isolate:false}}]}};");
    const shared = planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), ["packages/a/src/value.test.ts"]);
    assert.equal(shared.commands.length, 0);
    assert.match(shared.refusalReason!, /safely narrowed/, "non-isolated project must run in full");
    for (const source of ["export default {test:{projects:other}}", "export default {test:{projects:[{extends:true,test:{name:'runtime',include:patterns}}]}}", "export default {test:{projects:[...other]}}"] ) {
      write("packages/a/vitest.config.ts", source);
      assert.ok(planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), ["packages/a/src/value.test.ts"]).refusalReason);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("routes identical test filenames through their declared package configs and retains all type checks", () => {
  const { dir } = fixture();
  try {
    assert.deepEqual(declaredWorkspaceRoots(dir), ["packages/a", "packages/b"]);
    const profile = analyzeRepository({ repoPath: dir });
    assert.equal(profile.workspaceTestPackages?.length, 2);
    const plan = planSelectiveTestCommands(profile, ["packages/a/src/value.test.ts"]);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.commands.map(c => c.args), [
      ["--dir", "packages/a", "exec", "vitest", "run", "--config", "vitest.config.ts", "src/value.test.ts"],
      ["--dir", "packages/a", "exec", "vitest", "run", "--typecheck.only", "--passWithNoTests"],
    ]);
    assert.ok(planSelectiveTestCommands(profile, ["packages/excluded/src/value.test.ts"]).refusalReason);
    assert.ok(planSelectiveTestCommands(profile, ["packages/a/src/unknown.test.ts"]).refusalReason);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("scopes a shared Vitest helper's unreadable config to the workspace it governs (#376)", async () => {
  const { dir, write } = fixture();
  try {
    // The default config delegates to a shared `defineConfig` helper, so static discovery cannot see
    // its literal includes. Its named sibling makes that ambiguity a real child-suite blocker.
    write("vitest.shared.ts", "import { defineConfig } from 'vitest/config'; export const sharedVitestConfig = () => defineConfig({ test: { include: ['src/**/*.test.ts'] } });\n");
    write("packages/b/vitest.config.ts", "import { sharedVitestConfig } from '../../vitest.shared'; export default sharedVitestConfig();\n");
    write("packages/b/vitest.unit.config.ts", "export default { test: { include: ['src/**/*.test.ts'] } };\n");
    const graph = await buildDependencyGraph({ repoPath: dir });
    const profile = graph.profile;
    assert.match(testDiscoveryErrors(profile).join("\n"), /packages\/b\/vitest\.config\.ts: Multiple runner configurations/);
    assert.deepEqual(testDiscoveryErrors(profile, ["packages/a/src/value.test.ts"]), []);

    const unrelated = new ImpactAnalyzer().analyze(changed("packages/a/src/value.test.ts"), graph, profile);
    assert.equal(unrelated.fallbackRequired, false, unrelated.fallbackReasons.join("\n"));
    assert.deepEqual(unrelated.affectedTests.map(test => test.path), ["packages/a/src/value.test.ts"]);
    assert.equal(planSelectiveTestCommands(profile, unrelated.affectedTests.map(test => test.path)).refusalReason, undefined);

    const reached = new ImpactAnalyzer().analyze(changed("packages/b/src/value.test.ts"), graph, profile);
    assert.equal(reached.fallbackRequired, true);
    assert.match(reached.fallbackReasons.join("\n"), /packages\/b\/vitest\.config\.ts: Multiple runner configurations/);
    assert.match(planSelectiveTestCommands(profile, reached.affectedTests.map(test => test.path)).refusalReason ?? "", /packages\/b\/vitest\.config\.ts/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("keeps a package's script whole when its extra validation or lifecycle work cannot be narrowed", () => {
  const { dir, write } = fixture();
  try {
    for (const scripts of [{ test: "vitest --coverage" }, { test: "vitest run", pretest: "node setup.js" }, { test: "lint && vitest run" }, { test: "node --test" }]) {
      write("package.json", JSON.stringify({ scripts: { test: "pnpm -r run test" } }));
      write("packages/b/package.json", JSON.stringify({ name: "b", scripts, devDependencies: { vitest: "4.1.8" } }));
      const plan = (path = "packages/a/src/value.test.ts") => planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), [path]);
      const kept = plan();
      assert.equal(kept.refusalReason, undefined);
      assert.deepEqual(kept.groups.at(-1), { runnerId: "packages/b:script", label: "Full workspace test script", paths: [], commandSpec: { executable: "pnpm", args: ["--dir", "packages/b", "run", "test"] } });
      assert.equal(kept.commands.length, 3);
      // The whole script also covers a selected test of the package, and no other command runs it.
      const own = plan("packages/b/src/value.test.ts");
      assert.deepEqual(own.groups.filter(({ paths }) => paths.length), [{ ...kept.groups.at(-1)!, paths: ["packages/b/src/value.test.ts"] }]);
      // A package the root leaves out is not part of full validation.
      write("package.json", JSON.stringify({ scripts: { test: "pnpm -r --filter '!b' test" } }));
      assert.equal(plan().refusalReason, undefined);
      assert.equal(plan().commands.length, 2);
      assert.match(plan("packages/b/src/value.test.ts").refusalReason!, /full validation is required/);
      // Nothing says whether this root script runs the package.
      for (const root of [undefined, "node scripts/test.mjs", "pnpm -r run test && pnpm lint", "pnpm --filter a test"]) {
        write("package.json", JSON.stringify({ scripts: root ? { test: root } : {} }));
        const refused = plan();
        assert.ok(root === "node scripts/test.mjs" ? !refused.refusalReason : /single declared Vitest phase/.test(refused.refusalReason!), String(root));
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("keeps non-isolated workspace files in one full invocation", () => {
  const { dir, write } = fixture();
  try {
    write("packages/a/vitest.config.ts", "export default {test:{include:['src/**/*.test.ts'],isolate:false}};");
    write("packages/a/src/other.test.ts", "export const other=1;");
    const plan = planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), ["packages/a/src/value.test.ts"]);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.commands[0]!.args, ["--dir", "packages/a", "exec", "vitest", "run", "--typecheck"]);
    assert.deepEqual(plan.groups[0]!.paths, ["packages/a/src/other.test.ts", "packages/a/src/value.test.ts"]);
    assert.ok(!plan.commands[0]!.args.includes("src/value.test.ts"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("batches long selections without dropping or duplicating test identities", () => {
  const { dir } = fixture();
  try {
    const profile = analyzeRepository({ repoPath: dir });
    const suite = profile.workspaceTestPackages![0]!;
    suite.profile.testFilePaths = Array.from({ length: 300 }, (_, i) => `src/${'nested/'.repeat(6)}value-${i}.test.ts`);
    const selected = suite.profile.testFilePaths.map(path => `${suite.packageRoot}/${path}`);
    const plan = planSelectiveTestCommands(profile, selected);
    assert.equal(plan.refusalReason, undefined);
    assert.ok(plan.commands.length > 3);
    assert.deepEqual(plan.groups.flatMap(group => group.paths).sort(), [...selected].sort());
    assert.ok(plan.commands.every(command => command.args.join(' ').length < 5000));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Simplified static LobeHub-style shape (2026-11-04): no lockfile, pnpm named in package.json, the app and
 * server suites at the root as inline Vitest projects, and workspace packages beside them with other test scripts. */
function rootProjectsFixture() {
  const dir = mkdtempSync(join(tmpdir(), "diffci-root-projects-"));
  const write = (path: string, content: string) => { mkdirSync(join(dir, path, ".."), { recursive: true }); writeFileSync(join(dir, path), content); };
  write("package.json", JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { test: "npm run test-app && npm run test-server", "test-app": "vitest run" }, devDependencies: { vitest: "4.1.8" } }));
  write("pnpm-workspace.yaml", "packages:\n  - 'packages/**'\n  - .\n  - e2e\n");
  write("vitest.config.mts", `export default {
  test: {
    alias: {},
    environment: 'happy-dom',
    exclude: ['**/node_modules/**', '**/apps/desktop/**', '**/packages/**', '**/e2e/**'],
    projects: [
      { extends: true, test: { name: 'app', exclude: ['**/node_modules/**', '**/apps/desktop/**', '**/packages/**', '**/e2e/**', '**/apps/server/**'] } },
      { extends: true, test: { name: 'server', environment: 'node', include: ['**/apps/server/**/*.{test,spec}.?(c|m)[jt]s?(x)'] } },
    ],
    globals: true,
    setupFiles: './tests/setup.ts',
  },
};`);
  for (const path of ["src/store/a.test.ts", "src/routes/(main)/page.test.tsx", "apps/server/src/router.test.ts", "apps/desktop/src/main/app.test.ts"]) write(path, "import {test} from 'vitest'; test('x',()=>{});");
  write("packages/p/package.json", JSON.stringify({ scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" } }));
  write("packages/p/vitest.config.ts", "export default {test:{include:['src/**/*.test.ts']}};");
  write("packages/p/src/p.test.ts", "import {test} from 'vitest'; test('p',()=>{});");
  write("e2e/package.json", JSON.stringify({ scripts: { test: "bun run test:unit && cucumber-js" }, devDependencies: { vitest: "4.1.8" } }));
  write("e2e/src/flow.test.ts", "import {test} from 'vitest'; test('e',()=>{});");
  return { dir, write };
}

it("routes root-package tests through the root's inline Vitest projects beside workspace packages", () => {
  const { dir } = rootProjectsFixture();
  try {
    const profile = analyzeRepository({ repoPath: dir });
    assert.equal(profile.packageManager, "pnpm");
    assert.equal(profile.lockfile, undefined);
    const config = profile.testRunnerConfigs!.find(c => c.file === "vitest.config.mts")!;
    assert.deepEqual(config.projects!.map(p => [p.name, p.runtimeSelectionSafe]), [["app", true], ["server", true]]);
    const plan = planSelectiveTestCommands(profile, ["apps/server/src/router.test.ts", "packages/p/src/p.test.ts", "src/routes/(main)/page.test.tsx", "src/store/a.test.ts"]);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.commands.map(c => [c.executable, ...c.args].join(" ")), [
      "pnpm exec vitest run --config vitest.config.mts --project app src/routes/(main)/page.test.tsx src/store/a.test.ts",
      "pnpm exec vitest run --config vitest.config.mts --project server apps/server/src/router.test.ts",
      "pnpm --dir packages/p exec vitest run --config vitest.config.ts src/p.test.ts",
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("still refuses a selected test in a package whose script it cannot narrow", () => {
  const { dir } = rootProjectsFixture();
  try {
    const plan = planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), ["e2e/src/flow.test.ts", "src/store/a.test.ts"]);
    assert.match(plan.refusalReason!, /single declared Vitest phase/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("treats root projects it cannot read as ambiguous rather than routing by lifted globs", () => {
  const { dir, write } = rootProjectsFixture();
  try {
    write("vitest.config.mts", "export default {test:{projects:[{extends:true,test:{name:'app',include:patterns}}]}};");
    const plan = planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), ["src/store/a.test.ts"]);
    assert.match(plan.refusalReason!, /statically declared/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("reports tests every including project excludes as outside the full suite, not as refusals", () => {
  const { dir, write } = rootProjectsFixture();
  try {
    const selected = ["apps/desktop/src/main/app.test.ts", "src/store/a.test.ts"];
    const plan = planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), selected);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.commands.map(c => c.args.join(" ")), ["exec vitest run --config vitest.config.mts --project app src/store/a.test.ts"]);
    assert.deepEqual(plan.outsideSuitePaths, ["apps/desktop/src/main/app.test.ts"]);
    // A test script that could run the excluded files keeps the refusal.
    write("package.json", JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { test: "vitest run && node --test apps/desktop" }, devDependencies: { vitest: "4.1.8" } }));
    assert.match(planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), selected).refusalReason!, /no declared Vitest project/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("parses launcher, config and output-only forms of a workspace Vitest script", () => {
  assert.deepEqual(workspaceVitestScript("bunx vitest run --config vitest.config.mts --silent='passed-only'"), { config: "vitest.config.mts", typecheck: false });
  assert.deepEqual(workspaceVitestScript("vitest --run"), { typecheck: false });
  assert.deepEqual(workspaceVitestScript("pnpm exec vitest run -c ./vitest.unit.config.ts --typecheck"), { config: "vitest.unit.config.ts", typecheck: true });
  for (const script of ["vitest --coverage", "lint && vitest run", "vitest run --config a.ts --config b.ts", "jest", undefined]) assert.equal(workspaceVitestScript(script), undefined, String(script));
});

it("routes a package script that names its config, and leaves a package without a test script to the root suite (2026-11-05)", () => {
  const { dir, write } = rootProjectsFixture();
  try {
    write("pnpm-workspace.yaml", "packages:\n  - 'packages/**'\n  - 'apps/*'\n  - .\n  - e2e\n");
    write("apps/server/package.json", JSON.stringify({ scripts: { build: "tsc" } }));
    write("apps/desktop/package.json", JSON.stringify({ scripts: { test: "vitest --run" }, devDependencies: { vitest: "4.1.8" } }));
    write("apps/desktop/vitest.config.mts", "export default {test:{include:['src/**/*.test.ts']}};");
    write("apps/cli/package.json", JSON.stringify({ scripts: { test: "bunx vitest run --config vitest.config.mts --silent='passed-only'", "test:e2e": "bunx vitest run --config vitest.e2e.config.mts" }, devDependencies: { vitest: "4.1.8" } }));
    write("apps/cli/vitest.config.mts", "export default {test:{include:['src/**/*.test.ts']}};");
    write("apps/cli/vitest.e2e.config.mts", "export default {test:{include:['e2e/**/*.test.ts']}};");
    write("apps/cli/src/c.test.ts", "import {test} from 'vitest'; test('c',()=>{});");
    write("apps/cli/e2e/flow.test.ts", "import {test} from 'vitest'; test('f',()=>{});");
    const plan = planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), ["apps/cli/e2e/flow.test.ts", "apps/cli/src/c.test.ts", "apps/desktop/src/main/app.test.ts", "apps/server/src/router.test.ts"]);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.commands.map(c => [c.executable, ...c.args].join(" ")), [
      "pnpm exec vitest run --config vitest.config.mts --project server apps/server/src/router.test.ts",
      "pnpm --dir apps/cli exec vitest run --config vitest.config.mts src/c.test.ts",
      "pnpm --dir apps/desktop exec vitest run --config vitest.config.mts src/main/app.test.ts",
    ]);
    assert.deepEqual(plan.outsideSuitePaths, ["apps/cli/e2e/flow.test.ts"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("follows a test script through the package's other scripts (#610)", () => {
  const node = "vitest --config vitest.node.config.js --run";
  const edge = "vitest --config vitest.edge.config.js --run";
  const ui = "vitest --config vitest.ui.config.js --run";
  const named = (...names: string[]) => names.map((name) => ({ config: `vitest.${name}.config.js`, typecheck: false }));
  assert.deepEqual(workspaceVitestPhases({ test: "pnpm test:node && pnpm test:edge", "test:node": node, "test:edge": edge }), named("node", "edge"));
  assert.deepEqual(workspaceVitestPhases({ test: "npm run unit", unit: node }), named("node"));
  assert.deepEqual(workspaceVitestPhases({ test: "pnpm test:node && pnpm test:ui", "test:node": node, "test:ui": "pnpm test:ui:react", "test:ui:react": ui }), named("node", "ui"));
  assert.deepEqual(workspaceVitestPhases({ test: "vitest run" }), [{ typecheck: false }]);
  assert.deepEqual(workspaceVitestPhases({ test: `${node} && ${node} --typecheck` }), [{ config: "vitest.node.config.js", typecheck: true }]);
  for (const scripts of [
    {}, { test: "pnpm test:node" }, { test: "pnpm test:node && pnpm lint", "test:node": node, lint: "eslint ." },
    { test: "pnpm test:node", "test:node": node, "pretest:node": "node setup.js" }, { test: node, posttest: "node clean.js" },
    { test: "pnpm test:node && pnpm test:edge", "test:node": node, "test:edge": `${edge} --coverage` },
    { test: "pnpm test:node || pnpm test:edge", "test:node": node, "test:edge": edge }, { test: "pnpm test:node; pnpm test:edge", "test:node": node, "test:edge": edge },
    { test: "pnpm test:node -u", "test:node": node }, { test: "pnpm -r test:node", "test:node": node }, { test: "CI=1 pnpm test:node", "test:node": node },
    { test: "pnpm test:a", "test:a": "pnpm test" }, { test: "pnpm install", install: node },
  ] as Record<string, string>[]) assert.equal(workspaceVitestPhases(scripts), undefined, JSON.stringify(scripts));
});

/** Package `a` runs two configurations through other scripts, as Vercel AI's packages do. */
function twoConfigs(scripts: Record<string, string> = {}) {
  const { dir, write } = fixture();
  write("packages/a/package.json", JSON.stringify({ scripts: { test: "pnpm test:node && pnpm test:edge", "test:node": "vitest --config vitest.node.config.js --run", "test:edge": "vitest --config vitest.edge.config.js --run", ...scripts }, devDependencies: { vitest: "4.1.8" } }));
  rmSync(join(dir, "packages/a/vitest.config.ts"));
  write("packages/a/vitest.node.config.js", "export default {test:{include:['**/*.test.ts']}};");
  write("packages/a/vitest.edge.config.js", "export default {test:{include:['**/*.test.ts'],exclude:['**/*.node.test.ts']}};");
  write("packages/a/vitest.e2e.config.js", "export default {test:{include:['**/*.flow.ts']}};");
  for (const path of ["src/only.node.test.ts", "src/all.flow.ts"]) write(`packages/a/${path}`, "import {test} from 'vitest'; test('x',()=>{});");
  const plan = (...paths: string[]) => planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), paths.map((path) => `packages/a/src/${path}`));
  return { dir, write, plan };
}

it("runs each selected file under every configuration the test script runs it with (#610)", () => {
  const { dir, plan } = twoConfigs();
  try {
    const both = plan("only.node.test.ts", "value.test.ts");
    assert.equal(both.refusalReason, undefined);
    assert.deepEqual(both.commands.map((command) => command.args.slice(5).join(" ")), [
      "--config vitest.node.config.js src/only.node.test.ts src/value.test.ts",
      "--config vitest.edge.config.js src/value.test.ts",
    ]);
    assert.equal(new Set(both.groups.map(({ runnerId }) => runnerId)).size, 2);
    // The node phase runs it, so the edge phase leaving it out does not put it outside the suite.
    const nodeOnly = plan("only.node.test.ts");
    assert.deepEqual(nodeOnly.commands.map((command) => command.args.slice(5).join(" ")), ["--config vitest.node.config.js src/only.node.test.ts"]);
    assert.equal(nodeOnly.outsideSuitePaths, undefined);
    // Neither phase runs this one.
    assert.deepEqual(plan("all.flow.ts", "value.test.ts").outsideSuitePaths, ["packages/a/src/all.flow.ts"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("keeps each configuration's type phase and whole shared-state run (#610)", () => {
  const { dir, write, plan } = twoConfigs({ "test:node": "vitest --config vitest.node.config.js --run --typecheck" });
  try {
    assert.deepEqual(plan("value.test.ts").commands.map((command) => command.args.slice(5).join(" ")), [
      "--config vitest.node.config.js src/value.test.ts",
      "--config vitest.node.config.js --typecheck.only --passWithNoTests",
      "--config vitest.edge.config.js src/value.test.ts",
    ]);
    write("packages/a/vitest.edge.config.js", "export default {test:{include:['**/*.test.ts'],isolate:false}};");
    assert.ok(plan("value.test.ts").commands.some((command) => command.args.slice(5).join(" ") === "--config vitest.edge.config.js"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("runs only the default configuration for a bare vitest beside another phase (#610)", () => {
  const { dir, write, plan } = twoConfigs({ test: "vitest run && pnpm test:edge" });
  try {
    assert.match(plan("value.test.ts").refusalReason!, /one of which DiffCI did not discover/);
    write("packages/a/vitest.config.ts", "export default {test:{include:['src/value.test.ts']}};");
    assert.deepEqual(plan("value.test.ts").commands.map((command) => command.args.slice(5).join(" ")), ["--config vitest.config.ts src/value.test.ts", "--config vitest.edge.config.js src/value.test.ts"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("runs a package's node --test files with node, not with the root's Vitest (#610)", () => {
  const { dir, write } = fixture();
  const root = (test: string) => write("package.json", JSON.stringify({ scripts: { test }, devDependencies: { vitest: "4.1.8" } }));
  const docs = (scripts: Record<string, string>) => write("packages/docs/package.json", JSON.stringify({ name: "docs", scripts }));
  const plan = (...paths: string[]) => planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), paths);
  const file = "packages/docs/scripts/links.test.mjs", value = "packages/a/src/value.test.ts";
  try {
    root("pnpm -r run test");
    docs({ "test:site": "node --test scripts/*.test.mjs" });
    for (const path of [file, "packages/docs/lib/other.test.mjs"]) write(path, "import test from 'node:test'; test('x',()=>{});");
    const alone = plan(file);
    assert.equal(alone.refusalReason, undefined);
    assert.deepEqual(alone.groups.filter(({ paths }) => paths.length).map(({ commandSpec }) => [commandSpec.executable, ...commandSpec.args].join(" ")), ["pnpm --dir packages/docs exec node --test scripts/links.test.mjs"]);
    assert.deepEqual(alone.groups.find(({ paths }) => paths.length)!.paths, [file]);
    // No script names this one, and the root only runs packages' own test scripts.
    const both = plan("packages/docs/lib/other.test.mjs", file, value);
    assert.deepEqual(both.outsideSuitePaths, ["packages/docs/lib/other.test.mjs"]);
    assert.ok(both.groups.some(({ paths }) => paths.includes(value)));
    assert.ok(!both.groups.some(({ paths }) => paths.includes("packages/docs/lib/other.test.mjs")));
    // Without a plain node --test script the file is outside the suite, never handed to Vitest.
    docs({ "test:site": "node --test --import ./setup.mjs scripts/*.test.mjs" });
    assert.deepEqual(plan(file, value).outsideSuitePaths, [file]);
    // A root script that runs tests itself may run them, so the root still plans them.
    root("vitest run");
    assert.equal(plan("packages/docs/lib/other.test.mjs").outsideSuitePaths, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("recognises only a plain node --test script (#610)", () => {
  const runs = (script: string) => nodeTestScriptRuns({ "test:site": script }, "scripts/a.test.mjs");
  for (const script of ["node --test scripts/*.test.mjs", "node --test ./scripts/a.test.mjs", "node --test lib/b.test.mjs scripts/*.test.mjs"]) assert.equal(runs(script), true, script);
  for (const script of ["node --test", "node --test lib/*.test.mjs", "node --test --import tsx scripts/*.test.mjs", "node --test scripts/*.test.mjs && echo ok", "tsx --test scripts/*.test.mjs", "CI=1 node --test scripts/*.test.mjs"]) assert.equal(runs(script), false, script);
});

it("reads which packages a workspace-wide root test script runs (#610)", () => {
  const runs = (script: string, name: string | undefined = "@example/app", manager = "pnpm") => rootRunsPackageTests(script, manager, name);
  for (const script of ["pnpm -r run test", "pnpm -r test", "pnpm --recursive --parallel run test", "turbo test", "turbo run test --concurrency 16 --filter=!e2e", "pnpm --filter '!e2e' test", "lerna run test --stream", "pnpm -r --workspace-concurrency=1 test"]) assert.equal(runs(script), true, script);
  for (const script of ["turbo test --concurrency 16 --filter=!@example/*", "pnpm -r --filter '!@example/app' test", "pnpm -F !@example/* -F !e2e test"]) assert.equal(runs(script), false, script);
  for (const script of ["", "pnpm test", "pnpm run test:unit", "pnpm -r run test:unit", "pnpm -r run lint test", "pnpm -r test --coverage", "pnpm --filter @example/app test", "turbo test --filter=...[main]", "turbo test --filter=!./examples/*", "turbo test --affected", "turbo test --filter=!*app", "turbo test && pnpm e2e", "turbo test lint", "npm test -ws"]) assert.equal(runs(script), undefined, script);
  assert.equal(rootRunsPackageTests("turbo test --filter=!e2e", "pnpm", undefined), undefined);
  assert.equal(runs("npm test --workspaces --if-present", "b", "npm"), true);
  assert.equal(runs("npm run test -ws", "b", "npm"), true);
});

it("narrows a package that also declares Playwright when its test script names each Vitest configuration (#610)", () => {
  const { dir, write, plan } = twoConfigs();
  const manifest = (scripts: Record<string, string>) => write("packages/a/package.json", JSON.stringify({ scripts: { "test:node": "vitest --config vitest.node.config.js --run", "test:edge": "vitest --config vitest.edge.config.js --run", "test:e2e": "playwright test", ...scripts }, devDependencies: { vitest: "4.1.8", "@playwright/test": "1.61.1" } }));
  const args = (...paths: string[]) => plan(...paths).commands.map((command) => command.args.slice(5).join(" "));
  try {
    write("packages/a/playwright.config.ts", "export default {testDir:'./src',testMatch:'**/*.spec.ts'};");
    write("packages/a/src/page.spec.ts", "import {test} from '@playwright/test'; test('x',()=>{});");
    manifest({ test: "pnpm test:node && pnpm test:edge" });
    assert.deepEqual(args("value.test.ts"), ["--config vitest.node.config.js src/value.test.ts", "--config vitest.edge.config.js src/value.test.ts"]);
    // The Playwright spec is not part of the test script, and never reaches a Vitest command.
    assert.deepEqual(args("page.spec.ts", "value.test.ts"), args("value.test.ts"));
    assert.deepEqual(plan("page.spec.ts", "value.test.ts").outsideSuitePaths, ["packages/a/src/page.spec.ts"]);
    assert.match(plan("page.spec.ts").refusalReason!, /full validation is required/);
    // A script that runs Playwright, a bare Vitest, or a configuration whose includes cannot be read is not narrowed.
    for (const test of ["pnpm test:node && pnpm test:e2e", "pnpm test:node && vitest run", "vitest run"]) {
      manifest({ test });
      assert.deepEqual(plan("value.test.ts").groups.filter(({ paths }) => paths.length).map(({ runnerId }) => runnerId), ["packages/a:script"], test);
    }
    manifest({ test: "pnpm test:node && pnpm test:edge" });
    write("packages/a/vitest.edge.config.js", "import {files} from './files.js'; export default {test:{include:files}};");
    assert.ok(plan("value.test.ts").refusalReason);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("narrows around a package that also declares Playwright when its test script only runs Vitest (#610)", () => {
  const { dir, write } = fixture();
  try {
    write("packages/b/package.json", JSON.stringify({ scripts: { test: "vitest run", "test:e2e": "playwright test" }, devDependencies: { vitest: "4.1.8", "@playwright/test": "1.61.1" } }));
    const plan = (path: string) => planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), [path]);
    const around = plan("packages/a/src/value.test.ts");
    assert.equal(around.refusalReason, undefined);
    assert.ok(around.commands.every((command) => command.args.includes("packages/a")));
    assert.deepEqual(plan("packages/b/src/value.test.ts").groups.find(({ paths }) => paths.length)!.commandSpec.args, ["--dir", "packages/b", "run", "test"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("does not run a package the root test script leaves out (#610)", () => {
  const { dir, write } = fixture();
  try {
    write("package.json", JSON.stringify({ scripts: { test: "pnpm -r --filter '!b' test" } }));
    write("packages/b/package.json", JSON.stringify({ name: "b", scripts: { test: "vitest run --typecheck" }, devDependencies: { vitest: "4.1.8" } }));
    const plan = planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), ["packages/a/src/value.test.ts", "packages/b/src/value.test.ts"]);
    assert.ok(plan.commands.length > 0 && plan.commands.every(({ args }) => args.includes("packages/a")));
    assert.deepEqual(plan.outsideSuitePaths, ["packages/b/src/value.test.ts"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("runs the root's own node --test files with node when the root test script is workspace-wide (#610)", () => {
  const { dir, write } = fixture();
  const root = (scripts: Record<string, string>) => write("package.json", JSON.stringify({ scripts, devDependencies: { vitest: "4.1.8" } }));
  const plan = (...paths: string[]) => planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), paths);
  const file = "tools/tarballs/pack.test.mjs", value = "packages/a/src/value.test.ts";
  const command = (...paths: string[]) => plan(...paths).groups.filter((group) => group.paths.includes(file)).map(({ commandSpec }) => [commandSpec.executable, ...commandSpec.args].join(" "));
  try {
    write(file, "import test from 'node:test'; test('x',()=>{});");
    root({ test: "pnpm -r run test", "test:tarballs": "node --test tools/tarballs/*.test.mjs" });
    assert.deepEqual(command(file, value), ["pnpm exec node --test tools/tarballs/pack.test.mjs"]);
    root({ test: "pnpm -r run test" });
    assert.deepEqual(plan(file, value).outsideSuitePaths, [file]);
    assert.deepEqual(command(file, value), []);
    // A root script that runs tests itself keeps planning its own files.
    root({ test: "vitest run", "test:tarballs": "node --test tools/tarballs/*.test.mjs" });
    assert.deepEqual(command(file), ["pnpm exec vitest run tools/tarballs/pack.test.mjs"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
