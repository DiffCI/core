// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { buildDependencyGraph, classifyRepositoryProject } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";
import type { GitDelta } from "../../src/git/types.js";

// #68 step 4: the Gradle adapter is registered, so a Gradle build is planned end to end through the real
// graph, impact analyzer and command planner.

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-gradle-e2e-"));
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

const java = (name: string) => `package example; public class ${name} {}`;

const build: Record<string, string> = {
  "settings.gradle.kts": "rootProject.name = \"demo\"\ninclude(\":util\", \":core\", \":app\", \":other\")\n",
  "build.gradle.kts": "plugins { java }\n",
  "gradle.properties": "org.gradle.jvmargs=-Xmx1g\n",
  "gradle/libs.versions.toml": "[versions]\njunit = \"5.10.0\"\n",
  "gradle/wrapper/gradle-wrapper.properties": "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.10-bin.zip\n",
  "gradlew": "#!/bin/sh\nexec java -jar gradle/wrapper/gradle-wrapper.jar \"$@\"\n",
  "util/build.gradle.kts": "plugins { `java-library` }\n",
  "util/src/main/java/example/Util.java": java("Util"),
  "util/src/test/java/example/UtilTest.java": java("UtilTest"),
  "core/build.gradle.kts": "plugins { `java-library` }\ndependencies {\n    api(project(\":util\"))\n}\n",
  "core/src/main/java/example/Core.java": java("Core"),
  "core/src/main/resources/core.properties": "name=core\n",
  "core/src/test/java/example/CoreTest.java": java("CoreTest"),
  "app/build.gradle": "plugins { id 'application' }\ndependencies {\n    implementation project(':core')\n}\n",
  "app/src/main/kotlin/example/App.kt": "package example\nclass App",
  "app/src/test/kotlin/example/AppTest.kt": "package example\nclass AppTest",
  "other/build.gradle.kts": "plugins { java }\n",
  "other/src/main/java/example/Other.java": java("Other"),
  "other/src/test/java/example/OtherTest.java": java("OtherTest"),
};

async function plan(files: Record<string, string>, changed: string) {
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    const impact = new ImpactAnalyzer().analyze(delta(changed), graph, graph.profile);
    const tests = impact.affectedTests.map((item) => item.path).sort();
    return { graph, impact, tests, command: planSelectiveTestCommands(graph.profile, tests) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

describe("Gradle test fixtures (#544)", () => {
  const appBuild = "plugins { id 'application' }\ndependencies {\n    testImplementation testFixtures(project(':core'))\n}\n";
  for (const [extension, plugin, source] of [
    ["gradle.kts", "`java-test-fixtures`", "java/example/HelperTest.java"],
    ["gradle.kts", 'id("java-test-fixtures")\n    kotlin("jvm")', "kotlin/example/HelperTest.kt"],
    ["gradle", "id 'java-test-fixtures'", "java/example/HelperTest.java"],
  ]) {
    test(`selects the fixture's project and consumer for ${plugin.split("\n")[0]}`, async () => {
      const path = `core/src/testFixtures/${source}`;
      const corePlugin = extension === "gradle" ? "id 'java-library'" : "`java-library`";
      const files: Record<string, string> = { ...build, "app/build.gradle": appBuild, [path]: source.endsWith(".kt") ? "package example\nclass HelperTest" : java("HelperTest") };
      delete files["core/build.gradle.kts"];
      files[`core/build.${extension}`] = `plugins {\n    ${corePlugin}\n    ${plugin}\n}\n`;
      const { graph, impact, tests, command } = await plan(files, path);
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.equal(graph.profile.gradleTestProjects?.[path], undefined);
      assert.deepEqual(tests, ["app/src/test/kotlin/example/AppTest.kt", "core/src/test/java/example/CoreTest.java"]);
      assert.deepEqual(command.commands, [{ executable: "./gradlew", args: [":app:test", ":core:test", "--continue"] }]);
    });
  }

  for (const [label, core, blocker] of [
    ["a missing plugin", "plugins { `java-library` }", /JVM sources outside/],
    ["a commented plugin", "plugins {\n// `java-test-fixtures`\n`java-library`\n}", /JVM sources outside/],
    ["apply false", 'plugins { id("java-test-fixtures") apply false }', /JVM sources outside/],
    ["a continued apply(false)", 'plugins {\nid("java-test-fixtures")\n.apply(false)\n}', /JVM sources outside/],
    ["a plugin applied to subprojects", 'subprojects { apply(plugin = "java-test-fixtures") }', /JVM sources outside/],
    ["a source set override", "plugins { `java-test-fixtures` }\nsourceSets { named(\"testFixtures\") {} }", /custom sourceSets/],
    ["a script plugin", "plugins { `java-test-fixtures` }\napply(from = \"fixtures.gradle\")", /script plugins/],
  ] as const) {
    test(`retains full validation with ${label}`, async () => {
      const path = "core/src/testFixtures/java/example/Helper.java";
      const { impact } = await plan({ ...build, "core/build.gradle.kts": core, [path]: java("Helper") }, path);
      assert.equal(impact.fallbackRequired, true);
      assert.ok(impact.fallbackReasons.some(reason => blocker.test(reason)), impact.fallbackReasons.join("; "));
    });
  }
});

describe("Gradle adapter, registered (#68 step 4)", () => {
  test("a build is analysed by the Gradle adapter, without blockers", async () => {
    const { graph } = await plan(build, "util/src/main/java/example/Util.java");
    assert.ok(graph.profile.adapters?.some((adapter) => adapter.id === "gradle"), JSON.stringify(graph.profile.adapters));
    assert.deepEqual(graph.adapterBlockers, []);
    assert.equal(graph.profile.gradleWrapper, true);
    assert.equal(graph.profile.gradleTestProjects?.["app/src/test/kotlin/example/AppTest.kt"], ":app");
  });

  for (const [changed, tests, tasks] of [
    ["util/src/main/java/example/Util.java", ["app/src/test/kotlin/example/AppTest.kt", "core/src/test/java/example/CoreTest.java", "util/src/test/java/example/UtilTest.java"], [":app:test", ":core:test", ":util:test"]],
    ["core/src/main/java/example/Core.java", ["app/src/test/kotlin/example/AppTest.kt", "core/src/test/java/example/CoreTest.java"], [":app:test", ":core:test"]],
    ["app/src/main/kotlin/example/App.kt", ["app/src/test/kotlin/example/AppTest.kt"], [":app:test"]],
    ["other/src/test/java/example/OtherTest.java", ["other/src/test/java/example/OtherTest.java"], [":other:test"]],
  ] as const) {
    test(`a change to ${changed} selects its project and its dependents`, async () => {
      const result = await plan(build, changed);
      assert.equal(result.impact.fallbackRequired, false, result.impact.fallbackReasons.join("; "));
      assert.deepEqual(result.tests, tests);
      assert.equal(result.command.refusalReason, undefined);
      assert.deepEqual(result.command.commands, [{ executable: "./gradlew", args: [...tasks, "--continue"] }]);
    });
  }

  // #68's ground rules: edits to build files, settings, properties, the version catalog or the wrapper
  // require full validation in the first version.
  for (const changed of [
    "settings.gradle.kts", "build.gradle.kts", "core/build.gradle.kts", "app/build.gradle", "gradle.properties",
    "gradle/libs.versions.toml", "gradle/wrapper/gradle-wrapper.properties", "gradlew",
  ]) {
    test(`a change to ${changed} requires full validation`, async () => {
      const { impact } = await plan(build, changed);
      assert.equal(impact.fallbackRequired, true, `${changed} was planned selectively: ${impact.affectedTests.map((item) => item.path).join(", ")}`);
    });
  }

  // As for Maven, a changed resource such as a .properties file is not narrowed yet: it falls back.
  test("a changed resource requires full validation", async () => {
    const { impact } = await plan(build, "core/src/main/resources/core.properties");
    assert.equal(impact.fallbackRequired, true);
  });

  test("an unsupported build falls back rather than under-selecting", async () => {
    const { impact } = await plan({ ...build, "app/build.gradle": "subprojects {\n  dependencies { implementation project(':core') }\n}\n" }, "util/src/main/java/example/Util.java");
    assert.equal(impact.fallbackRequired, true);
    assert.ok(impact.fallbackReasons.some((reason) => /project reference outside a plain dependencies declaration/.test(reason)), impact.fallbackReasons.join("; "));
  });

  test("a build with both pom.xml and Gradle settings falls back", async () => {
    const { impact } = await plan({ ...build, "pom.xml": "<project><groupId>example</groupId><artifactId>demo</artifactId><version>1</version></project>" }, "util/src/main/java/example/Util.java");
    assert.equal(impact.fallbackRequired, true);
    assert.ok(impact.fallbackReasons.some((reason) => /Gradle and Maven builds in one repository/.test(reason)), impact.fallbackReasons.join("; "));
  });

  test("without the wrapper the selection stands but no command is planned", async () => {
    const files = { ...build };
    delete files.gradlew;
    const result = await plan(files, "app/src/main/kotlin/example/App.kt");
    assert.equal(result.impact.fallbackRequired, false, result.impact.fallbackReasons.join("; "));
    assert.deepEqual(result.command.commands, []);
    assert.match(result.command.refusalReason ?? "", /Gradle wrapper \(gradlew\)/);
  });

  test("a Gradle build counts as a supported project", () => {
    const root = fixture(build);
    try {
      assert.deepEqual(classifyRepositoryProject(root), { capable: true, reason: "Gradle multi-project build (project-level Java and Kotlin analysis)" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
