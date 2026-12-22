// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { analyzeGradle, gradleAdapter, parseGradleSettings, stripGradleComments } from "../../src/repo/adapters/gradle.js";
import type { AdapterContribution } from "../../src/repo/adapters/types.js";
import type { RepositoryProfile } from "../../src/repo/types.js";

// Step 1 of #68: map files to Gradle subprojects. The adapter is not registered yet, so it is called directly.

function analyze(files: Record<string, string>): AdapterContribution {
  const root = mkdtempSync(join(tmpdir(), "diffci-gradle-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    return analyzeGradle({ repoPath: root, files: Object.keys(files).sort(), profile: {} as RepositoryProfile });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const java = (name: string) => `package example; class ${name} {}`;

function build(settings: string, settingsFile = "settings.gradle.kts"): Record<string, string> {
  return {
    [settingsFile]: settings,
    "core/build.gradle.kts": "plugins { `java-library` }\n",
    "core/src/main/java/example/Core.java": java("Core"),
    "core/src/main/java/example/Util.java": java("Util"),
    "core/src/main/resources/messages.properties": "hello=world\n",
    "core/src/test/java/example/CoreTest.java": java("CoreTest"),
    "core/src/test/java/example/CoreSpec.java": java("CoreSpec"),
    "services/api/build.gradle": "plugins { id 'java' }\n",
    "services/api/src/main/kotlin/example/Api.kt": "package example\nclass Api",
    "services/api/src/test/kotlin/example/ApiTest.kt": "package example\nclass ApiTest",
  };
}

describe("Gradle settings (#68)", () => {
  for (const [name, settings] of [
    ["Kotlin DSL, one call", `rootProject.name = "demo"\ninclude(":core", ":services:api")\n`],
    ["Kotlin DSL, one call per project", `include("core")\ninclude("services:api")\n`],
    ["Groovy command form", `rootProject.name = 'demo'\ninclude ':core', ':services:api'\n`],
    ["Groovy command form continued after a comma", `include ':core',\n        ':services:api'\n`],
  ]) {
    test(`reads include statements: ${name}`, () => {
      const parsed = parseGradleSettings("settings.gradle", settings);
      assert.deepEqual(parsed.blockers, []);
      assert.deepEqual(parsed.projects.map(project => [project.path, project.dir]), [
        [":", ""], [":core", "core"], [":services", "services"], [":services:api", "services/api"],
      ]);
    });
  }

  test("ignores commented-out includes and keeps // inside strings", () => {
    const parsed = parseGradleSettings("settings.gradle.kts", [
      "// include(\":old\")",
      "/* include(\":older\") */",
      "pluginManagement { repositories { maven { url = uri(\"https://repo.example.com/maven\") } } }",
      "include(\":core\")",
    ].join("\n"));
    assert.deepEqual(parsed.blockers, []);
    assert.deepEqual(parsed.projects.map(project => project.path), [":", ":core"]);
  });

  test("does not mistake includeGroup in a repository filter for an include", () => {
    const parsed = parseGradleSettings("settings.gradle.kts", "dependencyResolutionManagement { repositories { mavenCentral { content { includeGroup(\"org.example\") } } } }\ninclude(\":core\")\n");
    assert.deepEqual(parsed.blockers, []);
    assert.deepEqual(parsed.projects.map(project => project.path), [":", ":core"]);
  });

  for (const [name, settings, reason] of [
    ["an interpolated name", `val name = "core"\ninclude(":$name")\n`, /computed project name/],
    ["a variable", `val modules = listOf("a")\ninclude(modules)\n`, /computed project name/],
    ["a loop", `listOf("a", "b").forEach { include(it) }\n`, /dynamic project layout/],
    ["a directory scan", `file("modules").listFiles().each { include it.name }\n`, /dynamic project layout/],
    ["a custom projectDir", `include(":core")\nproject(":core").projectDir = file("libs/core")\n`, /dynamic project layout/],
    ["an included build", `includeBuild("build-logic")\ninclude(":core")\n`, /included builds/],
    ["a name with a path", `include("../core")\n`, /unsupported project name/],
  ]) {
    test(`falls back for ${name}`, () => {
      const parsed = parseGradleSettings("settings.gradle.kts", settings as string);
      assert.ok(parsed.blockers.some(blocker => (reason as RegExp).test(blocker)), parsed.blockers.join("; "));
    });
  }

  test("strips comments without touching string contents", () => {
    assert.equal(stripGradleComments(`val a = "x // y" // gone`).trimEnd(), `val a = "x // y"`);
    assert.equal(stripGradleComments(`a /* b */ c`), `a         c`);
  });
});

describe("Gradle subproject mapping (#68)", () => {
  test("maps sources, tests and resources to their subprojects", () => {
    const result = analyze(build(`include(":core", ":services:api")\n`));
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(result.testPackages, {
      "core/src/test/java/example/CoreSpec.java": ":core",
      "core/src/test/java/example/CoreTest.java": ":core",
      "services/api/src/test/kotlin/example/ApiTest.kt": ":services:api",
    });
    // Gradle finds test classes by scanning them, not by name: CoreSpec is a test too.
    assert.deepEqual(result.testFiles.sort(), Object.keys(result.testPackages).sort());
    assert.deepEqual(result.assetPaths, ["core/src/main/resources/messages.properties"]);
    assert.equal(result.sourcePaths.length, 6);
  });

  test("links every file of a subproject, and never across subprojects", () => {
    const result = analyze(build(`include(":core", ":services:api")\n`));
    const core = (path: string) => path.startsWith("core/");
    assert.ok(result.edges.length > 0);
    assert.ok(result.edges.every(edge => core(edge.from) === core(edge.to)), JSON.stringify(result.edges));
    const anchor = "core/src/main/java/example/Core.java";
    for (const file of ["core/src/main/java/example/Util.java", "core/src/test/java/example/CoreTest.java"]) {
      assert.ok(result.edges.some(edge => edge.from === anchor && edge.to === file));
      assert.ok(result.edges.some(edge => edge.from === file && edge.to === anchor));
    }
    assert.ok(result.edges.some(edge => edge.from === anchor && edge.to === "core/src/main/resources/messages.properties" && edge.kind === "asset"));
  });

  test("maps a single-project build to the root project", () => {
    const result = analyze({
      "settings.gradle": "rootProject.name = 'single'\n",
      "build.gradle": "plugins { id 'java' }\n",
      "src/main/java/example/App.java": java("App"),
      "src/test/java/example/AppTest.java": java("AppTest"),
    });
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(result.testPackages, { "src/test/java/example/AppTest.java": ":" });
  });

  test("a nested subproject owns its files, not its parent", () => {
    const result = analyze(build(`include(":services", ":services:api", ":core")\n`));
    assert.equal(result.testPackages["services/api/src/test/kotlin/example/ApiTest.kt"], ":services:api");
  });

  for (const [name, extra, reason] of [
    ["Groovy sources", { "core/src/main/groovy/example/Script.groovy": "class Script {}" }, /Gradle project :core: JVM sources outside/],
    ["Java under a custom root", { "core/src/integrationTest/java/example/CoreIT.java": java("CoreIT") }, /Gradle project :core: JVM sources outside/],
    ["Java in a directory settings does not include", { "tools/src/main/java/example/Tool.java": java("Tool") }, /Gradle root project: JVM sources outside/],
    ["custom sourceSets", { "core/build.gradle.kts": "sourceSets { main { java.srcDir(\"gen\") } }\n" }, /core\/build.gradle.kts: custom sourceSets/],
    ["a script plugin", { "services/api/build.gradle": "apply from: '../../gradle/shared.gradle'\n" }, /script plugins/],
    ["a project dependency (step 2)", { "services/api/build.gradle": "dependencies { implementation project(':core') }\n" }, /cross-project dependencies are not followed yet/],
    ["a type-safe project accessor (step 2)", { "services/api/build.gradle": "dependencies { implementation projects.core }\n" }, /cross-project dependencies are not followed yet/],
    ["buildSrc", { "buildSrc/src/main/kotlin/conventions.gradle.kts": "plugins { java }\n" }, /buildSrc or build-logic/],
  ] as const) {
    test(`falls back for ${name}`, () => {
      const result = analyze({ ...build(`include(":core", ":services:api")\n`), ...extra });
      assert.ok(result.blockers.some(blocker => reason.test(blocker)), result.blockers.join("; "));
    });
  }

  test("ignores a commented-out project dependency", () => {
    const result = analyze({ ...build(`include(":core", ":services:api")\n`), "services/api/build.gradle": "dependencies {\n  // implementation project(':core')\n}\n" });
    assert.deepEqual(result.blockers, []);
  });

  test("Java under resources is data, not a source", () => {
    const result = analyze({ ...build(`include(":core", ":services:api")\n`), "core/src/test/resources/compile/Input.java": "class Input {}" });
    assert.deepEqual(result.blockers, []);
    assert.ok(!result.sourcePaths.includes("core/src/test/resources/compile/Input.java"));
  });

  test("never returns an empty successful graph", () => {
    assert.match(analyze({ "settings.gradle": "include ':core'\n", "core/build.gradle": "" }).blockers.join("; "), /no Java or Kotlin sources/);
    assert.match(analyze({ "core/src/main/java/A.java": java("A") }).blockers.join("; "), /no settings.gradle/);
  });

  test("detects a settings file next to Java or Kotlin, and nothing else", () => {
    const detect = (files: string[]) => gradleAdapter.detect({ repoPath: "", files, profile: {} as RepositoryProfile });
    assert.equal(detect(["settings.gradle.kts", "app/src/main/kotlin/A.kt"]), true);
    assert.equal(detect(["settings.gradle", "src/main/java/A.java"]), true);
    assert.equal(detect(["pom.xml", "src/main/java/A.java"]), false);
    assert.equal(detect(["settings.gradle", "README.md"]), false);
  });
});
