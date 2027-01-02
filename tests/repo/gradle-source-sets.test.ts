// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { repositoryFileReader } from "../../src/repo/file-references.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import type { GitDelta } from "../../src/git/types.js";

// #623: literal additions in a `sourceSets` block. Most forms come from public Android builds.

type Files = Record<string, string>;
type Change = GitDelta["files"][number]["changeType"];

async function plan(files: Files, path: string, changeType: Change = "modified") {
  const root = mkdtempSync(join(tmpdir(), "diffci-sets-"));
  try {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
    const graph = await buildDependencyGraph({ repoPath: root });
    const delta: GitDelta = {
      baseSha: "base", headSha: "head", files: [{ path, changeType }], directories: [],
      summary: { total: 1, added: 0, modified: 0, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
      analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
    };
    const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile, { repositoryFiles: new Set(Object.keys(files)), readRepositoryFile: repositoryFileReader(root) });
    const execution = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta, impact, profile: graph.profile });
    return {
      tests: impact.affectedTests.map((item) => item.path).sort(), outside: (impact.testsOutsideFullSuite ?? []).map((item) => item.path).sort(),
      reasons: impact.fallbackReasons, mode: execution.mode, tasks: graph.profile.gradleTestTasks,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const kotlin = (name: string) => `package example\nclass ${name}\n`;
// `app` depends on `lib`; `other` is unrelated. Each `lib` folder below is outside the default source sets.
const android: Files = {
  "settings.gradle.kts": "include(\":app\", \":lib\", \":other\")\n",
  "app/build.gradle": "plugins {\n    id 'com.android.application'\n}\ndependencies {\n    implementation project(':lib')\n}\n",
  "app/src/main/java/example/App.kt": kotlin("App"),
  "app/src/test/java/example/AppTest.kt": kotlin("AppTest"),
  "lib/build.gradle": "",
  "lib/src/main/java/example/Lib.kt": kotlin("Lib"),
  "lib/src/main/assets/a.txt": "a\n",
  "lib/src/test/java/example/LibTest.kt": kotlin("LibTest"),
  "lib/src/androidTest/java/example/LibDeviceTest.kt": kotlin("LibDeviceTest"),
  "lib/schemas/1.json": "{}\n",
  "lib/src/common/java/example/Helper.kt": kotlin("Helper"),
  "lib/thirdparty/java/example/Third.java": "package example;\nclass Third {}\n",
  "lib/thirdparty/res/values/strings.xml": "<resources/>\n",
  "other/build.gradle": "plugins {\n    id 'com.android.library'\n}\n",
  "other/src/main/java/example/Other.kt": kotlin("Other"),
  "other/src/test/java/example/OtherTest.kt": kotlin("OtherTest"),
};
const APP = "app/src/test/java/example/AppTest.kt";
const LIB = "lib/src/test/java/example/LibTest.kt";
const DEVICE = "lib/src/androidTest/java/example/LibDeviceTest.kt";
const OTHER_TEST = "other/src/test/java/example/OtherTest.kt";
const HELPER = "lib/src/common/java/example/Helper.kt";
const THIRD = "lib/thirdparty/java/example/Third.java";
/** The folders every Android case adds besides its own, so that no source is left unexplained. */
const REST = "        main.java.srcDirs += 'thirdparty/java'\n        test.java.srcDirs += 'src/common/java'\n";
const groovy = (sets: string, before = "", rest = REST): Files => ({ ...android, "lib/build.gradle": `plugins {\n    id 'com.android.library'\n}\nandroid {\n${before}    sourceSets {\n${rest}${sets}\n    }\n}\n` });
const kts = (sets: string): Files => {
  const { "lib/build.gradle": _, ...files } = android;
  return { ...files, "lib/build.gradle.kts": `plugins {\n    id("com.android.library")\n}\nandroid {\n    sourceSets {\n        getByName("main") { java.srcDirs("thirdparty/java") }\n        named("test") {\n            java.srcDir("src/common/java")\n        }\n${sets}\n    }\n}\n` };
};

describe("literal sourceSets in Android projects", () => {
  for (const [name, files] of [
    ["srcDirs += files(\"$projectDir/…\".toString())", groovy("debug.assets.srcDirs += files(\"$projectDir/schemas\".toString())")],
    ["a nested block", groovy("main {\n assets {\n srcDirs 'schemas'\n }\n }")],
    ["a list that keeps the default folder", groovy("main { assets.srcDirs = ['src/main/assets', 'schemas'] }")],
    ["srcDirs(\"…\")", kts("getByName(\"debug\") {\n assets.srcDirs(\"schemas\")\n }")],
    ["srcDirs(files(\"$projectDir/…\"))", kts("getByName(\"main\") { assets.srcDirs(files(\"$projectDir/schemas\")) }")],
    ["directories +=", kts("named(\"main\") { assets.directories += \"${projectDir}/schemas\" }")],
    ["directories.add", kts("named(\"main\") { assets.directories.add(\"schemas\") }")],
    ["directories.addAll(listOf())", kts("named(\"main\") { assets.directories.addAll(listOf(\"src/main/assets\", \"schemas\")) }")],
  ] as Array<[string, Files]>) {
    test(`${name}: a file in the folder affects its project`, async () => {
      for (const [path, change] of [["lib/schemas/1.json", "modified"], ["lib/schemas/0.json", "deleted"], [THIRD, "modified"], ["lib/src/main/java/example/Lib.kt", "modified"]] as Array<[string, Change]>) {
        const result = await plan(files, path, change);
        assert.deepEqual(result.reasons, [], path);
        assert.deepEqual(result.tests, [APP, HELPER, LIB], path);
        assert.deepEqual(result.outside, [DEVICE], path);
      }
      const unrelated = await plan(files, "other/src/main/java/example/Other.kt");
      assert.deepEqual([unrelated.reasons, unrelated.tests], [[], ["other/src/test/java/example/OtherTest.kt"]]);
    });
  }

  test("a resource folder of the project", async () => {
    const result = await plan(groovy("main.res.srcDirs += 'thirdparty/res'"), "lib/thirdparty/res/values/strings.xml");
    assert.deepEqual([result.reasons, result.tests], [[], [APP, HELPER, LIB]]);
  });

  test("`configure<ApplicationExtension>` is the `android` block, another extension is not", async () => {
    const inside = (header: string) => {
      const files = kts("getByName(\"debug\") { assets.srcDirs(\"schemas\") }");
      return { ...files, "lib/build.gradle.kts": files["lib/build.gradle.kts"]!.replace("android {", `${header} {`) };
    };
    for (const header of ["configure<LibraryExtension>", "extensions.configure<com.android.build.api.dsl.LibraryExtension>"]) {
      const result = await plan(inside(header), "lib/schemas/1.json");
      assert.deepEqual([result.reasons, result.tests], [[], [APP, HELPER, LIB]], header);
    }
    for (const header of ["configure<KotlinMultiplatformExtension>", "subprojects"]) {
      assert.match((await plan(inside(header), "lib/src/main/java/example/Lib.kt")).reasons.join("; "), /custom sourceSets/, header);
    }
  });

  test("a folder that only device tests use selects no unit test", async () => {
    const result = await plan(groovy("androidTest.assets.srcDirs += files(\"$projectDir/schemas\")"), "lib/schemas/1.json");
    assert.deepEqual([result.reasons, result.tests, result.outside], [[], [], [DEVICE]]);
  });

  test("a folder shared by unit and device tests affects both", async () => {
    for (const order of [["test", "androidTest"], ["androidTest", "test"]]) {
      const shared = groovy(order.map((set) => `${set}.java.srcDirs += "src/common/java"\n${set}.assets.srcDirs += 'schemas'`).join("\n"), "", "main.java.srcDirs += 'thirdparty/java'\n");
      for (const path of [HELPER, "lib/schemas/1.json"]) {
        const result = await plan(shared, path);
        assert.deepEqual([result.reasons, result.outside], [[], [DEVICE]], path);
        assert.ok(result.tests.includes(LIB), path);
      }
    }
  });

  test("a device-only folder inside a shared one still counts for unit tests", async () => {
    const files = { ...groovy("androidTest.assets.srcDirs += 'schemas/v1'\ntest.assets.srcDirs += 'schemas'"), "lib/schemas/v1/2.json": "{}\n" };
    assert.ok((await plan(files, "lib/schemas/v1/2.json")).tests.includes(LIB));
  });

  test("a source folder that device tests package as assets still counts for unit tests", async () => {
    const result = await plan(groovy("androidTest.assets.srcDirs += 'src/main/java'"), "lib/src/main/java/example/Lib.kt");
    assert.deepEqual([result.reasons, result.tests], [[], [APP, HELPER, LIB]]);
  });

  test("a folder of a declared flavour or build type", async () => {
    const flavour = "    flavorDimensions 'store'\n    productFlavors {\n        free { dimension 'store' }\n    }\n    buildTypes {\n        nightly {}\n    }\n";
    for (const set of ["free", "nightly", "testFree", "freeDebug"]) {
      const result = await plan(groovy(`${set}.assets.srcDirs += 'schemas'`, flavour), "lib/schemas/1.json");
      assert.deepEqual([result.reasons, result.tests], [[], [APP, HELPER, LIB]], set);
    }
  });

  for (const [name, sets] of [
    ["a loop", "['debug', 'release'].each { name -> getByName(name).assets.srcDirs += 'schemas' }"],
    ["a condition", "if (enabled) {\n main.assets.srcDirs += 'schemas'\n }"],
    ["every set", "all { assets.srcDirs += 'schemas' }"],
    ["a variable", "main.assets.srcDirs += generated"],
    ["a variable next to a literal", "main.assets.srcDirs += ['schemas', generated]"],
    ["an interpolated folder", "main.assets.srcDirs += \"$projectDir/$name\""],
    ["a replaced default folder", "main.assets.srcDirs = ['schemas']"],
    ["setSrcDirs", "main.assets.setSrcDirs(['schemas'])"],
    ["setRoot", "test.setRoot('src/common')"],
    ["a manifest", "main.manifest.srcFile 'AndroidManifest.xml'"],
    ["another project's folder", "main.assets.srcDirs += '../other/src/main/assets'"],
    ["an absolute folder", "main.assets.srcDirs += '/schemas'"],
    ["the project itself", "main.assets.srcDirs += '.'"],
    ["a folder without committed files", "main.java.srcDirs += 'build/generated'"],
    ["an undeclared source set", "paid.assets.srcDirs += 'schemas'"],
    ["an unknown kind of source", "main.proto.srcDirs += 'schemas'"],
    ["an empty block that creates a source set", "integration { }"],
    ["a filter", "main.java.exclude 'example/Third.java'"],
    ["a call after the folder", "main.java.srcDir('thirdparty/java').exclude('**/Third.java')"],
  ] as Array<[string, string]>) {
    test(`${name} still runs everything`, async () => {
      const result = await plan(groovy(sets), "lib/src/main/java/example/Lib.kt");
      assert.equal(result.mode, "FULL");
      assert.match(result.reasons.join("; "), /Gradle lib\/build\.gradle: custom sourceSets require full validation/);
    });
  }

  test("a source set changed outside the block still runs everything", async () => {
    for (const extra of ["android.sourceSets.main.java.srcDirs += 'gen'", "android {\n    variants.all { v -> sourceSets.getAt(v.name).java { srcDir(out) } }\n}", "kotlin {\n    sourceSets { main { kotlin.srcDir 'src/common/java' } }\n}"]) {
      const files = groovy("");
      files["lib/build.gradle"] += `${extra}\n`;
      assert.match((await plan(files, "lib/src/main/java/example/Lib.kt")).reasons.join("; "), /custom sourceSets/, extra);
    }
  });

  test("a test folder CI's variant never compiles keeps the `test` task", async () => {
    const ci = { ".github/workflows/ci.yml": "on: push\njobs:\n  unit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./gradlew :lib:testDebugUnitTest\n" };
    const lib = "lib/src/main/java/example/Lib.kt";
    assert.deepEqual((await plan({ ...groovy(""), ...ci }, lib)).tasks?.[":lib"], ["testDebugUnitTest"]);
    const release = groovy("main.java.srcDirs += 'thirdparty/java'\ntestRelease.java.srcDirs += 'src/common/java'", "", "");
    assert.equal((await plan({ ...release, ...ci }, lib)).tasks?.[":lib"], undefined);
  });
});

describe("a sourceSets folder that is not in the repository", () => {
  // ownCloud's three modules still name `src/test-common/java`, whose last file was removed in 2019.
  const leftover = (extra: Files = {}, sets = "test.java.srcDirs += 'src/test-common/java'\nandroidTest.java.srcDirs += 'src/test-common/java'"): Files => ({ ...groovy(sets), ...extra });
  const source = "lib/src/main/java/example/Lib.kt";

  test("counts as empty when nothing suggests that a build fills it", async () => {
    const ignored = { ".gitignore": "# output\n/build\n.gradle\n*.iml\n*.sw[op]\nlib/src/main/gen/*\n!/.idea/codeStyles/\n", "lib/.gitignore": "build\n" };
    for (const files of [leftover(), leftover(ignored), leftover({ ".gitmodules": "[submodule \"x\"]\n\tpath = vendor/x\n" })]) {
      const result = await plan(files, source);
      assert.deepEqual([result.reasons, result.tests], [[], [APP, HELPER, LIB]]);
    }
  });

  test("a rule with a slash holds from its own .gitignore only", async () => {
    assert.deepEqual((await plan(leftover({ ".gitignore": "test-common/*\n/src/\n" }), source)).reasons, []);
  });

  test("another project that names the same folder of its own is no sign of a generator", async () => {
    const other = { "other/build.gradle": "plugins {\n    id 'com.android.library'\n}\nandroid {\n    sourceSets { test.java.srcDirs += 'src/test-common/java' }\n}\n" };
    assert.deepEqual((await plan(leftover(other), source)).reasons, []);
  });

  test("its removed last file still selects the project's tests", async () => {
    const result = await plan(leftover(), "lib/src/test-common/java/example/Gone.kt", "deleted");
    assert.deepEqual([result.reasons, result.tests], [[], [APP, HELPER, LIB]]);
  });

  for (const [name, files] of [
    ["ignored by Git", leftover({ ".gitignore": "lib/src/test-common/\n" })],
    ["with ignored contents", leftover({ ".gitignore": "/lib/src/test-common/java/*\n" })],
    ["below an ignored folder", leftover({ "lib/.gitignore": "test-common\n" })],
    ["ignored by a wildcard", leftover({ ".gitignore": "**/src/*-common/**\n" })],
    ["ignored by a character class", leftover({ ".gitignore": "[Tt]est-common/\n" })],
    ["ignored, then partly re-included", leftover({ ".gitignore": "lib/src/test-common/*\n!lib/src/test-common/java\n" })],
    ["with ignored sources", leftover({ ".gitignore": "*.java\n" })],
    ["with an ignore rule that can't be read", leftover({ ".gitignore": "odd\\ name\n" })],
    ["that is a submodule", leftover({ ".gitmodules": "[submodule \"x\"]\n\tpath = lib/src/test-common\n\turl = ../x\n" })],
    ["that the same build file also uses", ((files) => ({ ...files, "lib/build.gradle": `${files["lib/build.gradle"]}ksp { arg("out", "src/test-common/java") }\n` }))(leftover())],
    ["that a script writes", leftover({ "tools/gen.sh": "cp -r templates lib/src/test-common/java\n" })],
    ["that a workflow fills", leftover({ ".github/workflows/ci.yml": "on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: unzip x.zip -d lib/src/test-common\n" })],
    ["whose name says it is generated", leftover({}, "test.java.srcDirs += 'src/gen/java'")],
    ["named `generated`", leftover({}, "test.java.srcDirs += 'src/generated/java'")],
    ["that only a local build has filled", leftover({ ".gitignore": "test-common\n", "lib/src/test-common/java/example/Made.java": "package example;\nclass Made {}\n" })],
    ["of resources that only a local build has filled", leftover({ ".gitignore": "/lib/made/\n", "lib/made/a.txt": "a\n" }, "main.assets.srcDirs += 'made'")],
    ["outside src", leftover({}, "test.java.srcDirs += 'extra/java'")],
    ["of assets, which Git may ignore by file type", leftover({}, "main.assets.srcDirs += 'src/extra/assets'")],
  ] as Array<[string, Files]>) {
    test(`a folder ${name} still runs everything`, async () => {
      assert.match((await plan(files, source)).reasons.join("; "), /Gradle lib\/build\.gradle: custom sourceSets require full validation/);
    });
  }
});

describe("literal sourceSets in plain JVM projects", () => {
  const jvm = (sets: string): Files => ({
    "settings.gradle.kts": "include(\":app\", \":core\", \":other\")\n",
    "app/build.gradle.kts": "plugins { java }\ndependencies {\n    implementation(project(\":core\"))\n}\n",
    "app/src/test/java/example/AppTest.java": "package example;\nclass AppTest {}\n",
    "core/build.gradle.kts": `plugins { java }\nsourceSets {\n${sets}\n}\n`,
    "core/src/main/java/example/Core.java": "package example;\nclass Core {}\n",
    "core/src/test/java/example/CoreTest.java": "package example;\nclass CoreTest {}\n",
    "core/gen/example/Gen.java": "package example;\nclass Gen {}\n",
    "core/data/a.txt": "a\n",
    "other/build.gradle.kts": "plugins { java }\n",
    "other/src/test/java/example/OtherTest.java": "package example;\nclass OtherTest {}\n",
  });
  const TESTS = ["app/src/test/java/example/AppTest.java", "core/src/test/java/example/CoreTest.java"];

  test("added source and resource folders affect their project", async () => {
    const files = jvm("    main {\n        java.srcDir(\"gen\")\n        resources.srcDir(\"data\")\n    }");
    for (const [path, change] of [["core/gen/example/Gen.java", "modified"], ["core/data/a.txt", "modified"], ["core/data/gone.txt", "deleted"], ["core/gen/example/Gone.java", "deleted"]] as Array<[string, Change]>) {
      const result = await plan(files, path, change);
      assert.deepEqual([result.reasons, result.tests], [[], TESTS], path);
    }
  });

  test("a source set other than main and test still runs everything", async () => {
    const result = await plan(jvm("    main { java.srcDir(\"gen\") }\n    create(\"integration\") { java.srcDir(\"it\") }"), "core/src/main/java/example/Core.java");
    assert.match(result.reasons.join("; "), /custom sourceSets/);
  });
});

// #627: AntennaPod's ui/chapters reads the media files that parser/media's tests use.
describe("test resources borrowed from another project (#627)", () => {
  const data = "other/src/test/resources/a.bin";
  const borrowed = (sets: string, more: Files = {}): Files => ({ ...groovy(`        ${sets}`), [data]: "x\n", ...more });
  const literal = "test.resources.srcDir '../other/src/test/resources'";

  test("a change to them selects both projects' tests", async () => {
    for (const change of ["modified", "added", "deleted"] as const) {
      const result = await plan(borrowed(literal, { "other/src/test/resources/b.bin": "x\n" }), data, change);
      assert.deepEqual(result.reasons, []);
      for (const test of [LIB, OTHER_TEST]) assert.ok(result.tests.includes(test), `${change}: ${test}`);
    }
  });
  test("the block forces nothing else, and the lending project does not depend on the borrower", async () => {
    const result = await plan(borrowed(literal), "lib/src/main/java/example/Lib.kt");
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(result.tests, [APP, HELPER, LIB]);
  });
  for (const [name, sets, more] of [
    ["sources", "test.java.srcDir '../other/src/test/java'", {}],
    ["assets", "test.assets.srcDir '../other/src/test/resources'", {}],
    ["resources of the main source set", "main.resources.srcDir '../other/src/test/resources'", {}],
    ["device test resources", "androidTest.resources.srcDir '../other/src/test/resources'", {}],
    ["another project's device test resources", "test.resources.srcDir '../other/src/androidTest/resources'", { "other/src/androidTest/resources/a.bin": "x\n" }],
    ["a folder below the resources", "test.resources.srcDir '../other/src/test/resources/sub'", { "other/src/test/resources/sub/a.bin": "x\n" }],
    ["a folder above the resources", "test.resources.srcDir '../other/src/test'", {}],
    ["a folder of no project", "test.resources.srcDir '../shared/src/test/resources'", { "shared/src/test/resources/a.bin": "x\n" }],
    ["a folder outside the repository", "test.resources.srcDir '../../other/src/test/resources'", {}],
    ["a folder that is not there", "test.resources.srcDir '../app/src/test/resources'", {}],
    ["a computed folder", "test.resources.srcDir \"../${x}/src/test/resources\"", {}],
  ] as const) {
    test(`requires full validation for ${name}`, async () => {
      const result = await plan(borrowed(sets, more), "other/src/main/java/example/Other.kt");
      assert.ok(result.reasons.some((reason) => /custom sourceSets/.test(reason)), `${result.mode} ${result.reasons.join("; ")}`);
    });
  }
});
