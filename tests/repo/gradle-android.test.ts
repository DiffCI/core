// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";
import { androidVariantNames, gradleUnitTestTasks } from "../../src/repo/adapters/android.js";
import { repositoryFileReader } from "../../src/repo/file-references.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import type { GitDelta } from "../../src/git/types.js";

// #586: Android projects in the Gradle adapter, planned end to end on synthetic repositories.

type Change = GitDelta["files"][number]["changeType"];
function delta(path: string, changeType: Change): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType }], directories: [],
    summary: { total: 1, added: 0, modified: changeType === "modified" ? 1 : 0, deleted: changeType === "deleted" ? 1 : 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

const kotlin = (name: string) => `package example\nclass ${name}\n`;
const workflow = (run: string) => `on: push\njobs:\n  unit:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: ${run}\n`;

// `app` depends on `lib`; `other` is unrelated to both; `jvm` is a plain Kotlin project.
const build: Record<string, string> = {
  "settings.gradle.kts": "include(\":app\", \":lib\", \":other\", \":jvm\")\n",
  "build.gradle.kts": "plugins {\n    alias(libs.plugins.android.application) apply false\n    alias(libs.plugins.android.library) apply false\n}\n",
  "gradle.properties": "android.useAndroidX=true\n",
  "gradle/libs.versions.toml": "[versions]\nagp = \"8.7.0\"\n\n[plugins]\nandroid-application = { id = \"com.android.application\", version.ref = \"agp\" }\nandroid-library = \"com.android.library:8.7.0\"\n",
  "gradlew": "#!/bin/sh\n",
  "app/build.gradle.kts": "import java.util.Properties\n\nplugins {\n    alias(libs.plugins.android.application)\n}\nandroid {\n    namespace = \"example.app\"\n}\ndependencies {\n    implementation(project(\":lib\"))\n}\n",
  "app/src/main/AndroidManifest.xml": "<manifest/>\n",
  "app/src/main/java/example/App.kt": kotlin("App"),
  "app/src/test/java/example/AppTest.kt": kotlin("AppTest"),
  "app/src/androidTest/java/example/AppDeviceTest.kt": kotlin("AppDeviceTest"),
  "lib/build.gradle": "plugins {\n    id 'com.android.library' version '8.7.0'\n}\nandroid {\n    namespace 'example.lib'\n}\n",
  "lib/src/main/AndroidManifest.xml": "<manifest/>\n",
  "lib/src/main/java/example/Lib.kt": kotlin("Lib"),
  "lib/src/main/res/values/strings.xml": "<resources/>\n",
  "lib/src/main/res/values/colors.xml": "<resources/>\n",
  "lib/src/main/assets/licence.md": "# Licence\n",
  "lib/src/debug/java/example/Tools.kt": kotlin("Tools"),
  "lib/src/release/java/example/Tools.kt": kotlin("Tools"),
  "lib/src/test/java/example/LibTest.kt": kotlin("LibTest"),
  "other/build.gradle": "apply plugin: 'com.android.library'\n",
  "other/src/main/java/example/Other.kt": kotlin("Other"),
  "other/src/test/java/example/OtherTest.kt": kotlin("OtherTest"),
  "jvm/build.gradle.kts": "plugins { kotlin(\"jvm\") }\n",
  "jvm/src/main/kotlin/example/Jvm.kt": kotlin("Jvm"),
  "jvm/src/test/kotlin/example/JvmTest.kt": kotlin("JvmTest"),
};
const APP_TEST = "app/src/test/java/example/AppTest.kt";
const APP_DEVICE = "app/src/androidTest/java/example/AppDeviceTest.kt";
const LIB_TEST = "lib/src/test/java/example/LibTest.kt";
const OTHER = "other/src/main/java/example/Other.kt";

async function plan(files: Record<string, string>, changed: string, changeType: Change = "modified") {
  const root = mkdtempSync(join(tmpdir(), "diffci-android-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const graph = await buildDependencyGraph({ repoPath: root });
    const change = delta(changed, changeType);
    const impact = new ImpactAnalyzer().analyze(change, graph, graph.profile, { repositoryFiles: new Set(Object.keys(files)), readRepositoryFile: repositoryFileReader(root) });
    const execution = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: change, impact, profile: graph.profile });
    return {
      graph, impact, execution, tests: impact.affectedTests.map((item) => item.path).sort(),
      outside: (impact.testsOutsideFullSuite ?? []).map((item) => item.path).sort(),
      args: execution.commandSpecs.map((spec) => spec.args),
    };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function selective(result: Awaited<ReturnType<typeof plan>>) {
  assert.equal(result.impact.fallbackRequired, false, result.impact.fallbackReasons.join("; "));
}
function full(result: Awaited<ReturnType<typeof plan>>, reason: RegExp) {
  assert.equal(result.impact.fallbackRequired, true);
  assert.ok(result.impact.fallbackReasons.some((item) => reason.test(item)), result.impact.fallbackReasons.join("; "));
}

describe("Android projects (#586)", () => {
  for (const changed of [
    "lib/src/main/java/example/Lib.kt", "lib/src/debug/java/example/Tools.kt", "lib/src/release/java/example/Tools.kt",
    "lib/src/main/res/values/strings.xml", "lib/src/main/AndroidManifest.xml", "lib/src/main/assets/licence.md",
  ]) {
    test(`${changed} selects its project and the projects that depend on it`, async () => {
      const result = await plan(build, changed);
      selective(result);
      assert.deepEqual(result.tests, [APP_TEST, LIB_TEST]);
      assert.deepEqual(result.args, [[":app:test", ":lib:test", "--continue"]]);
      assert.deepEqual(result.outside, [APP_DEVICE]);
    });
  }

  test("a deleted resource selects the same tests as an edited one", async () => {
    const result = await plan(build, "lib/src/main/res/values/removed.xml", "deleted");
    selective(result);
    assert.deepEqual(result.tests, [APP_TEST, LIB_TEST]);
  });

  test("a project that holds only resources reaches the projects that depend on it", async () => {
    const files: Record<string, string> = { ...build, "settings.gradle.kts": "include(\":app\", \":lib\", \":other\", \":jvm\", \":i18n\")\n",
      "i18n/build.gradle": "plugins {\n    id 'com.android.library'\n}\n", "i18n/src/main/res/values/strings.xml": "<resources/>\n",
      "other/build.gradle": "apply plugin: 'com.android.library'\ndependencies {\n    implementation project(':i18n')\n}\n" };
    const result = await plan(files, "i18n/src/main/res/values/strings.xml");
    selective(result);
    assert.deepEqual(result.tests, ["other/src/test/java/example/OtherTest.kt"]);
  });

  test("a resource outside a known source set requires full validation", async () => {
    full(await plan({ ...build, "lib/src/paid/res/values/strings.xml": "<resources/>\n" }, "lib/src/paid/res/values/strings.xml"), /Unknown changed file/);
  });

  test("the same files in a project that is not Android require full validation", async () => {
    const files = { ...build, "lib/build.gradle": "plugins {\n    id 'com.android.library' apply false\n}\n" };
    full(await plan(files, "lib/src/debug/java/example/Tools.kt"), /Gradle project :lib: JVM sources outside/);
    full(await plan(files, "lib/src/main/res/values/strings.xml"), /Gradle project :lib: JVM sources outside/);
  });
});

describe("Android resources beside JavaScript tests (#586)", () => {
  const strings = "lib/src/main/res/values/strings.xml";
  const js = { ...build, "package.json": JSON.stringify({ name: "fixture", private: true, scripts: { test: "node --test" } }) };
  test("a JavaScript test that reads the resource is selected too", async () => {
    const reader = "import { readFileSync } from \"node:fs\";\nreadFileSync(\"lib/src/main/res/values/strings.xml\");\n";
    const result = await plan({ ...js, "scripts/strings.test.mjs": reader }, strings);
    assert.ok(result.impact.fallbackRequired || result.tests.includes("scripts/strings.test.mjs"), result.tests.join(", "));
  });
  test("one that reads nothing is not", async () => {
    const result = await plan({ ...js, "scripts/sum.test.mjs": "import { test } from \"node:test\";\ntest(\"sum\", () => {});\n" }, strings);
    selective(result);
    assert.deepEqual(result.tests, [APP_TEST, LIB_TEST]);
  });
});

describe("Android instrumented tests (#586)", () => {
  test("a changed instrumented test is reported outside the unit tests, and no command claims it", async () => {
    const result = await plan(build, APP_DEVICE);
    selective(result);
    assert.deepEqual(result.tests, []);
    assert.deepEqual(result.outside, [APP_DEVICE]);
    assert.deepEqual(result.args, []);
    assert.deepEqual(result.execution.testsOutsideFullSuite, [APP_DEVICE]);
    assert.ok(!result.execution.selectedTests.includes(APP_DEVICE));
    assert.ok(!result.execution.skippedTests.includes(APP_DEVICE));
    assert.equal(result.impact.fullSuiteTestCount, 4);
    assert.match(planSelectiveTestCommands(result.graph.profile, [APP_DEVICE]).refusalReason ?? "", /instrumented tests need a device or emulator/);
    assert.match(planSelectiveTestCommands(result.graph.profile, [APP_DEVICE, APP_TEST]).refusalReason ?? "", /instrumented tests need a device or emulator/);
  });

  test("a full plan does not count them either", async () => {
    const { execution } = await plan(build, "gradle.properties");
    assert.equal(execution.mode, "FULL");
    assert.ok(!execution.selectedTests.includes(APP_DEVICE));
    assert.deepEqual(execution.testsOutsideFullSuite, [APP_DEVICE]);
  });

  test("a change to another project leaves them out", async () => {
    const result = await plan(build, OTHER);
    selective(result);
    assert.deepEqual(result.outside, []);
  });

  for (const [dsl, target] of [["Kotlin", "targetProjectPath = \":app\""], ["Groovy", "targetProjectPath ':app'"]]) {
    test(`a com.android.test project holds device tests of its target (${dsl})`, async () => {
      const benchmark = "benchmark/src/main/java/example/Benchmark.kt";
      const files: Record<string, string> = { ...build, "settings.gradle.kts": "include(\":app\", \":lib\", \":other\", \":jvm\", \":benchmark\")\n",
        "benchmark/build.gradle": `plugins {\n    id 'com.android.test'\n}\nandroid {\n    ${target}\n}\n`, [benchmark]: kotlin("Benchmark") };
      for (const changed of ["app/src/main/java/example/App.kt", "lib/src/main/res/values/strings.xml"]) {
        const result = await plan(files, changed);
        selective(result);
        assert.deepEqual(result.outside, [APP_DEVICE, benchmark]);
        assert.ok(result.tests.includes(APP_TEST));
      }
      const own = await plan(files, benchmark);
      selective(own);
      assert.deepEqual([own.tests, own.outside], [[], [benchmark]]);
      assert.deepEqual((await plan(files, OTHER)).outside, []);
    });
  }

  test("a project with only instrumented tests still follows its dependencies", async () => {
    const files: Record<string, string> = { ...build, "settings.gradle.kts": "include(\":app\", \":lib\", \":other\", \":jvm\", \":device\")\n",
      "device/build.gradle": "plugins {\n    id 'com.android.library'\n}\ndependencies {\n    androidTestImplementation project(':other')\n}\n",
      "device/src/androidTest/java/example/DeviceTest.kt": kotlin("DeviceTest") };
    const result = await plan(files, OTHER);
    selective(result);
    assert.deepEqual(result.outside, ["device/src/androidTest/java/example/DeviceTest.kt"]);
  });
});

const flavours = "android {\n    flavorDimensions += \"market\"\n    productFlavors {\n        create(\"free\") { dimension = \"market\" }\n        create(\"play\") {\n            dimension = \"market\"\n        }\n    }\n    buildTypes {\n        create(\"staging\") { }\n    }\n}\n";
const appBuild = (extra: string) => build["app/build.gradle.kts"]!.replace("android {\n    namespace = \"example.app\"\n}\n", extra);

describe("Android variants (#586)", () => {
  const groovy = "android {\n    flavorDimensions 'market'\n    productFlavors {\n        free {\n            dimension 'market'\n        }\n        play { dimension 'market' }\n    }\n    buildTypes {\n        staging {\n        }\n    }\n}\n";
  for (const [dsl, files] of [
    ["Kotlin", { "app/build.gradle.kts": appBuild(flavours) }],
    ["Groovy, in an applied script", { "app/build.gradle.kts": appBuild("apply(from = \"../flavours.gradle\")\n"), "flavours.gradle": groovy }],
  ] as const) {
    for (const set of ["free", "playDebug", "staging", "freeStaging"]) {
      test(`src/${set} declared in ${dsl} belongs to its project`, async () => {
        const path = `app/src/${set}/java/example/Variant.kt`;
        const result = await plan({ ...build, ...files, [path]: kotlin("Variant") }, path);
        selective(result);
        assert.deepEqual(result.tests, [APP_TEST]);
      });
    }
  }

  test("tests and device tests of a variant are told apart", async () => {
    const unit = "app/src/testFree/java/example/FreeTest.kt";
    const device = "app/src/androidTestPlay/java/example/PlayDeviceTest.kt";
    const result = await plan({ ...build, "app/build.gradle.kts": appBuild(flavours), [unit]: kotlin("FreeTest"), [device]: kotlin("PlayDeviceTest") }, "app/src/main/java/example/App.kt");
    selective(result);
    assert.deepEqual(result.tests, [APP_TEST, unit]);
    assert.deepEqual(result.outside, [APP_DEVICE, device]);
  });

  test("a source set no build file declares requires full validation", async () => {
    full(await plan({ ...build, "app/src/paid/java/example/Paid.kt": kotlin("Paid") }, "app/src/main/java/example/App.kt"), /Gradle project :app: JVM sources outside/);
  });

  for (const [label, block] of [
    ["a loop", "listOf(\"a\", \"b\").forEach { name -> create(name) { } }"], ["a computed name", "create(flavour) { }"], ["an interpolated name", "create(\"${prefix}Free\") { }"],
  ]) {
    test(`product flavours from ${label} require full validation in their project only`, async () => {
      const files = { ...build, "app/build.gradle.kts": appBuild(`android {\n    productFlavors {\n        ${block}\n    }\n}\n`) };
      full(await plan(files, "app/src/main/java/example/App.kt"), /app\/build\.gradle\.kts: computed Android product flavours require full validation/);
      selective(await plan(files, OTHER));
    });
  }

  test("variant names combine one flavour of each dimension with a build type", () => {
    const layout = { buildTypes: ["debug", "release"], flavours: [{ name: "free", dimension: "market" }, { name: "play", dimension: "market" }, { name: "demo", dimension: "mode" }] };
    assert.deepEqual(androidVariantNames(layout).sort(), ["demoFreeDebug", "demoFreeRelease", "demoPlayDebug", "demoPlayRelease", "freeDemoDebug", "freeDemoRelease", "playDemoDebug", "playDemoRelease"]);
    assert.deepEqual(androidVariantNames({ buildTypes: ["debug"], flavours: [] }), ["debug"]);
  });
});

describe("Android unit-test tasks (#586)", () => {
  const LIB = "lib/src/main/java/example/Lib.kt";
  for (const [label, run, expected] of [
    ["the variant task CI runs", "./gradlew testDebugUnitTest", [":app:testDebugUnitTest", ":lib:testDebugUnitTest"]],
    ["both variant tasks", "./gradlew testDebugUnitTest testReleaseUnitTest --stacktrace", [":app:testDebugUnitTest", ":app:testReleaseUnitTest", ":lib:testDebugUnitTest", ":lib:testReleaseUnitTest"]],
    ["a qualified task, for its project only", "./gradlew app:testDebugUnitTest", [":app:testDebugUnitTest", ":lib:test"]],
    ["test when CI runs it too", "./gradlew testDebugUnitTest && ./gradlew test", [":app:test", ":lib:test"]],
    ["test when CI runs build too", "./gradlew testDebugUnitTest :app:build", [":app:test", ":lib:testDebugUnitTest"]],
    ["test when the variant is computed", "./gradlew test${{ matrix.variant }}UnitTest testDebugUnitTest", [":app:test", ":lib:test"]],
    ["test when the variant does not exist", "./gradlew testFreeDebugUnitTest", [":app:test", ":lib:test"]],
    ["test when a custom task may run tests", "./gradlew testDebugUnitTest jacocoTestReport", [":app:test", ":lib:test"]],
    ["the variant task beside device and lint tasks", "./gradlew lint assembleDebugAndroidTest connectedDebugAndroidTest testDebugUnitTest -x test", [":app:testDebugUnitTest", ":lib:testDebugUnitTest"]],
  ] as const) {
    test(`uses ${label}`, async () => {
      const result = await plan({ ...build, ".github/workflows/ci.yml": workflow(run) }, LIB);
      selective(result);
      assert.deepEqual(result.args, [[...expected, "--continue"]]);
    });
  }

  test("test when a build file turns variants off", async () => {
    const files = { ...build, ".github/workflows/ci.yml": workflow("./gradlew testDebugUnitTest"), "lib/build.gradle": `${build["lib/build.gradle"]}androidComponents { beforeVariants(selector().withBuildType("debug")) { enable = false } }\n` };
    assert.deepEqual((await plan(files, LIB)).args, [[":app:test", ":lib:test", "--continue"]]);
  });

  test("a plain JVM project keeps test", async () => {
    const result = await plan({ ...build, ".github/workflows/ci.yml": workflow("./gradlew testDebugUnitTest") }, "jvm/src/main/kotlin/example/Jvm.kt");
    assert.deepEqual(result.args, [[":jvm:test", "--continue"]]);
  });

  test("test sources the variant task never compiles bring test back", async () => {
    const files = { ...build, ".github/workflows/ci.yml": workflow("./gradlew testDebugUnitTest"), "lib/src/testRelease/java/example/ReleaseTest.kt": kotlin("ReleaseTest") };
    assert.deepEqual((await plan(files, LIB)).args, [[":app:testDebugUnitTest", ":lib:test", "--continue"]]);
  });

  test("an action's arguments count, and unreadable ones bring test back", () => {
    const layout = { buildTypes: ["debug", "release"], flavours: [] };
    const step = (value: string) => `jobs:\n  a:\n    steps:\n      - uses: gradle/gradle-build-action@v2\n        with:\n          arguments: ${value}\n`;
    assert.deepEqual(gradleUnitTestTasks([step("testDebugUnitTest")], ":app", layout, []), ["testDebugUnitTest"]);
    assert.equal(gradleUnitTestTasks([step("test"), workflow("./gradlew testDebugUnitTest")], ":app", layout, []), undefined);
    assert.equal(gradleUnitTestTasks([step("|\n            test"), workflow("./gradlew testDebugUnitTest")], ":app", layout, []), undefined);
  });
});

describe("Android builds that keep full validation (#586)", () => {
  for (const [label, files, reason] of [
    ["a native build block", { "app/build.gradle.kts": appBuild("android {\n    externalNativeBuild { cmake { path = file(\"src/main/cpp/CMakeLists.txt\") } }\n}\n") }, /Gradle project :app: native code \(NDK or CMake\)/],
    ["a CMake file", { "app/src/main/cpp/CMakeLists.txt": "project(app)\n" }, /Gradle project :app: native code \(NDK or CMake\)/],
    ["a com.android.test project with a computed target", { "app/build.gradle.kts": appBuild("android {\n    targetProjectPath = target\n}\n").replace("alias(libs.plugins.android.application)", "id(\"com.android.test\")") }, /app\/build\.gradle\.kts: a computed com\.android\.test targetProjectPath/],
    ["a custom source set", { "app/build.gradle.kts": appBuild("android {\n    sourceSets { getByName(\"main\") { java.srcDir(\"gen\") } }\n}\n") }, /custom sourceSets/],
  ] as const) {
    test(`${label}: its own changes and those that reach it, not others`, async () => {
      const changed = { ...build, ...files } as Record<string, string>;
      full(await plan(changed, "app/src/main/java/example/App.kt"), reason);
      full(await plan(changed, "lib/src/main/res/values/strings.xml"), reason);
      full(await plan(changed, "lib/src/main/res/values/removed.xml", "deleted"), reason);
      selective(await plan(changed, OTHER));
    });
  }

  test("buildSrc and build-logic", async () => {
    for (const directory of ["buildSrc", "build-logic"]) {
      full(await plan({ ...build, [`${directory}/src/main/kotlin/Convention.kt`]: kotlin("Convention") }, OTHER), /convention plugins require full validation/);
    }
  });

  for (const changed of ["gradle.properties", "gradle/libs.versions.toml", "build.gradle.kts", "app/build.gradle.kts", "settings.gradle.kts"]) {
    test(`a change to ${changed}`, async () => { assert.equal((await plan(build, changed)).impact.fallbackRequired, true); });
  }
});
