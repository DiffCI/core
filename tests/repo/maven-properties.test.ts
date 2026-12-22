// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { analyzeMaven, mavenAdapter, mavenConfigProperties } from "../../src/repo/adapters/maven.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import type { GitDelta } from "../../src/git/types.js";

// #89: ${property} references in dependency coordinates resolve from the POM chain and .mvn/maven.config.

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-maven-properties-"));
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

/** A parent with library, application and unrelated modules; application depends on library through `dependency`. */
function reactor(options: { parentExtra?: string; applicationExtra?: string; dependency: string; files?: Record<string, string> }): Record<string, string> {
  return {
    "pom.xml": `<project><groupId>example</groupId><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging><modules><module>library</module><module>application</module><module>unrelated</module></modules>${options.parentExtra ?? ""}</project>`,
    "library/pom.xml": "<project><parent><groupId>example</groupId><artifactId>parent</artifactId><version>1.0</version></parent><artifactId>library</artifactId></project>",
    "library/src/main/java/example/Library.java": java("Library"),
    "library/src/test/java/example/LibraryTest.java": java("LibraryTest"),
    "application/pom.xml": `<project><parent><groupId>example</groupId><artifactId>parent</artifactId><version>1.0</version></parent><artifactId>application</artifactId>${options.applicationExtra ?? ""}<dependencies><dependency>${options.dependency}<version>1.0</version></dependency></dependencies></project>`,
    "application/src/main/java/example/App.java": java("App"),
    "application/src/test/java/example/AppTest.java": java("AppTest"),
    "unrelated/pom.xml": "<project><parent><groupId>example</groupId><artifactId>parent</artifactId><version>1.0</version></parent><artifactId>unrelated</artifactId></project>",
    "unrelated/src/main/java/example/Other.java": java("Other"),
    "unrelated/src/test/java/example/OtherTest.java": java("OtherTest"),
    ...options.files,
  };
}

async function analyze(files: Record<string, string>, isolatedHome = false) {
  const root = fixture(files);
  const original = mavenAdapter.analyze;
  try {
    if (isolatedHome) mavenAdapter.analyze = context => analyzeMaven(context, join(root, ".user-home"));
    const graph = await buildDependencyGraph({ repoPath: root });
    const impact = new ImpactAnalyzer().analyze(delta("library/src/main/java/example/Library.java"), graph, graph.profile);
    return { graph, impact, tests: impact.affectedTests.map((item) => item.path).sort() };
  } finally { mavenAdapter.analyze = original; rmSync(root, { recursive: true, force: true }); }
}

const unresolved = /application\/pom\.xml: unresolved dependency coordinates require full validation/;

test("Maven reads an external parent's dependencies and properties from the local repository (#89)", async () => {
  const files = reactor({ dependency: "<groupId>example</groupId><artifactId>unrelated-external</artifactId>" });
  files["application/pom.xml"] = '<project><parent><groupId>cached.example</groupId><artifactId>parent</artifactId><version>1.0</version><relativePath/></parent><groupId>example</groupId><artifactId>application</artifactId></project>';
  files[".mvn/maven.config"] = "-Dmaven.repo.local=.maven-cache\n";
  const cachePath = ".maven-cache/cached/example/parent/1.0/parent-1.0.pom";
  files[cachePath] = '<project><groupId>cached.example</groupId><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging><properties><target>library</target></properties><dependencies><dependency><groupId>${project.groupId}</groupId><artifactId>${target}</artifactId><version>1.0</version></dependency></dependencies></project>';
  const cached = await analyze(files);
  assert.equal(cached.impact.fallbackRequired, false, cached.impact.fallbackReasons.join("; "));
  assert.deepEqual(cached.tests, ["application/src/test/java/example/AppTest.java", "library/src/test/java/example/LibraryTest.java"]);
  assert.deepEqual(cached.graph.profile.mavenExternalParents, [{ pom: "application/pom.xml", coordinates: "cached.example:parent:1.0", status: "read" }]);

  const parent = files[cachePath]!;
  files[cachePath] = parent.replace("</project>", "<build><testSourceDirectory>src/custom</testSourceDirectory></build></project>");
  const customRoot = await analyze(files);
  assert.ok(customRoot.impact.fallbackReasons.some(reason => reason.includes("application/pom.xml: custom source roots")));

  files[cachePath] = parent.replace("<version>1.0</version>", "<version>2.0</version>");
  const mismatch = await analyze(files);
  assert.ok(mismatch.impact.fallbackReasons.some(reason => reason.includes("application/pom.xml: invalid cached external parent POM")));

  delete files[cachePath];
  const missing = await analyze(files);
  assert.equal(missing.impact.fallbackRequired, false, missing.impact.fallbackReasons.join("; "));
  assert.deepEqual(missing.tests, ["library/src/test/java/example/LibraryTest.java"]);
  assert.deepEqual(missing.graph.profile.mavenExternalParents, [{ pom: "application/pom.xml", coordinates: "cached.example:parent:1.0", status: "missing" }]);

  files["application/pom.xml"] = files["application/pom.xml"]!.replace("</project>",
    "<dependencies><dependency><groupId>example</groupId><artifactId>${parent.property}</artifactId></dependency></dependencies></project>");
  const unresolvedCoordinate = await analyze(files);
  assert.equal(unresolvedCoordinate.impact.fallbackRequired, true);
  assert.ok(unresolvedCoordinate.impact.fallbackReasons.some(reason => unresolved.test(reason)));
});

test("a missing external Maven parent in a related group blocks selection (#89)", async () => {
  for (const group of ["example", "example.build", "example.build.tools"]) {
    const files = reactor({ dependency: "<groupId>example.build</groupId><artifactId>library</artifactId>" });
    files["pom.xml"] = files["pom.xml"]!.replace("<groupId>example</groupId>", "<groupId>example.build</groupId>");
    for (const path of ["library/pom.xml", "unrelated/pom.xml"]) files[path] = files[path]!.replace("<groupId>example</groupId>", "<groupId>example.build</groupId>");
    files["application/pom.xml"] = `<project><parent><groupId>${group}</groupId><artifactId>company-parent</artifactId><version>1</version><relativePath/></parent><groupId>example.build</groupId><artifactId>application</artifactId></project>`;
    const result = await analyze(files, true);
    assert.equal(result.impact.fallbackRequired, true);
    assert.match(result.impact.fallbackReasons.join("; "), /missing external parent POM shares a reactor group/);
  }
});

test("Maven settings without a repository override and version-only build-helper metadata preserve narrowing (#89)", async () => {
  const files = reactor({ dependency: "<groupId>example</groupId><artifactId>library</artifactId>" });
  files["application/pom.xml"] = '<project><parent><groupId>cached.example</groupId><artifactId>parent</artifactId><version>1</version><relativePath/></parent><groupId>example</groupId><artifactId>application</artifactId></project>';
  files[".user-home/.m2/repository/cached/example/parent/1/parent-1.pom"] = '<project><groupId>cached.example</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><dependencies><dependency><groupId>example</groupId><artifactId>library</artifactId><version>1.0</version></dependency></dependencies><build><pluginManagement><plugins><plugin><groupId>org.codehaus.mojo</groupId><artifactId>build-helper-maven-plugin</artifactId><version>3.6.1</version></plugin></plugins></pluginManagement></build></project>';
  const settings = ".user-home/.m2/settings.xml";
  files[settings] = '<?xml version="1.0" encoding="UTF-8"?><settings xmlns="http://maven.apache.org/SETTINGS/1.0.0"><servers><server><id>github</id><username>${env.GITHUB_ACTOR}</username></server></servers></settings>';
  const result = await analyze(files, true);
  assert.equal(result.impact.fallbackRequired, false, result.impact.fallbackReasons.join("; "));
  assert.deepEqual(result.tests, ["application/src/test/java/example/AppTest.java", "library/src/test/java/example/LibraryTest.java"]);
  assert.equal(result.graph.profile.mavenExternalParents?.[0]?.status, "read");
  for (const unsupported of ["<settings><localRepository>other</localRepository></settings>", "<settings><servers></settings>"]) {
    files[settings] = unsupported;
    assert.equal((await analyze(files, true)).graph.profile.mavenExternalParents?.[0]?.status, "missing");
  }
});

describe("Maven property interpolation in dependency coordinates (#89)", () => {
  for (const [name, options] of [
    ["the module's own property", { applicationExtra: "<properties><lib>library</lib></properties>", dependency: "<groupId>example</groupId><artifactId>${lib}</artifactId>" }],
    ["a property from the local parent", { parentExtra: "<properties><lib.group>example</lib.group></properties>", dependency: "<groupId>${lib.group}</groupId><artifactId>library</artifactId>" }],
    ["a property built from another property", { parentExtra: "<properties><base>lib</base><lib>${base}rary</lib></properties>", dependency: "<groupId>example</groupId><artifactId>${lib}</artifactId>" }],
    ["project.parent.groupId", { dependency: "<groupId>${project.parent.groupId}</groupId><artifactId>library</artifactId>" }],
    ["project.groupId inherited from the parent", { dependency: "<groupId>${project.groupId}</groupId><artifactId>library</artifactId>" }],
    ["a .mvn/maven.config user property", { dependency: "<groupId>example</groupId><artifactId>${lib}</artifactId>", files: { ".mvn/maven.config": "-T 1C\n-Dlib=library\n" } }],
  ] as const) {
    test(`resolves ${name}`, async () => {
      const { graph, impact, tests } = await analyze(reactor(options));
      assert.ok(!graph.adapterBlockers?.some((reason) => unresolved.test(reason)), graph.adapterBlockers?.join("; "));
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.deepEqual(tests, ["application/src/test/java/example/AppTest.java", "library/src/test/java/example/LibraryTest.java"]);
    });
  }

  test("the module's property wins over its parent's, as in Maven", async () => {
    const { impact, tests } = await analyze(reactor({
      parentExtra: "<properties><lib>unrelated</lib></properties>",
      applicationExtra: "<properties><lib>library</lib></properties>",
      dependency: "<groupId>example</groupId><artifactId>${lib}</artifactId>",
    }));
    assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
    assert.ok(tests.includes("application/src/test/java/example/AppTest.java"));
  });

  test("a maven.config user property wins over the POM's", async () => {
    const { impact, tests } = await analyze(reactor({
      applicationExtra: "<properties><lib>unrelated</lib></properties>",
      dependency: "<groupId>example</groupId><artifactId>${lib}</artifactId>",
      files: { ".mvn/maven.config": "-D lib=library" },
    }));
    assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
    assert.ok(tests.includes("application/src/test/java/example/AppTest.java"));
  });

  for (const [name, options] of [
    ["an undefined property", { dependency: "<groupId>example</groupId><artifactId>${lib}</artifactId>" }],
    ["a property a profile defines", { applicationExtra: "<properties><lib>library</lib></properties><profiles><profile><id>alt</id><properties><lib>unrelated</lib></properties></profile></profiles>", dependency: "<groupId>example</groupId><artifactId>${lib}</artifactId>" }],
    ["a property only a parent profile defines", { parentExtra: "<profiles><profile><id>alt</id><properties><lib>library</lib></properties></profile></profiles>", dependency: "<groupId>example</groupId><artifactId>${lib}</artifactId>" }],
    ["an environment variable", { dependency: "<groupId>${env.GROUP}</groupId><artifactId>library</artifactId>" }],
    ["a property that refers to itself", { applicationExtra: "<properties><lib>${lib}</lib></properties>", dependency: "<groupId>example</groupId><artifactId>${lib}</artifactId>" }],
    ["a Surefire <properties> block, which is not a model property", { applicationExtra: "<build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId><configuration><properties><lib>library</lib></properties></configuration></plugin></plugins></build>", dependency: "<groupId>example</groupId><artifactId>${lib}</artifactId>" }],
    ["the deprecated unprefixed ${version}", { dependency: "<groupId>example</groupId><artifactId>library-${version}</artifactId>" }],
  ] as const) {
    test(`falls back for ${name}`, async () => {
      const { graph, impact } = await analyze(reactor(options));
      assert.ok(graph.adapterBlockers?.some((reason) => unresolved.test(reason)), graph.adapterBlockers?.join("; "));
      assert.equal(impact.fallbackRequired, true);
    });
  }

  test("reads -D entries from maven.config", () => {
    assert.deepEqual(mavenConfigProperties("-T 1C -Dlib=library\n-D group=example -Dquoted=\"a b\" -Dempty= --batch-mode -DnoValue"), { lib: "library", group: "example", quoted: "\"a", empty: "" });
    assert.deepEqual(mavenConfigProperties("-Dq='x'"), { q: "x" });
  });
});
