// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { analyzeGradle } from "../../src/repo/adapters/gradle.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";
import type { RepositoryProfile } from "../../src/repo/types.js";

// #68 step 3: `./gradlew :project:test` commands for the selected Gradle projects. The adapter is not
// registered yet (step 4), so the Gradle fields are added to an otherwise real profile.

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-gradle-command-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

let base: RepositoryProfile;
let root: string;
before(async () => {
  root = fixture({ "package.json": JSON.stringify({ name: "fixture", private: true }) });
  base = (await buildDependencyGraph({ repoPath: root })).profile;
});
after(() => rmSync(root, { recursive: true, force: true }));

const projects = {
  "core/src/test/java/example/CoreTest.java": ":core",
  "core/src/test/java/example/CoreSpec.java": ":core",
  "services/api/src/test/kotlin/example/ApiTest.kt": ":services:api",
  "src/test/java/example/RootTest.java": ":",
};
const gradle = (extra: Partial<RepositoryProfile> = {}): RepositoryProfile => ({ ...base, gradleTestProjects: projects, gradleWrapper: true, ...extra });

describe("Gradle test commands (#68 step 3)", () => {
  test("runs one test task per selected project through the wrapper", () => {
    const plan = planSelectiveTestCommands(gradle(), ["services/api/src/test/kotlin/example/ApiTest.kt", "core/src/test/java/example/CoreTest.java", "core/src/test/java/example/CoreSpec.java"]);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.commands, [{ executable: "./gradlew", args: [":core:test", ":services:api:test", "--continue"] }]);
    assert.equal(plan.groups[0]?.runnerId, "gradle:test");
    assert.deepEqual(plan.groups[0]?.paths, ["core/src/test/java/example/CoreSpec.java", "core/src/test/java/example/CoreTest.java", "services/api/src/test/kotlin/example/ApiTest.kt"]);
    assert.deepEqual(plan.unroutedPaths, []);
  });

  test("runs only the root project's own tests with :test", () => {
    const plan = planSelectiveTestCommands(gradle(), ["src/test/java/example/RootTest.java"]);
    assert.deepEqual(plan.commands, [{ executable: "./gradlew", args: [":test", "--continue"] }]);
  });

  for (const [name, profile, paths, reason] of [
    ["a test file without a verified project", gradle(), ["core/src/test/java/example/CoreTest.java", "other/src/test/java/example/OtherTest.java"], /Gradle test files require verified subproject metadata/],
    ["a JavaScript test in the same selection", gradle(), ["core/src/test/java/example/CoreTest.java", "web/app.test.ts"], /Mixed Gradle\/JavaScript selective execution/],
    ["a repository without the wrapper", gradle({ gradleWrapper: false }), ["core/src/test/java/example/CoreTest.java"], /Gradle wrapper \(gradlew\)/],
    ["a malformed project path", gradle({ gradleTestProjects: { "x/src/test/java/XTest.java": ":x; rm -rf /" } }), ["x/src/test/java/XTest.java"], /Invalid Gradle project target/],
    ["a project path without its leading colon", gradle({ gradleTestProjects: { "x/src/test/java/XTest.java": "x" } }), ["x/src/test/java/XTest.java"], /Invalid Gradle project target/],
  ] as const) {
    test(`refuses ${name}`, () => {
      const plan = planSelectiveTestCommands(profile, paths);
      assert.deepEqual(plan.commands, []);
      assert.match(plan.refusalReason ?? "", reason);
      assert.ok(plan.unroutedPaths.length > 0);
    });
  }

  test("leaves Maven selections to the Maven branch", () => {
    const plan = planSelectiveTestCommands({ ...base, mavenTestModules: { "app/src/test/java/AppTest.java": "app" } }, ["app/src/test/java/AppTest.java"]);
    assert.equal(plan.commands[0]?.executable, "mvn");
  });

  test("the adapter records the wrapper and the test-to-project map the planner reads", () => {
    const dir = fixture({
      "settings.gradle.kts": "include(\":core\")\n",
      "gradlew": "#!/bin/sh\n",
      "core/src/main/java/example/Core.java": "package example; class Core {}",
      "core/src/test/java/example/CoreTest.java": "package example; class CoreTest {}",
    });
    try {
      const result = analyzeGradle({ repoPath: dir, files: ["core/src/main/java/example/Core.java", "core/src/test/java/example/CoreTest.java", "gradlew", "settings.gradle.kts"], profile: base });
      assert.deepEqual(result.blockers, []);
      assert.equal(result.gradleWrapper, true);
      const plan = planSelectiveTestCommands({ ...base, gradleTestProjects: result.testPackages, gradleWrapper: result.gradleWrapper }, result.testFiles);
      assert.deepEqual(plan.commands, [{ executable: "./gradlew", args: [":core:test", "--continue"] }]);
      assert.equal(analyzeGradle({ repoPath: dir, files: ["core/src/main/java/example/Core.java", "settings.gradle.kts"], profile: base }).gradleWrapper, false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
