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

  test("a project with no build file is still a project", () => {
    const files = build(`include(":core", ":services:api")\n`);
    delete files["services/api/build.gradle"];
    assert.deepEqual(analyze(files).blockers, []);
  });

  test("detects a settings file next to Java or Kotlin, and nothing else", () => {
    const detect = (files: string[]) => gradleAdapter.detect({ repoPath: "", files, profile: {} as RepositoryProfile });
    assert.equal(detect(["settings.gradle.kts", "app/src/main/kotlin/A.kt"]), true);
    assert.equal(detect(["settings.gradle", "src/main/java/A.java"]), true);
    assert.equal(detect(["pom.xml", "src/main/java/A.java"]), false);
    assert.equal(detect(["settings.gradle", "README.md"]), false);
  });
});

/** The tests a change reaches by walking edges backwards, as the impact analyzer does. */
function selected(result: AdapterContribution, changed: string): string[] {
  const importers = new Map<string, string[]>();
  for (const edge of result.edges) importers.set(edge.to, [...(importers.get(edge.to) ?? []), edge.from]);
  const seen = new Set([changed]);
  const queue = [changed];
  while (queue.length) for (const next of importers.get(queue.pop()!) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  return result.testFiles.filter(test => seen.has(test)).sort();
}

const layered = (buildFiles: Record<string, string>): Record<string, string> => ({
  "settings.gradle.kts": `include(":util", ":core", ":app", ":other", ":shared-test-kit")\n`,
  "util/src/main/java/example/Util.java": java("Util"),
  "util/src/test/java/example/UtilTest.java": java("UtilTest"),
  "core/src/main/java/example/Core.java": java("Core"),
  "core/src/test/java/example/CoreTest.java": java("CoreTest"),
  "app/src/main/kotlin/example/App.kt": "package example\nclass App",
  "app/src/test/kotlin/example/AppTest.kt": "package example\nclass AppTest",
  "other/src/main/java/example/Other.java": java("Other"),
  "other/src/test/java/example/OtherTest.java": java("OtherTest"),
  "shared-test-kit/src/main/resources/fixtures/data.json": "{}",
  ...buildFiles,
});

describe("Gradle project dependencies (#68 step 2)", () => {
  const chain = {
    "core/build.gradle": "dependencies {\n  implementation project(':util')\n}\n",
    "app/build.gradle.kts": "dependencies {\n    implementation(project(\":core\"))\n}\n",
  };

  test("a change reaches the tests of every project that depends on its project, transitively", () => {
    const result = analyze(layered(chain));
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(selected(result, "util/src/main/java/example/Util.java"), [
      "app/src/test/kotlin/example/AppTest.kt", "core/src/test/java/example/CoreTest.java", "util/src/test/java/example/UtilTest.java",
    ]);
    assert.deepEqual(selected(result, "core/src/main/java/example/Core.java"), ["app/src/test/kotlin/example/AppTest.kt", "core/src/test/java/example/CoreTest.java"]);
    assert.deepEqual(selected(result, "app/src/main/kotlin/example/App.kt"), ["app/src/test/kotlin/example/AppTest.kt"]);
    assert.deepEqual(selected(result, "other/src/main/java/example/Other.java"), ["other/src/test/java/example/OtherTest.java"]);
  });

  for (const [name, declaration] of [
    ["Groovy api", "api project(':core')"],
    ["Groovy parentheses", "testImplementation(project(':core'))"],
    ["Groovy double quotes", "implementation project(\":core\")"],
    ["Groovy map form", "implementation project(path: ':core', configuration: 'default')"],
    ["Kotlin named arguments", "implementation(project(path = \":core\", configuration = \"default\"))"],
    ["test fixtures", "testImplementation(testFixtures(project(\":core\")))"],
    ["a platform", "implementation(platform(project(\":core\")))"],
    ["a type-safe accessor", "implementation(projects.core)"],
    ["a declaration with exclusions", "implementation(project(\":core\")) {\n    exclude(group = \"org.example\")\n  }"],
    ["a single-line block", null],
  ] as const) {
    test(`follows ${name}`, () => {
      const app = declaration === null ? "dependencies { implementation(project(\":core\")) }\n" : `dependencies {\n  ${declaration}\n}\n`;
      const result = analyze(layered({ "app/build.gradle.kts": app }));
      assert.deepEqual(result.blockers, []);
      assert.deepEqual(selected(result, "core/src/main/java/example/Core.java"), ["app/src/test/kotlin/example/AppTest.kt", "core/src/test/java/example/CoreTest.java"]);
    });
  }

  test("maps a kebab-case project to its camelCase accessor, and reaches a resource-only project", () => {
    const result = analyze(layered({ "app/build.gradle.kts": "dependencies {\n  testImplementation(projects.sharedTestKit)\n}\n" }));
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(selected(result, "shared-test-kit/src/main/resources/fixtures/data.json"), ["app/src/test/kotlin/example/AppTest.kt"]);
  });

  test("resolves a path without a leading colon relative to the declaring project", () => {
    const result = analyze({
      "settings.gradle": "include ':services', ':services:model', ':services:api'\n",
      "services/model/src/main/java/example/Model.java": java("Model"),
      "services/api/src/test/java/example/ApiTest.java": java("ApiTest"),
      "services/build.gradle": "",
      "services/api/build.gradle": "dependencies {\n  implementation project(':services:model')\n}\n",
    });
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(selected(result, "services/model/src/main/java/example/Model.java"), ["services/api/src/test/java/example/ApiTest.java"]);
    const relative = analyze({
      "settings.gradle": "include ':services', ':services:model', ':services:api'\n",
      "services/src/test/java/example/ServicesTest.java": java("ServicesTest"),
      "services/model/src/main/java/example/Model.java": java("Model"),
      "services/build.gradle": "dependencies {\n  implementation project('model')\n}\n",
    });
    assert.deepEqual(relative.blockers, []);
    assert.deepEqual(selected(relative, "services/model/src/main/java/example/Model.java"), ["services/src/test/java/example/ServicesTest.java"]);
  });

  for (const [name, buildFiles, reason] of [
    ["a project settings does not include", { "app/build.gradle.kts": "dependencies {\n  implementation(project(\":missing\"))\n}\n" }, /a project settings does not include/],
    ["an unknown accessor", { "app/build.gradle.kts": "dependencies {\n  implementation(projects.missing)\n}\n" }, /a project settings does not include/],
    ["dependencies in subprojects {}", { "build.gradle": "subprojects {\n  dependencies {\n    implementation project(':util')\n  }\n}\n" }, /outside a plain dependencies declaration/],
    ["dependencies in allprojects {}", { "build.gradle.kts": "allprojects {\n  dependencies { implementation(project(\":util\")) }\n}\n" }, /outside a plain dependencies declaration/],
    ["configure(...)", { "build.gradle.kts": "configure(listOf(project(\":app\"))) { }\n" }, /outside a plain dependencies declaration/],
    ["two declarations on one line", { "app/build.gradle.kts": "dependencies {\n  implementation(project(\":core\")); implementation(project(\":util\"))\n}\n" }, /outside a plain dependencies declaration/],
    ["a declaration spread over lines", { "app/build.gradle.kts": "dependencies {\n  implementation(\n    project(\":core\")\n  )\n}\n" }, /outside a plain dependencies declaration/],
    ["a loop in subprojects {}", { "build.gradle": "subprojects {\n  dependencies {\n    libs.each { implementation(project(it)) }\n  }\n}\n" }, /outside a plain dependencies declaration/],
    ["a loop that configures another project", { "app/build.gradle": "dependencies {\n  libs.each { project(it).dependencies.add('api', x) }\n}\n" }, /outside a plain dependencies declaration/],
    ["a dependency under a condition", { "app/build.gradle": "dependencies {\n  if (full) {\n    implementation project(':core')\n  }\n}\n" }, /outside a plain dependencies declaration/],
    ["evaluationDependsOn", { "app/build.gradle": "evaluationDependsOn(':core')\n" }, /evaluationDependsOn/],
  ] as const) {
    test(`falls back for ${name}`, () => {
      const result = analyze(layered(buildFiles));
      assert.ok(result.blockers.some(blocker => reason.test(blocker)), result.blockers.join("; "));
    });
  }

  // A computed path may be any project, so it counts as a dependency on every one (#544).
  for (const [name, app] of [
    ["an interpolated path", "val name = \"core\"\ndependencies {\n  implementation(project(\":$name\"))\n}\n"],
    ["a one-line loop", "dependencies {\n  listOf(\":core\").forEach { implementation(project(it)) }\n}\n"],
    ["a loop over lines", "dependencies {\n  coreProjects.each { p ->\n    implementation(project(\":${p.name}\"))\n  }\n}\n"],
    ["a loop with its parameter on the declaration's line", "dependencies {\n  coreProjects.each {\n    p -> implementation(project(\":${p.name}\"))\n  }\n}\n"],
  ] as const) {
    test(`${name} depends on every project`, () => {
      const result = analyze(layered({ "app/build.gradle.kts": app }));
      assert.deepEqual(result.blockers, []);
      const appTest = "app/src/test/kotlin/example/AppTest.kt";
      assert.deepEqual(selected(result, "core/src/main/java/example/Core.java"), [appTest, "core/src/test/java/example/CoreTest.java"]);
      assert.deepEqual(selected(result, "other/src/main/java/example/Other.java"), [appTest, "other/src/test/java/example/OtherTest.java"]);
      assert.deepEqual(selected(result, "app/src/main/kotlin/example/App.kt"), [appTest]);
    });
  }

  test("a change reaches dependents through a project without files", () => {
    const files = layered({
      "app/build.gradle.kts": "dependencies {\n  implementation(project(\":bundle\"))\n}\n",
      "bundle/build.gradle.kts": "dependencies {\n  api(project(\":nested\"))\n}\n",
      "nested/build.gradle.kts": "dependencies {\n  api(project(\":core\"))\n  api(project(\":bundle\"))\n}\n",
    });
    files["settings.gradle.kts"] += "include(\":bundle\", \":nested\")\n";
    const result = analyze(files);
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(selected(result, "core/src/main/java/example/Core.java"), ["app/src/test/kotlin/example/AppTest.kt", "core/src/test/java/example/CoreTest.java"]);
    assert.deepEqual(selected(result, "other/src/main/java/example/Other.java"), ["other/src/test/java/example/OtherTest.java"]);
  });

  test("constraints in a platform link no projects", () => {
    const files = layered({
      "app/build.gradle.kts": "dependencies {\n  implementation(platform(project(\":bom\")))\n}\n",
      "bom/build.gradle": "dependencies {\n  constraints {\n    api project(':core')\n    api project(':other')\n  }\n}\n",
    });
    files["settings.gradle.kts"] += "include(\":bom\")\n";
    const result = analyze(files);
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(selected(result, "other/src/main/java/example/Other.java"), ["other/src/test/java/example/OtherTest.java"]);
  });

  test("ignores project references in comments and strings", () => {
    const result = analyze(layered({
      "app/build.gradle.kts": "// implementation(project(\":other\"))\ndescription = \"uses project(':core') at runtime\"\ndependencies {\n  /* api(project(\":other\")) */\n  implementation(project(\":core\"))\n}\n",
    }));
    assert.ok(!result.blockers.some(blocker => /outside a plain/.test(blocker)), result.blockers.join("; "));
  });
});
