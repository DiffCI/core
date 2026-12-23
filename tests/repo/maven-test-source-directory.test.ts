// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import type { GitDelta } from "../../src/git/types.js";

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-maven-test-root-"));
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

const parent = "<project><groupId>example</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>library</module><module>application</module></modules></project>";

function application(build: string): string {
  return `<project><groupId>example</groupId><artifactId>application</artifactId><version>1</version><dependencies><dependency><groupId>example</groupId><artifactId>library</artifactId><version>1</version></dependency></dependencies><build>${build}</build></project>`;
}

function reactor(build: string, testPath: string): Record<string, string> {
  return {
    "pom.xml": parent,
    "library/pom.xml": "<project><groupId>example</groupId><artifactId>library</artifactId><version>1</version></project>",
    "library/src/main/java/example/Library.java": "package example; public class Library {}",
    "library/src/test/java/example/LibraryTest.java": "package example; class LibraryTest {}",
    "application/pom.xml": application(build),
    "application/src/main/java/example/App.java": "package example; public class App {}",
    [testPath]: "package example; class AppTest {}",
  };
}

const blocker = /custom source roots require full validation/;

for (const declared of ["tests", "./tests/", "src/it/../../tests"]) {
  test(`Maven finds tests under a relative <testSourceDirectory> (${declared})`, async () => {
    const root = fixture(reactor(`<testSourceDirectory>${declared}</testSourceDirectory>`, "application/tests/example/AppTest.java"));
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers, []);
      assert.equal(graph.profile.mavenTestModules?.["application/tests/example/AppTest.java"], "application");
      const impact = new ImpactAnalyzer().analyze(delta("library/src/main/java/example/Library.java"), graph, graph.profile);
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.deepEqual(impact.affectedTests.map((item) => item.path).sort(), ["application/tests/example/AppTest.java", "library/src/test/java/example/LibraryTest.java"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("Maven ignores test-named files under src/test/java once <testSourceDirectory> moves the root", async () => {
  const files = reactor("<testSourceDirectory>tests</testSourceDirectory>", "application/tests/example/AppTest.java");
  files["application/src/test/java/example/StaleTest.java"] = "package example; class StaleTest {}";
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    assert.equal(graph.profile.mavenTestModules?.["application/src/test/java/example/StaleTest.java"], undefined);
    assert.ok(graph.profile.mavenTestModules?.["application/tests/example/AppTest.java"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// #89: a relative <sourceDirectory> is followed like a <testSourceDirectory>.
for (const declared of ["src/java", "${project.basedir}/src/java", "${basedir}/src/java/"]) {
  test(`Maven follows a relative <sourceDirectory> next to a <testSourceDirectory> (${declared}) (#89)`, async () => {
    const files = reactor(`<sourceDirectory>${declared}</sourceDirectory><testSourceDirectory>tests</testSourceDirectory>`, "application/tests/example/AppTest.java");
    files["application/src/java/example/Helper.java"] = "package example; public class Helper {}";
    const root = fixture(files);
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers, []);
      const impact = new ImpactAnalyzer().analyze(delta("application/src/java/example/Helper.java"), graph, graph.profile);
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.deepEqual(impact.affectedTests.map((item) => item.path), ["application/tests/example/AppTest.java"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("Maven follows a <testSourceDirectory> written from ${project.basedir} (#89)", async () => {
  const root = fixture(reactor("<testSourceDirectory>${project.basedir}/tests</testSourceDirectory>", "application/tests/example/AppTest.java"));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    assert.equal(graph.profile.mavenTestModules?.["application/tests/example/AppTest.java"], "application");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const [name, build] of [
  ["a property", "<sourceDirectory>${source.root}</sourceDirectory>"],
  ["a path outside the module", "<sourceDirectory>../shared/src</sourceDirectory>"],
  ["a declaration inside a profile", "<profiles><profile><id>alt</id><build><sourceDirectory>src/alt</sourceDirectory></build></profile></profiles>"],
]) {
  test(`Maven falls back for a <sourceDirectory> with ${name} (#89)`, async () => {
    const root = fixture(reactor(build, "application/src/test/java/example/AppTest.java"));
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.ok(graph.adapterBlockers?.some((reason) => blocker.test(reason)), graph.adapterBlockers?.join("; "));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

for (const [name, build] of [
  ["a property", "<testSourceDirectory>${tests.dir}</testSourceDirectory>"],
  ["an absolute path", "<testSourceDirectory>/srv/tests</testSourceDirectory>"],
  ["a Windows drive", "<testSourceDirectory>C:/tests</testSourceDirectory>"],
  ["a backslash separator", "<testSourceDirectory>tests\\example</testSourceDirectory>"],
  ["a path outside the module", "<testSourceDirectory>../shared-tests</testSourceDirectory>"],
  ["the module root itself", "<testSourceDirectory>.</testSourceDirectory>"],
  ["two different declarations", "<testSourceDirectory>tests</testSourceDirectory><profiles><profile><id>it</id><build><testSourceDirectory>it</testSourceDirectory></build></profile></profiles>"],
]) {
  test(`Maven falls back for a <testSourceDirectory> with ${name}`, async () => {
    const root = fixture(reactor(build, "application/tests/example/AppTest.java"));
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.ok(graph.adapterBlockers?.some((reason) => blocker.test(reason)), graph.adapterBlockers?.join("; "));
      const impact = new ImpactAnalyzer().analyze(delta("library/src/main/java/example/Library.java"), graph, graph.profile);
      assert.equal(impact.fallbackRequired, true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

for (const [name, build] of [
  ["only inside a profile", "<profiles><profile><id>it</id><build><testSourceDirectory>tests</testSourceDirectory></build></profile></profiles>"],
  ["in the build and repeated inside a profile", "<testSourceDirectory>tests</testSourceDirectory><profiles><profile><id>it</id><build><testSourceDirectory>tests</testSourceDirectory></build></profile></profiles>"],
]) {
  test(`Maven falls back for a <testSourceDirectory> ${name}`, async () => {
    const root = fixture(reactor(build, "application/src/test/java/example/AppTest.java"));
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.ok(graph.adapterBlockers?.some((reason) => blocker.test(reason)), graph.adapterBlockers?.join("; "));
      const impact = new ImpactAnalyzer().analyze(delta("library/src/main/java/example/Library.java"), graph, graph.profile);
      assert.equal(impact.fallbackRequired, true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

function inheriting(parentBuild: string, childBuild: string, testPath: string): Record<string, string> {
  const files = reactor(childBuild, testPath);
  files["pom.xml"] = parent.replace("</modules>", `</modules><build>${parentBuild}</build>`);
  files["application/pom.xml"] = files["application/pom.xml"]!.replace("<project>", "<project><parent><groupId>example</groupId><artifactId>parent</artifactId><version>1</version></parent>");
  return files;
}

test("Maven resolves inherited main and test roots relative to the child module (#543)", async () => {
  const source = "application/source/example/App.java";
  const testPath = "application/tests/example/AppTest.java";
  const files = inheriting("<sourceDirectory>./source/</sourceDirectory><testSourceDirectory>tests</testSourceDirectory>", "", testPath);
  files[source] = files["application/src/main/java/example/App.java"]!;
  delete files["application/src/main/java/example/App.java"];
  files["application/src/test/java/example/StaleTest.java"] = "package example; class StaleTest {}";
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    assert.equal(graph.profile.mavenTestModules?.[testPath], "application");
    assert.equal(graph.profile.mavenTestModules?.["application/src/test/java/example/StaleTest.java"], undefined);
    const analyzer = new ImpactAnalyzer();
    const appImpact = analyzer.analyze(delta(source), graph, graph.profile);
    assert.equal(appImpact.fallbackRequired, false, appImpact.fallbackReasons.join("; "));
    assert.deepEqual(appImpact.affectedTests.map((item) => item.path), [testPath]);
    const libraryImpact = analyzer.analyze(delta("library/src/main/java/example/Library.java"), graph, graph.profile);
    assert.equal(libraryImpact.fallbackRequired, false, libraryImpact.fallbackReasons.join("; "));
    assert.deepEqual(libraryImpact.affectedTests.map((item) => item.path).sort(), [testPath, "library/src/test/java/example/LibraryTest.java"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const [name, parentBuild, parentProfiles = ""] of [
  ["a property", "<testSourceDirectory>${tests.dir}</testSourceDirectory>"],
  ["a basedir expression", "<testSourceDirectory>${project.basedir}/tests</testSourceDirectory>"],
  ["an absolute path", "<testSourceDirectory>/srv/tests</testSourceDirectory>"],
  ["an escaping path", "<testSourceDirectory>../tests</testSourceDirectory>"],
  ["an XML entity", "<testSourceDirectory>&#116;ests</testSourceDirectory>"],
  ["multiple declarations", "<testSourceDirectory>tests</testSourceDirectory><testSourceDirectory>other</testSourceDirectory>"],
  ["a profile", "<testSourceDirectory>tests</testSourceDirectory>", "<profiles><profile><id>it</id><build><testSourceDirectory>tests</testSourceDirectory></build></profile></profiles>"],
  ["plugin configuration", "<plugins><plugin><artifactId>example-plugin</artifactId><configuration><testSourceDirectory>tests</testSourceDirectory></configuration></plugin></plugins>"],
]) {
  test(`Maven falls back when a parent root depends on ${name} (#543)`, async () => {
    const files = inheriting(parentBuild, "", "application/src/test/java/example/AppTest.java");
    files["pom.xml"] = files["pom.xml"]!.replace("</project>", `${parentProfiles}</project>`);
    const root = fixture(files);
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.ok(graph.adapterBlockers?.some((reason) => reason.startsWith("Maven application/pom.xml:") && blocker.test(reason)), graph.adapterBlockers?.join("; "));
      const impact = new ImpactAnalyzer().analyze(delta("library/src/main/java/example/Library.java"), graph, graph.profile);
      assert.equal(impact.fallbackRequired, true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

for (const [name, parentBuild, childBuild, testPath] of [
  ["the parent declares the default root", "<testSourceDirectory>src/test/java</testSourceDirectory>", "", "application/src/test/java/example/AppTest.java"],
  ["the module declares its own root", "<testSourceDirectory>it</testSourceDirectory>", "<testSourceDirectory>tests</testSourceDirectory>", "application/tests/example/AppTest.java"],
]) {
  test(`Maven resolves an inheriting module's test root when ${name}`, async () => {
    const root = fixture(inheriting(parentBuild, childBuild, testPath));
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers, []);
      assert.equal(graph.profile.mavenTestModules?.[testPath], "application");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

const outsideRoots = /Java sources outside the standard roots require full validation/;

const helper = (goal: string, sources: string, where: (plugins: string) => string = (plugins) => plugins) =>
  where(`<plugins><plugin><groupId>org.codehaus.mojo</groupId><artifactId>build-helper-maven-plugin</artifactId><executions><execution><id>it</id><phase>generate-test-sources</phase><goals><goal>${goal}</goal></goals><configuration><sources>${sources}</sources></configuration></execution></executions></plugin></plugins>`);

// #89: build-helper-maven-plugin's add-test-source and add-source roots are read, so src/it/java narrows.
for (const source of ["src/it/java", "${project.basedir}/src/it/java"]) {
  test(`Maven follows a build-helper add-test-source root (${source}) (#89)`, async () => {
    const files = reactor(helper("add-test-source", `<source>${source}</source>`), "application/src/test/java/example/AppTest.java");
    files["application/src/it/java/example/AppIT.java"] = "package example; class AppIT {}";
    files["application/src/it/java/example/ItSupport.java"] = "package example; class ItSupport {}";
    const root = fixture(files);
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers, []);
      assert.equal(graph.profile.mavenTestModules?.["application/src/it/java/example/AppIT.java"], "application");
      assert.equal(graph.profile.mavenTestModules?.["application/src/it/java/example/ItSupport.java"], undefined, "a support class is a source, not a test");
      const impact = new ImpactAnalyzer().analyze(delta("library/src/main/java/example/Library.java"), graph, graph.profile);
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.deepEqual(impact.affectedTests.map((item) => item.path).sort(), [
        "application/src/it/java/example/AppIT.java", "application/src/test/java/example/AppTest.java", "library/src/test/java/example/LibraryTest.java",
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("Maven follows a build-helper add-source root as main sources, not tests (#89)", async () => {
  const files = reactor(helper("add-source", "<source>src/generated/java</source>"), "application/src/test/java/example/AppTest.java");
  files["application/src/generated/java/example/GeneratedTest.java"] = "package example; public class GeneratedTest {}";
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    assert.equal(graph.profile.mavenTestModules?.["application/src/generated/java/example/GeneratedTest.java"], undefined);
    const impact = new ImpactAnalyzer().analyze(delta("application/src/generated/java/example/GeneratedTest.java"), graph, graph.profile);
    assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
    assert.deepEqual(impact.affectedTests.map((item) => item.path), ["application/src/test/java/example/AppTest.java"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A build-helper configuration this static read can't follow keeps the #327 rule: Java outside the known roots falls back.
for (const [name, build] of [
  ["inside a profile", helper("add-test-source", "<source>src/it/java</source>", (plugins) => `<profiles><profile><id>it</id><build>${plugins}</build></profile></profiles>`)],
  ["inside pluginManagement", helper("add-test-source", "<source>src/it/java</source>", (plugins) => `<pluginManagement>${plugins}</pluginManagement>`)],
  ["with an add-resource goal", helper("add-resource", "<source>src/it/java</source>")],
  ["with a source from another property", helper("add-test-source", "<source>${it.dir}</source>")],
  ["with a source outside the module", helper("add-test-source", "<source>../shared/it</source>")],
  ["with sources outside the execution", "<plugins><plugin><groupId>org.codehaus.mojo</groupId><artifactId>build-helper-maven-plugin</artifactId><configuration><sources><source>src/it/java</source></sources></configuration><executions><execution><goals><goal>add-test-source</goal></goals></execution></executions></plugin></plugins>"],
]) {
  test(`Maven falls back for a build-helper root ${name} (#89)`, async () => {
    const files = reactor(build, "application/src/test/java/example/AppTest.java");
    files["application/src/it/java/example/AppIT.java"] = "package example; class AppIT {}";
    const root = fixture(files);
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.ok(graph.adapterBlockers?.includes("Maven application/pom.xml: Java sources outside the standard roots require full validation"), graph.adapterBlockers?.join("; "));
      assert.equal(new ImpactAnalyzer().analyze(delta("library/src/main/java/example/Library.java"), graph, graph.profile).fallbackRequired, true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

// #327: Java or Kotlin that Maven may compile and run from a root DiffCI doesn't know falls back, for a library
// change and for a change to that file itself.
for (const [label, extra] of [
  ["a test root set by a parent POM outside the repository", "application/src/integration/java/example/AppIT.java"],
  ["a Kotlin file outside the roots", "application/src/it/kotlin/example/AppIT.kt"],
] as const) {
  test(`Maven falls back for ${label} (#327)`, async () => {
    const files = reactor("", "application/src/test/java/example/AppTest.java");
    files[extra] = "package example; class AppIT {}";
    if (label.includes("parent POM")) {
      files["application/pom.xml"] = files["application/pom.xml"]!.replace("<project>", "<project><parent><groupId>com.acme</groupId><artifactId>company-parent</artifactId><version>3</version></parent>");
    }
    const root = fixture(files);
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers, []);
      assert.deepEqual(graph.scopedAdapterBlockers, [{ reason: "Maven application/pom.xml: Java sources outside the standard roots require full validation", directories: ["application"] }]);
      for (const changed of ["library/src/main/java/example/Library.java", extra]) {
        const impact = new ImpactAnalyzer().analyze(delta(changed), graph, graph.profile);
        assert.equal(impact.fallbackRequired, true, changed);
        assert.ok(impact.fallbackReasons.some((reason) => outsideRoots.test(reason)), impact.fallbackReasons.join("; "));
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("Maven does not fall back for Java under resources or in the Maven wrapper (#327)", async () => {
  const files = reactor("", "application/src/test/java/example/AppTest.java");
  files["application/src/main/resources/archetype-resources/src/main/java/App.java"] = "public class App {}";
  files["application/src/test/resources/compile/Input.java"] = "class Input {}";
  files[".mvn/wrapper/MavenWrapperDownloader.java"] = "public class MavenWrapperDownloader {}";
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    const impact = new ImpactAnalyzer().analyze(delta("library/src/main/java/example/Library.java"), graph, graph.profile);
    assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("A file under a resolved <testSourceDirectory> is inside the roots (#327)", async () => {
  const root = fixture(reactor("<testSourceDirectory>tests</testSourceDirectory>", "application/tests/example/AppTest.java"));
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.ok(!graph.adapterBlockers?.some((reason) => outsideRoots.test(reason)), graph.adapterBlockers?.join("; "));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Maven follows a build-helper root under resources: its Java is a test source, not an asset (#89)", async () => {
  const files = reactor(helper("add-test-source", "<source>src/test/resources/java</source>"), "application/src/test/java/example/AppTest.java");
  files["application/src/test/resources/java/example/ResourceIT.java"] = "package example; class ResourceIT {}";
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
    assert.equal(graph.profile.mavenTestModules?.["application/src/test/resources/java/example/ResourceIT.java"], "application");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Maven falls back for Java under resources when build-helper adds roots it can't read (#327)", async () => {
  const files = reactor(helper("add-test-resource", "<source>src/test/resources</source>"), "application/src/test/java/example/AppTest.java");
  files["application/src/test/resources/java/example/ResourceIT.java"] = "package example; class ResourceIT {}";
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, ["Maven application/pom.xml: Java sources outside the standard roots require full validation"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Maven ignores build-helper goals that add no directory (#89)", async () => {
  const files = reactor(helper("parse-version", ""), "application/src/test/java/example/AppTest.java");
  files["application/src/test/resources/compile/Input.java"] = "class Input {}";
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.adapterBlockers, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// #552: guava's `guava-gwt` keeps GWT replacement classes in `src-super/`, beside its real roots.
const module = (name: string, dependencies: string[] = [], extra = "") =>
  `<project><parent><groupId>example</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>${name}</artifactId><dependencies>${dependencies.map((id) => `<dependency><groupId>example</groupId><artifactId>${id}</artifactId><version>1</version></dependency>`).join("")}</dependencies>${extra}</project>`;
const gwtReactor: Record<string, string> = {
  "pom.xml": "<project><groupId>example</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>lib</module><module>gwt</module><module>app</module><module>other</module></modules><build><sourceDirectory>src</sourceDirectory><testSourceDirectory>test</testSourceDirectory></build></project>",
  "lib/pom.xml": module("lib"), "gwt/pom.xml": module("gwt", ["lib"]), "app/pom.xml": module("app", ["gwt"]), "other/pom.xml": module("other"),
  ...Object.fromEntries(["lib", "gwt", "app", "other"].flatMap((name) => [
    [`${name}/src/example/${name}/Main.java`, `package example.${name}; public class Main {}`],
    [`${name}/test/example/${name}/MainTest.java`, `package example.${name}; public class MainTest {}`],
  ])),
  "gwt/src-super/example/Super.java": "package example; public class Super {}",
};

async function gwtImpact(files: Record<string, string>, changed: string) {
  const root = fixture(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    return new ImpactAnalyzer().analyze(delta(changed), graph, graph.profile);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("Maven stray sources leave an unrelated module's change selective (#552)", async () => {
  const impact = await gwtImpact(gwtReactor, "other/src/example/other/Main.java");
  assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
  assert.deepEqual(impact.affectedTests.map((item) => item.path), ["other/test/example/other/MainTest.java"]);
});

for (const changed of ["gwt/src-super/example/Super.java", "gwt/src/example/gwt/Main.java", "lib/src/example/lib/Main.java", "app/src/example/app/Main.java"]) {
  test(`Maven stray sources: a change to ${changed} requires full validation (#552)`, async () => {
    const impact = await gwtImpact(gwtReactor, changed);
    assert.equal(impact.fallbackRequired, true);
    assert.ok(impact.fallbackReasons.some((reason) => outsideRoots.test(reason)), impact.fallbackReasons.join("; "));
  });
}

const helperPlugin = (goal: string, source: string) => `<build>${helper(goal, `<source>${source}</source>`)}</build>`;
for (const [label, files] of [
  ["the root module", { "tools/Tool.java": "class Tool {}" }],
  ["a module without recognised files", { "gwt/src/example/gwt/Main.java": undefined, "gwt/test/example/gwt/MainTest.java": undefined }],
  ["another module's unreadable build-helper root", { "app/pom.xml": module("app", [], helperPlugin("add-test-source", "${shared.dir}")) }],
  ["a path another module's POM names", { "app/pom.xml": module("app", [], "<build><plugins><plugin><artifactId>kotlin-maven-plugin</artifactId><configuration><sourceDirs><sourceDir>${project.basedir}/../gwt/src-super</sourceDir></sourceDirs></configuration></plugin></plugins></build>") }],
] as Array<[string, Record<string, string | undefined>]>) {
  test(`Maven stray sources stay repository-wide for ${label} (#552)`, async () => {
    const merged = Object.fromEntries(Object.entries({ ...gwtReactor, ...files }).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const impact = await gwtImpact(merged, "other/src/example/other/Main.java");
    assert.equal(impact.fallbackRequired, true);
    assert.ok(impact.fallbackReasons.some((reason) => outsideRoots.test(reason)), impact.fallbackReasons.join("; "));
  });
}
