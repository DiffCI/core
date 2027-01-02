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

const UTIL = "util/src/main/java/example/Util.java";
const OTHER = "other/src/main/java/example/Other.java";
const OTHER_TEST = "other/src/test/java/example/OtherTest.java";

describe("Gradle fallbacks confined to a project (#544)", () => {
  // `core` depends on `util` and `app` on `core`; `other` is unrelated to all three.
  const stray = { "core/src/integrationTest/java/example/CoreIT.java": java("CoreIT") };
  const innerSourceSets = { "core/build.gradle.kts": `${build["core/build.gradle.kts"]}sourceSets { main { java.srcDir("gen") } }\n` };
  for (const [label, extra, reason] of [
    ["sources outside the source sets", stray, /Gradle project :core: JVM sources outside/],
    ["custom sourceSets", innerSourceSets, /core\/build.gradle.kts: custom sourceSets/],
  ] as const) {
    test(`${label}: an unrelated project's change stays selective`, async () => {
      const { impact, tests, command } = await plan({ ...build, ...extra }, OTHER);
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.deepEqual(tests, [OTHER_TEST]);
      assert.deepEqual(command.commands, [{ executable: "./gradlew", args: [":other:test", "--continue"] }]);
    });
    for (const changed of [UTIL, "core/src/main/java/example/Core.java", "app/src/main/kotlin/example/App.kt", ...Object.keys(extra)]) {
      test(`${label}: a change to ${changed} requires full validation`, async () => {
        const { impact } = await plan({ ...build, ...extra }, changed);
        assert.equal(impact.fallbackRequired, true);
        if (!changed.includes("build.gradle")) assert.ok(impact.fallbackReasons.some(item => reason.test(item)), impact.fallbackReasons.join("; "));
      });
    }
  }

  const withoutSources = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).filter(([path]) => !/^core\/src\/(?:main|test)\//.test(path)));
  for (const [label, files] of [
    ["the root project", { ...build, "tools/Tool.java": java("Tool") }],
    ["a project no edge leads to", withoutSources({ ...build, ...stray })],
    ["files another build file names", { ...build, ...stray, "app/build.gradle": `${build["app/build.gradle"]}compileTestJava { source '../core/src/integrationTest/java' }\n` }],
    ["source sets outside the project", { ...build, "core/build.gradle.kts": "sourceSets { main { java.srcDir(\"../other/src/main/java\") } }\n" }],
    ["source sets from a variable", { ...build, "core/build.gradle.kts": "sourceSets { main { java.srcDir(shared) } }\n" }],
    ["source sets from the root directory", { ...build, "core/build.gradle": "sourceSets { main { java.srcDirs = [\"$rootDir/other/src/main/java\"] } }\n" }],
    ["source sets with a second, computed directory", { ...build, "core/build.gradle": "sourceSets { main { java.srcDirs = ['gen', shared] } }\n" }],
  ] as const) {
    test(`stays repository-wide for ${label}`, async () => {
      const { impact } = await plan(files as Record<string, string>, OTHER);
      assert.equal(impact.fallbackRequired, true);
    });
  }
});

describe("Gradle benchmark, stress and Groovy sources (#544)", () => {
  for (const path of ["core/src/jmh/java/example/Bench.java", "core/src/jcstress/java/example/Stress.java"]) {
    test(`${path} belongs to its project and is not a test`, async () => {
      const files = { ...build, [path]: java("Bench") };
      const { graph, impact, tests } = await plan(files, path);
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.equal(graph.profile.gradleTestProjects?.[path], undefined);
      assert.ok(tests.includes("core/src/test/java/example/CoreTest.java"));
      assert.deepEqual((await plan(files, OTHER)).tests, [OTHER_TEST]);
    });
  }

  const spec = "app/src/test/groovy/example/AppSpec.groovy";
  const groovyOnly = (appBuild: string) => {
    const files: Record<string, string> = { ...build, "app/build.gradle": `${appBuild}\ndependencies {\n    implementation project(':core')\n}\n`, [spec]: "class AppSpec {}" };
    delete files["app/src/test/kotlin/example/AppTest.kt"];
    return files;
  };
  for (const applied of ["apply plugin: 'groovy'", "plugins {\n  id 'groovy'\n}", "plugins {\n  groovy\n}"]) {
    test(`runs a project whose only tests are Groovy with ${JSON.stringify(applied)}`, async () => {
      const { impact, tests, command } = await plan(groovyOnly(applied), UTIL);
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.ok(tests.includes(spec));
      assert.deepEqual(command.commands, [{ executable: "./gradlew", args: [":app:test", ":core:test", ":util:test", "--continue"] }]);
    });
  }
  test("Groovy tests without the plugin, and a changed Groovy test, require full validation", async () => {
    assert.equal((await plan(groovyOnly("apply plugin: 'application'"), UTIL)).impact.fallbackRequired, true);
    assert.equal((await plan(groovyOnly("subprojects { apply plugin: 'groovy' }"), UTIL)).impact.fallbackRequired, true);
    assert.equal((await plan(groovyOnly("apply plugin: 'groovy'"), spec)).impact.fallbackRequired, true);
  });
});

describe("Gradle script plugins (#544)", () => {
  const publishing = "apply plugin: 'maven-publish'\ntask sourcesJar(type: Jar) {\n    from sourceSets.main.allSource\n}\npublishing { publications { maven(MavenPublication) { from components.java } } }\n";
  for (const [name, statement] of [
    ["rootDir in configure()", "configure(subprojects) {\n    apply from: \"${rootDir}/gradle/publishing.gradle\"\n}\n"],
    ["a relative path", "apply from: 'gradle/publishing.gradle'\n"],
    ["rootProject.file", "apply(from = rootProject.file(\"gradle/publishing.gradle\"))\n"],
    ["the Kotlin form", "apply(from = \"$rootDir/gradle/publishing.gradle\")\n"],
  ] as const) {
    test(`reads an inert script applied through ${name}`, async () => {
      const files = { ...build, "build.gradle.kts": statement, "gradle/publishing.gradle": publishing };
      const { impact, tests } = await plan(files, OTHER);
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.deepEqual(tests, [OTHER_TEST]);
      assert.equal((await plan(files, "gradle/publishing.gradle")).impact.fallbackRequired, true);
    });
  }

  for (const [name, statement, script] of [
    ["a script with source sets", "apply from: 'gradle/x.gradle'", "sourceSets { main { java.srcDir 'gen' } }"],
    ["a script that changes a source set it reads", "apply from: 'gradle/x.gradle'", "sourceSets.main.output.dir('gen')"],
    ["a script with project dependencies", "apply from: 'gradle/x.gradle'", "dependencies { implementation project(':util') }"],
    ["a script with project accessors", "apply from: 'gradle/x.gradle'", "dependencies { implementation projects.util }"],
    ["a script configuring other projects", "apply from: 'gradle/x.gradle'", "rootProject.subprojects { }"],
    ["a script applying another", "apply from: 'gradle/x.gradle'", "apply from: 'y.gradle'"],
    ["a script applying a computed plugin", "apply from: 'gradle/x.gradle'", "apply plugin: CustomPlugin"],
    ["a script that is not in the repository", "apply from: 'gradle/missing.gradle'", ""],
    ["a remote script", "apply from: 'https://example.com/x.gradle'", ""],
    ["a computed script path", "apply from: \"${scripts}/x.gradle\"", ""],
    ["a relative path in subprojects {}", "subprojects {\n  apply from: 'gradle/x.gradle'\n}", ""],
    ["two scripts on one line", "apply from: 'gradle/x.gradle'; apply from: 'gradle/missing.gradle'", ""],
  ] as const) {
    test(`requires full validation for ${name}`, async () => {
      const { impact } = await plan({ ...build, "build.gradle.kts": `${statement}\n`, "gradle/x.gradle": `${script}\n` }, OTHER);
      assert.equal(impact.fallbackRequired, true);
      assert.ok(impact.fallbackReasons.some(reason => /script plugins require full validation/.test(reason)), impact.fallbackReasons.join("; "));
    });
  }
});

// #627: words such as `gradle` and `rootProject` reach other projects in some scripts only.
describe("words in Gradle script plugins that reach no other project (#627)", () => {
  const applied = (script: string) => plan({ ...build, "build.gradle.kts": "apply(from = \"gradle/x.gradle\")\n", "gradle/x.gradle": `${script}\n`, "config/x.xml": "<x/>\n" }, OTHER);
  const whenReady = (body: string) => `gradle.taskGraph.whenReady { graph ->\n    graph.allTasks.each { task ->\n        ${body}\n    }\n}`;
  for (const [name, script] of [
    ["a plugin id", "apply plugin: \"org.jlleitschuh.gradle.ktlint\"\nktlint { version = \"1.8.0\" }"],
    ["a plugin id in the Kotlin form", "apply(plugin = \"com.example.gradle.lint\")"],
    ["a URL", "def REPOS = [\n    \"https://repo1.maven.org/maven2\",\n    'https://plugins.gradle.org/m2'\n]"],
    ["an import", "import org.gradle.api.provider.ValueSourceParameters\nimport static org.gradle.api.JavaVersion.*;\next.sha = { 'x' }"],
    ["a named task's configure", "tasks.named(\"dependencyUpdates\").configure {\n    rejectVersionIf { true }\n}"],
    ["a configuration file at the root", "spotbugs {\n    excludeFilter = rootProject.file('config/x.xml')\n}"],
    ["a task graph listener that reports", whenReady("if (task.name.contains('spotbugs')) { task.doLast { println(task.project.file(\"build/reports/x.xml\").exists()) } }")],
  ] as const) {
    test(`reads a script with ${name}`, async () => {
      const { impact, tests } = await applied(script);
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.deepEqual(tests, [OTHER_TEST]);
    });
  }

  for (const [name, script] of [
    ["the gradle object", "gradle.projectsEvaluated { }"],
    ["gradle after an import", "import org.gradle.api.Project\ngradle.allprojects { }"],
    ["a name from a computed URL", "apply plugin: 'java'\ndef u = \"https://example.com/${rootProject.name}\""],
    ["other projects named by a string", "extensions.getByName('sourceSets').main { }"],
    ["a compile task's configure", "tasks.named(\"compileJava\").configure { source = '../util/src/main/java' }"],
    ["a computed task's configure", "tasks.named(name).configure { }"],
    ["configure of several projects", "configure(subprojects) { }"],
    ["source sets in a named task", "tasks.named(\"docs\").configure { sourceSets.main.java.srcDir 'gen' }"],
    ["a folder at the root", "docs { from rootProject.file('shared/src') }"],
    ["a computed root file", "docs { config = rootProject.file(\"config/${name}.xml\") }"],
    ["a file outside the repository", "docs { config = rootProject.file('../x.xml') }"],
    ["the root project itself", "rootProject.tasks.each { }"],
    ["a task graph listener that adds sources", whenReady("task.source('../util/src/main/java')")],
    ["a task graph listener that changes inputs", whenReady("task.classpath += files('x')")],
    ["a task graph listener that reaches projects", whenReady("task.project.rootProject.allprojects { }")],
    ["a task graph listener that isn't a block", "gradle.taskGraph.whenReady(listener)"],
    ["another use of the task graph", "gradle.taskGraph.beforeTask { }"],
  ] as const) {
    test(`requires full validation for a script with ${name}`, async () => {
      const { impact } = await applied(script);
      assert.ok(impact.fallbackReasons.some(reason => /script plugins require full validation/.test(reason)), impact.fallbackReasons.join("; "));
    });
  }
});

// The shape of resilience4j's build, which planned 0 of 20 commits selectively (#544).
test("a build with publishing scripts, a coverage loop, a BOM, jmh and Groovy tests plans selectively", async () => {
  const files: Record<string, string> = {
    ...build,
    "settings.gradle.kts": `${build["settings.gradle.kts"]}include(":bom")\n`,
    "build.gradle": "ext {\n    coreProjects = subprojects.findAll {\n        p -> !p.name.endsWith(\"-bom\")\n    }\n}\ndependencies {\n    coreProjects.each { jacocoAggregation(project(\":${it.name}\")) }\n}\nconfigure(project.coreProjects) {\n    apply plugin: \"java-library\"\n    apply from: \"${rootDir}/publishing.gradle\"\n    apply plugin: \"me.champeau.jmh\"\n}\n",
    "publishing.gradle": "jar { manifest { attributes('Implementation-Version': project.version) } }\ntask sourcesJar(type: Jar) {\n    from sourceSets.main.allSource\n    archiveClassifier = 'sources'\n}\n",
    "bom/build.gradle": "plugins {\n    id(\"java-platform\")\n}\ndependencies {\n    constraints {\n        api project(\":core\")\n        api project(\":other\")\n    }\n}\n",
    "util/build.gradle": "apply plugin: \"java-test-fixtures\"\n\next.moduleName = \"util\"\n",
    "util/src/testFixtures/java/example/Helper.java": java("Helper"),
    "util/src/jmh/java/example/Bench.java": java("Bench"),
    "other/build.gradle": "apply plugin: \"groovy\"\n",
    "other/src/test/groovy/example/OtherSpec.groovy": "class OtherSpec {}",
  };
  delete files["build.gradle.kts"]; delete files["util/build.gradle.kts"]; delete files["other/build.gradle.kts"];
  const { graph, impact, command } = await plan(files, "core/src/main/java/example/Core.java");
  assert.deepEqual(graph.adapterBlockers, []);
  assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
  assert.deepEqual(command.commands, [{ executable: "./gradlew", args: [":app:test", ":core:test", "--continue"] }]);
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

  // resilience4j: a README.adoc edit was "Unknown changed file" and ran everything.
  for (const extension of ["md", "adoc"]) {
    test(`a README.${extension} edit selects nothing; the same file as a test resource selects its project`, async () => {
      for (const path of [`README.${extension}`, `core/README.${extension}`]) {
        const { impact, tests } = await plan({ ...build, [path]: "Guide\n" }, path);
        assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
        assert.deepEqual(tests, []);
      }
      const resource = `core/src/test/resources/guide.${extension}`;
      const { impact, tests } = await plan({ ...build, [resource]: "Guide\n" }, resource);
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.ok(tests.includes("core/src/test/java/example/CoreTest.java"), tests.join(", "));
    });
  }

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
