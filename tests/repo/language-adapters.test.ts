import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { adapterFiles } from "../../src/repo/adapters/index.js";
import { buildDependencyGraph, classifyRepositoryProject, hydrateDependencyGraph } from "../../src/repo/graph.js";
import { analyzeRepository } from "../../src/repo/analyzer.js";
import { analyzeGoMetadata, goAdapter } from "../../src/repo/adapters/go.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";
import type { GitDelta } from "../../src/git/types.js";
import type { DependencyGraph } from "../../src/repo/types.js";

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-core-adapters-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function delta(path: string): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType: "modified" }], directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

test("Vue source change reaches the importing test through a component", async () => {
  const root = fixture({
    "package.json": JSON.stringify({ devDependencies: { vitest: "1" } }),
    "src/value.js": "export const value = 1;",
    "src/App.vue": '<script setup>import { value } from "./value.js";</script><template>{{ value }}</template>',
    "tests/app.test.js": 'import App from "../src/App.vue"; export const app = App;',
  });
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.equal(classifyRepositoryProject(root).capable, true);
    assert.deepEqual(graph.adapterBlockers, []);
    const impact = new ImpactAnalyzer().analyze(delta("src/value.js"), graph, graph.profile);
    assert.equal(impact.fallbackRequired, false);
    assert.deepEqual(impact.affectedTests.map((item) => item.path), ["tests/app.test.js"]);
    assert.equal(planSelectiveTestCommands(graph.profile, ["tests/app.test.js"]).groups[0]?.runnerId, "vitest");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("root Go module metadata selects transitive owners and excludes unrelated packages", () => {
  const files = {
    "go.mod": "module example.com/project\n\ngo 1.24\n",
    "shared/value.go": "package shared\nconst Value = 1\n",
    "shared/value_test.go": "package shared\nfunc TestValue() {}\n",
    "service/service.go": "package service\nimport _ \"example.com/project/shared\"\n",
    "service/service_test.go": "package service\nfunc TestService() {}\n",
    "unrelated/value.go": "package unrelated\nconst Value = 2\n",
    "unrelated/value_test.go": "package unrelated\nfunc TestValue() {}\n",
  };
  const root = fixture(files);
  try {
    const pkg = (path: string, importPath: string, options: Record<string, unknown>) => ({
      Dir: join(root, path), ImportPath: importPath, Name: path, ...options,
    });
    const metadata = [
      pkg("shared", "example.com/project/shared", { GoFiles: ["value.go"], TestGoFiles: ["value_test.go"] }),
      pkg("service", "example.com/project/service", { GoFiles: ["service.go"], TestGoFiles: ["service_test.go"], Imports: ["example.com/project/shared"] }),
      pkg("unrelated", "example.com/project/unrelated", { GoFiles: ["value.go"], TestGoFiles: ["value_test.go"] }),
    ].map(value => JSON.stringify(value)).join("\n");
    const profile = analyzeRepository({ repoPath: root });
    const contribution = analyzeGoMetadata({ repoPath: root, files: Object.keys(files), profile }, metadata);
    assert.deepEqual(contribution.blockers, []);
    profile.goTestPackages = contribution.testPackages;
    const graph = hydrateDependencyGraph({
      nodes: contribution.sourcePaths.map(path => ({ path, isSource: true, isAsset: false, isTest: path.endsWith("_test.go"), isEntryPoint: false })),
      edges: contribution.edges,
    } as unknown as DependencyGraph, root);
    const affected = graph.transitiveDependentsOf("shared/value.go").filter(path => path.endsWith("_test.go"));
    assert.deepEqual(affected, ["service/service_test.go", "shared/value_test.go"]);
    assert.ok(!affected.includes("unrelated/value_test.go"));
    const plan = planSelectiveTestCommands(profile, affected);
    assert.deepEqual(plan.commands[0]?.args, ["test", "-mod=readonly", "-json", "-count=1", "./service", "./shared"]);

    const unsupported = goAdapter.analyze({ repoPath: root, files: [...Object.keys(files), "nested/go.mod"], profile });
    assert.ok(unsupported.blockers.some(reason => reason.includes("metadata unavailable")), unsupported.blockers.join("; "));
    assert.deepEqual(unsupported.testPackages, {});
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A barrel module sits between the changed source and the Vue component, and an unrelated
// source/test pair checks that selection narrows only when the import evidence is complete.
function vueChainFixture(componentExtraImport = ""): Record<string, string> {
  return {
    "package.json": JSON.stringify({ name: "vue-chain", devDependencies: { vitest: "1" } }),
    "src/format/price.js": "export function price(cents) { return `$${cents / 100}`; }",
    "src/format/index.js": 'export * from "./price.js";',
    "src/components/PriceTag.vue": `<script setup>${componentExtraImport}import { price } from "../format/index.js";</script><template><span>{{ price(250) }}</span></template>`,
    "src/clock.js": "export function now() { return 0; }",
    "tests/price-tag.test.js": 'import PriceTag from "../src/components/PriceTag.vue"; export default PriceTag;',
    "tests/clock.test.js": 'import { now } from "../src/clock.js"; export default now;',
  };
}

async function planVueChain(files: Record<string, string>) {
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    const change = delta("src/format/price.js");
    const impact = new ImpactAnalyzer().analyze(change, graph, graph.profile);
    const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: change, impact, profile: graph.profile });
    return { graph, impact, plan };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("Vue barrel chain selects only the component's test when evidence is complete", async () => {
  const { graph, impact, plan } = await planVueChain(vueChainFixture());
  assert.deepEqual(graph.adapterBlockers, []);
  assert.equal(impact.fallbackRequired, false);
  assert.deepEqual(impact.affectedTests.map((item) => item.path), ["tests/price-tag.test.js"]);
  assert.equal(plan.mode, "SELECTIVE");
  assert.deepEqual(plan.selectedTests, ["tests/price-tag.test.js"]);
  assert.deepEqual(plan.skippedTests, ["tests/clock.test.js"]);
});

test("Vue barrel chain with an unresolvable component import runs every test", async () => {
  const { impact, plan } = await planVueChain(vueChainFixture('import "./does-not-exist.js";'));
  assert.equal(impact.fallbackRequired, true);
  assert.notEqual(impact.fallbackReasons.length, 0);
  assert.equal(plan.mode, "FULL");
  assert.deepEqual([...plan.selectedTests].sort(), ["tests/clock.test.js", "tests/price-tag.test.js"]);
  assert.deepEqual(plan.skippedTests, []);
});

test("Maven multi-module source change reaches downstream module tests", async () => {
  const root = fixture({
    "pom.xml": `<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>library</module><module>application</module></modules></project>`,
    "library/pom.xml": `<project><parent><groupId>example</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>library</artifactId></project>`,
    "library/src/main/java/example/Library.java": "package example; public class Library {}",
    "application/pom.xml": `<project><parent><groupId>example</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>application</artifactId><dependencies><dependency><groupId>example</groupId><artifactId>library</artifactId><version>1</version></dependency></dependencies></project>`,
    "application/src/main/java/example/App.java": "package example; public class App {}",
    "application/src/test/java/example/AppTest.java": "package example; public class AppTest {}",
  });
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.equal(classifyRepositoryProject(root).capable, true);
    assert.deepEqual(graph.adapterBlockers, []);
    const impact = new ImpactAnalyzer().analyze(delta("library/src/main/java/example/Library.java"), graph, graph.profile);
    assert.equal(impact.fallbackRequired, false);
    assert.deepEqual(impact.affectedTests.map((item) => item.path), ["application/src/test/java/example/AppTest.java"]);
    const plan = planSelectiveTestCommands(graph.profile, impact.affectedTests.map((item) => item.path));
    assert.equal(plan.groups[0]?.runnerId, "maven:surefire");
    assert.deepEqual(plan.commands[0]?.args, ["-pl", "application", "-am", "test"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Maven plan uses the repository's declared CI lifecycle and profiles", async () => {
  const root = fixture({
    "diffci.json": JSON.stringify({ maven: { goal: "verify", profiles: ["run-its"] } }),
    "pom.xml": "<project><groupId>example</groupId><artifactId>parent</artifactId><version>1</version><modules><module>tools</module></modules></project>",
    "tools/pom.xml": "<project><artifactId>tools</artifactId></project>",
    "tools/src/main/java/example/Tool.java": "package example; public class Tool {}",
    "tools/src/test/java/example/ToolTest.java": "package example; public class ToolTest {}",
  });
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    const plan = planSelectiveTestCommands(graph.profile, ["tools/src/test/java/example/ToolTest.java"]);
    assert.deepEqual(plan.commands[0]?.args, ["-pl", "tools", "-am", "verify", "-P", "run-its"]);

    writeFileSync(join(root, "diffci.json"), JSON.stringify({ maven: { goal: "deploy", profiles: ["run-its;unsafe"] } }));
    const invalid = await buildDependencyGraph({ repoPath: root });
    assert.ok(invalid.adapterBlockers?.includes("Invalid Maven lifecycle goal or profiles"));
    const refused = planSelectiveTestCommands(invalid.profile, ["tools/src/test/java/example/ToolTest.java"]);
    assert.deepEqual(refused.commands, []);
    assert.match(refused.refusalReason ?? "", /Invalid Maven lifecycle goal or profiles/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const warm of [false, true]) test(`Spring gs-multi-module selects application with a ${warm ? "warm" : "cold"} parent cache`, async () => {
  const root = fixture({
    ".mvn/maven.config": "-Dmaven.repo.local=.maven-cache\n",
    ...(warm ? { ".maven-cache/org/springframework/boot/spring-boot-starter-parent/3.5.11/spring-boot-starter-parent-3.5.11.pom": "<project><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.5.11</version><packaging>pom</packaging></project>" } : {}),
    "pom.xml": `<project><groupId>org.springframework</groupId><artifactId>gs-multi-module</artifactId><version>0.0.1-SNAPSHOT</version><packaging>pom</packaging><modules><module>library</module><module>application</module><module>unrelated</module></modules></project>`,
    "library/pom.xml": `<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.5.11</version></parent><groupId>com.example</groupId><artifactId>library</artifactId><version>0.0.1-SNAPSHOT</version></project>`,
    "library/src/main/java/com/example/service/MyService.java": "package com.example.service; public class MyService {}",
    "library/src/test/java/com/example/service/MyServiceTest.java": "package com.example.service; public class MyServiceTest {}",
    "application/pom.xml": `<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.5.11</version></parent><groupId>com.example</groupId><artifactId>application</artifactId><version>0.0.1-SNAPSHOT</version><dependencies><dependency><groupId>com.example</groupId><artifactId>library</artifactId><version>\${project.version}</version></dependency></dependencies></project>`,
    "application/src/main/java/com/example/application/DemoApplication.java": "package com.example.application; public class DemoApplication {}",
    "application/src/test/java/com/example/application/DemoApplicationTest.java": "package com.example.application; public class DemoApplicationTest {}",
    "unrelated/pom.xml": `<project><parent><groupId>org.springframework</groupId><artifactId>gs-multi-module</artifactId><version>0.0.1-SNAPSHOT</version></parent><groupId>com.example</groupId><artifactId>unrelated</artifactId></project>`,
    "unrelated/src/test/java/com/example/unrelated/OtherTest.java": "package com.example.unrelated; public class OtherTest {}",
  });
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.profile.mavenExternalParents?.map(parent => parent.status), Array(2).fill(warm ? "read" : "missing"));
    const impact = new ImpactAnalyzer().analyze(delta("library/src/main/java/com/example/service/MyService.java"), graph, graph.profile);
    assert.equal(impact.fallbackRequired, false);
    assert.deepEqual(impact.affectedTests.map((item) => item.path), [
      "application/src/test/java/com/example/application/DemoApplicationTest.java",
      "library/src/test/java/com/example/service/MyServiceTest.java",
    ]);
    const plan = planSelectiveTestCommands(graph.profile, impact.affectedTests.map((item) => item.path));
    assert.deepEqual(plan.commands[0]?.args, ["-pl", "application,library", "-am", "test"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Maven Kotlin multi-module source change reaches downstream tests", async () => {
  const root = fixture({
    "pom.xml": `<project><groupId>org.example</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>common</module><module>selector</module></modules></project>`,
    "common/pom.xml": `<project><parent><groupId>org.example</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>common</artifactId></project>`,
    "common/src/main/kotlin/org/example/Config.kt": "package org.example; class Config",
    "common/src/test/kotlin/org/example/ConfigTest.kt": "package org.example; class ConfigTest",
    "selector/pom.xml": `<project><parent><groupId>org.example</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>selector</artifactId><dependencies><dependency><groupId>org.example</groupId><artifactId>common</artifactId><version>1</version></dependency></dependencies></project>`,
    "selector/src/main/kotlin/org/example/Selector.kt": "package org.example; class Selector",
    "selector/src/test/kotlin/org/example/SelectorTest.kt": "package org.example; class SelectorTest",
  });
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.equal(classifyRepositoryProject(root).capable, true);
    assert.deepEqual(graph.adapterBlockers, []);
    const impact = new ImpactAnalyzer().analyze(delta("common/src/main/kotlin/org/example/Config.kt"), graph, graph.profile);
    assert.equal(impact.fallbackRequired, false);
    assert.deepEqual(impact.affectedTests.map((item) => item.path), [
      "common/src/test/kotlin/org/example/ConfigTest.kt",
      "selector/src/test/kotlin/org/example/SelectorTest.kt",
    ]);
    const plan = planSelectiveTestCommands(graph.profile, impact.affectedTests.map((item) => item.path));
    assert.deepEqual(plan.commands[0]?.args, ["-pl", "common,selector", "-am", "test"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Jicofo-style Maven property dependency connects Kotlin modules", async () => {
  const root = fixture({
    "pom.xml": `<project><groupId>org.jitsi</groupId><artifactId>jicofo-parent</artifactId><version>1.1-SNAPSHOT</version><packaging>pom</packaging><modules><module>jicofo-common</module><module>jicofo-selector</module></modules></project>`,
    "jicofo-common/pom.xml": `<project><parent><groupId>org.jitsi</groupId><artifactId>jicofo-parent</artifactId><version>1.1-SNAPSHOT</version></parent><artifactId>jicofo-common</artifactId></project>`,
    "jicofo-common/src/main/kotlin/org/jitsi/jicofo/JicofoConfig.kt": "package org.jitsi.jicofo; class JicofoConfig",
    "jicofo-common/src/test/kotlin/org/jitsi/jicofo/JicofoConfigTest.kt": "package org.jitsi.jicofo; class JicofoConfigTest",
    "jicofo-selector/pom.xml": `<project><parent><groupId>org.jitsi</groupId><artifactId>jicofo-parent</artifactId><version>1.1-SNAPSHOT</version></parent><artifactId>jicofo-selector</artifactId><dependencies><dependency><groupId>\${project.groupId}</groupId><artifactId>jicofo-common</artifactId><version>\${project.version}</version></dependency></dependencies></project>`,
    "jicofo-selector/src/main/kotlin/org/jitsi/jicofo/bridge/BridgeSelector.kt": "package org.jitsi.jicofo.bridge; class BridgeSelector",
    "jicofo-selector/src/test/kotlin/org/jitsi/jicofo/bridge/BridgeSelectorTest.kt": "package org.jitsi.jicofo.bridge; class BridgeSelectorTest",
  });
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    const impact = new ImpactAnalyzer().analyze(delta("jicofo-common/src/main/kotlin/org/jitsi/jicofo/JicofoConfig.kt"), graph, graph.profile);
    assert.equal(impact.fallbackRequired, false);
    assert.deepEqual(impact.affectedTests.map((item) => item.path), [
      "jicofo-common/src/test/kotlin/org/jitsi/jicofo/JicofoConfigTest.kt",
      "jicofo-selector/src/test/kotlin/org/jitsi/jicofo/bridge/BridgeSelectorTest.kt",
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Jicofo-style three-module reactor propagates common changes through selector to jicofo", async () => {
  const root = fixture({
    "pom.xml": `<project><groupId>org.jitsi</groupId><artifactId>jicofo-parent</artifactId><version>1.1-SNAPSHOT</version><packaging>pom</packaging><modules><module>jicofo-common</module><module>jicofo-selector</module><module>jicofo</module></modules></project>`,
    "jicofo-common/pom.xml": `<project><parent><groupId>org.jitsi</groupId><artifactId>jicofo-parent</artifactId><version>1.1-SNAPSHOT</version></parent><artifactId>jicofo-common</artifactId></project>`,
    "jicofo-common/src/main/kotlin/org/jitsi/jicofo/JicofoConfig.kt": "package org.jitsi.jicofo; class JicofoConfig",
    "jicofo-common/src/test/kotlin/org/jitsi/jicofo/JicofoConfigTest.kt": "package org.jitsi.jicofo; class JicofoConfigTest",
    "jicofo-selector/pom.xml": `<project><parent><groupId>org.jitsi</groupId><artifactId>jicofo-parent</artifactId><version>1.1-SNAPSHOT</version></parent><artifactId>jicofo-selector</artifactId><dependencies><dependency><groupId>\${project.groupId}</groupId><artifactId>jicofo-common</artifactId></dependency></dependencies></project>`,
    "jicofo-selector/src/main/kotlin/org/jitsi/jicofo/bridge/BridgeSelector.kt": "package org.jitsi.jicofo.bridge; class BridgeSelector",
    "jicofo-selector/src/test/kotlin/org/jitsi/jicofo/bridge/BridgeSelectorTest.kt": "package org.jitsi.jicofo.bridge; class BridgeSelectorTest",
    "jicofo/pom.xml": `<project><parent><groupId>org.jitsi</groupId><artifactId>jicofo-parent</artifactId><version>1.1-SNAPSHOT</version></parent><artifactId>jicofo</artifactId><dependencies><dependency><groupId>\${project.groupId}</groupId><artifactId>jicofo-common</artifactId></dependency><dependency><groupId>\${project.groupId}</groupId><artifactId>jicofo-selector</artifactId></dependency></dependencies></project>`,
    "jicofo/src/main/kotlin/org/jitsi/jicofo/JicofoServices.kt": "package org.jitsi.jicofo; class JicofoServices",
    "jicofo/src/test/kotlin/org/jitsi/jicofo/JicofoServicesTest.kt": "package org.jitsi.jicofo; class JicofoServicesTest",
  });
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    const impact = new ImpactAnalyzer().analyze(delta("jicofo-common/src/main/kotlin/org/jitsi/jicofo/JicofoConfig.kt"), graph, graph.profile);
    assert.equal(impact.fallbackRequired, false);
    assert.deepEqual(impact.affectedTests.map((item) => item.path), [
      "jicofo-common/src/test/kotlin/org/jitsi/jicofo/JicofoConfigTest.kt",
      "jicofo-selector/src/test/kotlin/org/jitsi/jicofo/bridge/BridgeSelectorTest.kt",
      "jicofo/src/test/kotlin/org/jitsi/jicofo/JicofoServicesTest.kt",
    ]);
    const plan = planSelectiveTestCommands(graph.profile, impact.affectedTests.map((item) => item.path));
    assert.deepEqual(plan.commands[0]?.args, ["-pl", "jicofo,jicofo-common,jicofo-selector", "-am", "test"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function mavenSafetyFixture(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "pom.xml": "<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>library</module><module>application</module><module>unrelated</module></modules></project>",
    "library/pom.xml": "<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>library</artifactId><version>1</version></project>",
    "library/src/main/java/example/Library.java": "package example; public class Library {}",
    "library/src/test/java/example/LibraryTest.java": "package example; public class LibraryTest {}",
    "application/pom.xml": "<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>application</artifactId><version>1</version><dependencies><dependency><groupId>example</groupId><artifactId>library</artifactId><version>1</version></dependency></dependencies></project>",
    "application/src/main/java/example/App.java": "package example; public class App {}",
    "application/src/test/java/example/AppTest.java": "package example; public class AppTest {}",
    "unrelated/pom.xml": "<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>unrelated</artifactId><version>1</version></project>",
    "unrelated/src/main/java/example/Other.java": "package example; public class Other {}",
    "unrelated/src/test/java/example/OtherTest.java": "package example; public class OtherTest {}",
    ...extra,
  };
}

function mavenSafetyPlan(graph: Awaited<ReturnType<typeof buildDependencyGraph>>, changed: string) {
  const change = delta(changed);
  const impact = new ImpactAnalyzer().analyze(change, graph, graph.profile);
  return new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: change, impact, profile: graph.profile });
}

test("Maven discovers the default Surefire Test prefix without an empty selective result", async () => {
  const files = mavenSafetyFixture();
  delete files["application/src/test/java/example/AppTest.java"];
  files["application/src/test/java/example/TestApp.java"] = "package example; public class TestApp {}";
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    const plan = mavenSafetyPlan(graph, "application/src/main/java/example/App.java");
    assert.equal(plan.mode, "SELECTIVE");
    assert.ok(plan.selectedTests.includes("application/src/test/java/example/TestApp.java"));
    assert.ok(plan.skippedTests.includes("unrelated/src/test/java/example/OtherTest.java"));
    assert.deepEqual(plan.commandSpecs[0]?.args, ["-pl", "application", "-am", "test"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const mavenLibrary = "library/src/main/java/example/Library.java";
const mavenDependency = (artifactId: string) => `<dependency><groupId>example</groupId><artifactId>${artifactId}</artifactId><version>1</version></dependency>`;
/** `application` reaches `library` only through `generated`, whose sources exist only after a build. */
function mavenSourcelessFixture(generated: string, extra: Record<string, string> = {}): Record<string, string> {
  return mavenSafetyFixture({
    "pom.xml": "<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>library</module><module>generated</module><module>application</module><module>unrelated</module></modules></project>",
    "generated/pom.xml": `<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>generated</artifactId><version>1</version>${generated}</project>`,
    "application/pom.xml": `<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>application</artifactId><version>1</version><dependencies>${mavenDependency("generated")}</dependencies></project>`,
    ...extra,
  });
}

for (const [name, files] of Object.entries({
  "a module with only generated sources": mavenSourcelessFixture(`<dependencies>${mavenDependency("library")}</dependencies>`),
  "a POM-packaged dependency bundle": mavenSourcelessFixture(`<packaging>pom</packaging><dependencies>${mavenDependency("library")}</dependencies>`),
  "a self-closing dependencyManagement": mavenSourcelessFixture(`<dependencyManagement/><dependencies>${mavenDependency("library")}</dependencies><profiles><profile><id>p</id><dependencyManagement></dependencyManagement></profile></profiles>`),
  "a chain of source-free modules": mavenSourcelessFixture(`<dependencies>${mavenDependency("second")}</dependencies>`, {
    "second/pom.xml": `<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>second</artifactId><version>1</version><dependencies>${mavenDependency("generated")}${mavenDependency("library")}</dependencies></project>`,
  }),
  "dependencies the source-free module inherits": mavenSourcelessFixture("<parent><groupId>example</groupId><artifactId>base</artifactId><version>1</version><relativePath>../base/pom.xml</relativePath></parent>", {
    "base/pom.xml": `<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>base</artifactId><version>1</version><packaging>pom</packaging><dependencies>${mavenDependency("library")}</dependencies></project>`,
  }),
})) {
  test(`Maven follows dependencies through ${name}`, async () => {
    const root = fixture(files);
    try {
      const plan = mavenSafetyPlan(await buildDependencyGraph({ repoPath: root }), mavenLibrary);
      assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
      assert.ok(plan.selectedTests.includes("application/src/test/java/example/AppTest.java"));
      assert.ok(plan.skippedTests.includes("unrelated/src/test/java/example/OtherTest.java"));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("Maven dependencyManagement in a source-free BOM links no modules", async () => {
  const root = fixture(mavenSourcelessFixture(`<packaging>pom</packaging><dependencyManagement><dependencies>${mavenDependency("library")}${mavenDependency("application")}${mavenDependency("unrelated")}</dependencies></dependencyManagement>`));
  try {
    const plan = mavenSafetyPlan(await buildDependencyGraph({ repoPath: root }), mavenLibrary);
    assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
    assert.deepEqual(plan.selectedTests, ["library/src/test/java/example/LibraryTest.java"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Maven generator input in a source-free module requires full validation", async () => {
  const changed = "generated/api/openapi.yaml";
  const root = fixture(mavenSourcelessFixture("", { [changed]: "openapi: 3.0.0" }));
  try {
    assert.equal(mavenSafetyPlan(await buildDependencyGraph({ repoPath: root }), changed).mode, "FULL");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const scope of ["main", "test"]) {
  test(`Maven ${scope} resource changes select owning and downstream module tests`, async () => {
    const changed = `library/src/${scope}/resources/settings.json`;
    const root = fixture(mavenSafetyFixture({ [changed]: '{"value":2}' }));
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const plan = mavenSafetyPlan(graph, changed);
      assert.equal(plan.mode, "SELECTIVE");
      assert.ok(plan.selectedTests.includes("library/src/test/java/example/LibraryTest.java"));
      assert.ok(plan.selectedTests.includes("application/src/test/java/example/AppTest.java"));
      assert.ok(plan.skippedTests.includes("unrelated/src/test/java/example/OtherTest.java"));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("Maven resource-only dependency modules propagate resource changes to consuming tests", async () => {
  const changed = "library/src/main/resources/settings.json";
  const files = mavenSafetyFixture({ [changed]: '{"value":2}' });
  delete files["library/src/main/java/example/Library.java"];
  delete files["library/src/test/java/example/LibraryTest.java"];
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    const plan = mavenSafetyPlan(graph, changed);
    assert.equal(plan.mode, "SELECTIVE");
    assert.ok(plan.selectedTests.includes("application/src/test/java/example/AppTest.java"));
    assert.ok(plan.skippedTests.includes("unrelated/src/test/java/example/OtherTest.java"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A plain relative root resolves, also from ${project.basedir} (maven-test-source-directory.test.ts); one
// interpolated from another property doesn't.
for (const [element, declared, path] of [["sourceDirectory", "${source.root}", "src/java/example/App.java"], ["testSourceDirectory", "${test.root}/tests", "tests/example/BehaviorTest.java"]]) {
  test(`Maven custom ${element} requires full validation`, async () => {
    const files = mavenSafetyFixture({
      "application/pom.xml": `<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>application</artifactId><version>1</version><build><${element}>${declared}</${element}></build></project>`,
      [`application/${path}`]: "package example; public class Behavior {}",
    });
    const root = fixture(files);
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.ok(graph.adapterBlockers?.some(reason => /custom source roots/i.test(reason)));
      const plan = mavenSafetyPlan(graph, `application/${path}`);
      assert.equal(plan.mode, "FULL");
      assert.deepEqual(plan.skippedTests, []);
      const command = planSelectiveTestCommands(graph.profile, ["application/src/test/java/example/AppTest.java"]);
      assert.deepEqual(command.commands, []);
      assert.match(command.refusalReason ?? "", /custom source roots/i);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

// #89: a property the POM defines resolves (maven-properties.test.ts covers the chain and maven.config).
test("Maven dependency coordinates interpolated from the POM's own properties narrow", async () => {
  const root = fixture(mavenSafetyFixture({
    "application/pom.xml": "<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>application</artifactId><version>1</version><properties><library.name>library</library.name></properties><dependencies><dependency><groupId>example</groupId><artifactId>${library.name}</artifactId><version>1</version></dependency></dependencies></project>",
  }));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.ok(!graph.adapterBlockers?.some(reason => /unresolved dependency coordinates/i.test(reason)), graph.adapterBlockers?.join("; "));
    const plan = mavenSafetyPlan(graph, "library/src/main/java/example/Library.java");
    assert.equal(plan.mode, "SELECTIVE");
    assert.ok(plan.selectedTests.includes("application/src/test/java/example/AppTest.java"));
    assert.ok(plan.skippedTests.includes("unrelated/src/test/java/example/OtherTest.java"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Maven unresolved interpolated dependency coordinates require full validation", async () => {
  const root = fixture(mavenSafetyFixture({
    "application/pom.xml": "<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>application</artifactId><version>1</version><dependencies><dependency><groupId>example</groupId><artifactId>${library.name}</artifactId><version>1</version></dependency></dependencies></project>",
  }));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.ok(graph.adapterBlockers?.some(reason => /unresolved dependency coordinates/i.test(reason)));
    const plan = mavenSafetyPlan(graph, "library/src/main/java/example/Library.java");
    assert.equal(plan.mode, "FULL");
    assert.ok(plan.selectedTests.includes("application/src/test/java/example/AppTest.java"));
    assert.deepEqual(plan.skippedTests, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Maven target output does not change module ownership or test selection (#542)", async () => {
  const sourceInTargetPackage = "library/src/main/java/example/target/TargetCode.java";
  const files = mavenSafetyFixture({ [sourceInTargetPackage]: "package example.target; public class TargetCode {}" });
  files["pom.xml"] = files["pom.xml"]!.replace("</modules>", "<!-- <module>target</module> --></modules>");
  const root = fixture(files);
  try {
    const clean = await buildDependencyGraph({ repoPath: root });
    const expected = mavenSafetyPlan(clean, sourceInTargetPackage);
    assert.equal(expected.mode, "SELECTIVE", expected.fallbackReasons.join("; "));
    assert.ok(expected.selectedTests.includes("library/src/test/java/example/LibraryTest.java"));

    for (const output of ["target", "library/target"]) {
      const generated = join(root, output, "META-INF/maven/example/generated");
      mkdirSync(generated, { recursive: true });
      writeFileSync(join(generated, "pom.xml"), "<project><groupId>example</groupId><artifactId>generated</artifactId><build><sourceDirectory>${generated.sources}</sourceDirectory></build></project>");
      writeFileSync(join(generated, "Generated.java"), "package example; class Generated {} ");
    }

    const built = await buildDependencyGraph({ repoPath: root });
    const actual = mavenSafetyPlan(built, sourceInTargetPackage);
    assert.deepEqual(built.adapterBlockers, clean.adapterBlockers);
    assert.equal(actual.mode, expected.mode);
    assert.deepEqual(actual.selectedTests, expected.selectedTests);
    assert.deepEqual(actual.commandSpecs, expected.commandSpecs);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const [declaration, moduleDir] of [["target", "target"], ["./target", "target"], ["target/app", "target/app"]] as const) {
  test(`Maven keeps a reactor module declared as ${declaration} (#542)`, async () => {
    const files = mavenSafetyFixture();
    files["pom.xml"] = files["pom.xml"]!.replace("<module>application</module>", `<module>${declaration}</module>`);
    for (const [path, content] of Object.entries(files)) {
      if (!path.startsWith("application/")) continue;
      files[path.replace(/^application/, moduleDir)] = content;
      delete files[path];
    }

    const root = fixture(files);
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const moduleTest = `${moduleDir}/src/test/java/example/AppTest.java`;
      const upstreamPlan = mavenSafetyPlan(graph, "library/src/main/java/example/Library.java");
      assert.equal(upstreamPlan.mode, "SELECTIVE");
      assert.deepEqual([...upstreamPlan.selectedTests].sort(), ["library/src/test/java/example/LibraryTest.java", moduleTest]);
      assert.deepEqual(upstreamPlan.commandSpecs[0]?.args, ["-pl", `library,${moduleDir}`, "-am", "test"]);

      const modulePlan = mavenSafetyPlan(graph, `${moduleDir}/src/main/java/example/App.java`);
      assert.equal(modulePlan.mode, "SELECTIVE");
      assert.deepEqual(modulePlan.selectedTests, [moduleTest]);
      assert.deepEqual(modulePlan.commandSpecs[0]?.args, ["-pl", moduleDir, "-am", "test"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

for (const [name, moduleDir, declare] of [
  // The POM beside target/ says nothing about it; the reactor root declares the module.
  ["the reactor root", "library/target", (files: Record<string, string>) => {
    files["pom.xml"] = files["pom.xml"]!.replace("<module>application</module>", "<module>library/target</module>");
  }],
  ["a sibling module", "library/target", (files: Record<string, string>) => {
    files["pom.xml"] = files["pom.xml"]!.replace("<module>application</module>", "<module>aggregator</module>");
    files["aggregator/pom.xml"] = "<project><groupId>example</groupId><artifactId>aggregator</artifactId><version>1</version><packaging>pom</packaging><modules><module>../library/target</module></modules></project>";
  }],
  ["a module that is itself under target/", "library/target/app", (files: Record<string, string>) => {
    files["pom.xml"] = files["pom.xml"]!.replace("<module>application</module>", "<module>unrelated/target</module>");
    files["unrelated/target/pom.xml"] = "<project><groupId>example</groupId><artifactId>aggregator</artifactId><version>1</version><packaging>pom</packaging><modules><module>../../library/target/app</module></modules></project>";
  }],
  ["a property in the reactor root", "library/target", (files: Record<string, string>) => {
    files["pom.xml"] = files["pom.xml"]!.replace("<module>application</module>", "<module>${app.dir}</module>");
  }],
] as const) {
  test(`Maven keeps a module under target/ declared by ${name} (#545)`, async () => {
    const files = mavenSafetyFixture();
    declare(files);
    for (const [path, content] of Object.entries(files)) {
      if (!path.startsWith("application/")) continue;
      files[path.replace(/^application/, moduleDir)] = content;
      delete files[path];
    }
    const root = fixture(files);
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const moduleTest = `${moduleDir}/src/test/java/example/AppTest.java`;
      const upstreamPlan = mavenSafetyPlan(graph, "library/src/main/java/example/Library.java");
      assert.equal(upstreamPlan.mode, "SELECTIVE", upstreamPlan.fallbackReasons.join("; "));
      assert.deepEqual([...upstreamPlan.selectedTests].sort(), ["library/src/test/java/example/LibraryTest.java", moduleTest]);
      assert.deepEqual(mavenSafetyPlan(graph, `${moduleDir}/src/main/java/example/App.java`).selectedTests, [moduleTest]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("Maven ignores module declarations in POMs generated under target/ (#545)", async () => {
  const files = mavenSafetyFixture({
    "unrelated/target/generated/pom.xml": "<project><groupId>example</groupId><artifactId>generated</artifactId><version>1</version><modules><module>../../../library/target</module></modules></project>",
    "library/target/pom.xml": "<project><groupId>example</groupId><artifactId>copy</artifactId><version>1</version></project>",
    "library/target/src/test/java/example/CopyTest.java": "package example; public class CopyTest {}",
  });
  const root = fixture(files);
  try {
    assert.deepEqual(adapterFiles(root).filter((path) => path.includes("target/")), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function mavenParentFixture(parentDependencies: string, childGroup = ""): Record<string, string> {
  return mavenSafetyFixture({
    "pom.xml": "<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>library</module><module>application-parent</module><module>application</module><module>unrelated</module></modules></project>",
    "application-parent/pom.xml": `<project><modelVersion>4.0.0</modelVersion><parent><groupId>example</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>application-parent</artifactId><version>1</version><packaging>pom</packaging>${parentDependencies}</project>`,
    "application/pom.xml": `<project><modelVersion>4.0.0</modelVersion><parent><groupId>example</groupId><artifactId>application-parent</artifactId><version>1</version><relativePath>../application-parent/pom.xml</relativePath></parent>${childGroup}<artifactId>application</artifactId></project>`,
  });
}

// #89 / xamops: a local parent's <dependencies> are inherited by its children, so they become the child's
// edges instead of a repository-wide fallback that made every change, even frontend-only ones, run in full.
test("Maven local parent dependencies are inherited by the child module", async () => {
  const root = fixture(mavenParentFixture("<dependencies><dependency><groupId>example</groupId><artifactId>library</artifactId><version>1</version></dependency></dependencies>"));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.ok(!graph.adapterBlockers?.some(reason => /parent dependency inheritance/i.test(reason)));
    const plan = mavenSafetyPlan(graph, "library/src/main/java/example/Library.java");
    assert.equal(plan.mode, "SELECTIVE");
    assert.ok(plan.selectedTests.includes("library/src/test/java/example/LibraryTest.java"));
    assert.ok(plan.selectedTests.includes("application/src/test/java/example/AppTest.java"));
    assert.ok(plan.skippedTests.includes("unrelated/src/test/java/example/OtherTest.java"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Maven inherited dependencies reach through every local ancestor", async () => {
  const files = mavenParentFixture("");
  files["pom.xml"] = files["pom.xml"]!.replace("</modules>", "</modules><dependencies><dependency><groupId>example</groupId><artifactId>library</artifactId><version>1</version></dependency></dependencies>");
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    const plan = mavenSafetyPlan(graph, "library/src/main/java/example/Library.java");
    assert.ok(plan.selectedTests.includes("application/src/test/java/example/AppTest.java"));
    assert.deepEqual(plan.skippedTests.filter(path => path.startsWith("application/")), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Maven inherited dependencies resolve project.groupId in the child's context", async () => {
  const root = fixture(mavenParentFixture("<dependencies><dependency><groupId>${project.groupId}</groupId><artifactId>library</artifactId></dependency></dependencies>", "<groupId>example</groupId>"));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.ok(!graph.adapterBlockers?.some(reason => /unresolved dependency coordinates/i.test(reason)));
    const plan = mavenSafetyPlan(graph, "library/src/main/java/example/Library.java");
    assert.ok(plan.selectedTests.includes("application/src/test/java/example/AppTest.java"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Maven unresolved inherited dependency coordinates still require full validation", async () => {
  const root = fixture(mavenParentFixture("<dependencies><dependency><groupId>${shared.group}</groupId><artifactId>library</artifactId></dependency></dependencies>"));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.ok(graph.adapterBlockers?.some(reason => /application\/pom\.xml: unresolved dependency coordinates/i.test(reason)));
    const plan = mavenSafetyPlan(graph, "library/src/main/java/example/Library.java");
    assert.equal(plan.mode, "FULL");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Maven external parent dependencies (BOMs, starters) narrow normally", async () => {
  const root = fixture(mavenParentFixture("<dependencyManagement><dependencies><dependency><groupId>org.springframework.cloud</groupId><artifactId>spring-cloud-dependencies</artifactId><version>${spring-cloud.version}</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-jackson2</artifactId></dependency></dependencies>"));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    const plan = mavenSafetyPlan(graph, "unrelated/src/main/java/example/Other.java");
    assert.equal(plan.mode, "SELECTIVE");
    assert.deepEqual(plan.selectedTests, ["unrelated/src/test/java/example/OtherTest.java"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const changed of ["pom.xml", "application-parent/pom.xml"]) {
  test(`Maven changed parent POM ${changed} still runs every module's tests`, async () => {
    const root = fixture(mavenParentFixture("<dependencies><dependency><groupId>example</groupId><artifactId>library</artifactId><version>1</version></dependency></dependencies>"));
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const plan = mavenSafetyPlan(graph, changed);
      assert.ok(plan.selectedTests.includes("application/src/test/java/example/AppTest.java"));
      assert.ok(plan.mode === "FULL" || plan.skippedTests.length === 0, `${changed}: ${plan.mode} skipped ${plan.skippedTests.join(", ")}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
