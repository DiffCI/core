// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { repositoryFileReader } from "../../src/repo/file-references.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import type { GitDelta } from "../../src/git/types.js";

// Found by the #586 replay: in Gradle and Maven projects a deleted source selected no test, and a build file
// that any script names counted as read by that script only.

type Files = Record<string, string>;
type Change = GitDelta["files"][number];

async function analyze(files: Files, change: Change) {
  const root = mkdtempSync(join(tmpdir(), "diffci-jvm-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const graph = await buildDependencyGraph({ repoPath: root });
    const delta: GitDelta = {
      baseSha: "base", headSha: "head", files: [change], directories: [],
      summary: { total: 1, added: 0, modified: 0, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
      analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
    };
    const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile, { repositoryFiles: new Set(Object.keys(files)), readRepositoryFile: repositoryFileReader(root) });
    return { tests: impact.affectedTests.map((item) => item.path).sort(), reasons: impact.fallbackReasons };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const java = (name: string) => `package example;\nclass ${name} {}\n`;
// `app` depends on `lib`; `other` is unrelated; `empty` has no files.
const sources: Files = {
  "app/src/main/java/example/App.java": java("App"),
  "app/src/test/java/example/AppTest.java": java("AppTest"),
  "lib/src/main/java/example/Lib.java": java("Lib"),
  "lib/src/test/java/example/LibTest.java": java("LibTest"),
  "other/src/main/java/example/Other.java": java("Other"),
  "other/src/test/java/example/OtherTest.java": java("OtherTest"),
};
const APP_TEST = "app/src/test/java/example/AppTest.java";
const LIB_TEST = "lib/src/test/java/example/LibTest.java";
const pom = (name: string, rest = "") => `<project><modelVersion>4.0.0</modelVersion><groupId>g</groupId><artifactId>${name}</artifactId><version>1</version>${rest}</project>\n`;

const builds: Array<{ name: string; files: Files; inputs: string[] }> = [
  {
    name: "Gradle",
    files: {
      ...sources,
      "settings.gradle.kts": "include(\":app\", \":lib\", \":other\", \":empty\")\n",
      "build.gradle.kts": "",
      "gradle.properties": "VERSION_NAME=1\n",
      "gradle/libs.versions.toml": "[versions]\n",
      "gradle/wrapper/gradle-wrapper.properties": "a=b\n",
      "app/build.gradle.kts": "plugins { java }\ndependencies {\n    implementation(project(\":lib\"))\n}\n",
      "lib/build.gradle": "plugins { id 'java' }\n",
      "other/build.gradle.kts": "plugins { java }\n",
      "empty/build.gradle.kts": "plugins { java }\n",
    },
    inputs: ["gradle.properties", "gradle/libs.versions.toml", "gradle/wrapper/gradle-wrapper.properties", "settings.gradle.kts", "app/build.gradle.kts", "lib/build.gradle"],
  },
  {
    name: "Maven",
    files: {
      ...sources,
      "pom.xml": pom("root", "<packaging>pom</packaging><modules><module>app</module><module>lib</module><module>other</module><module>empty</module></modules>"),
      "app/pom.xml": pom("app", "<dependencies><dependency><groupId>g</groupId><artifactId>lib</artifactId><version>1</version></dependency></dependencies>"),
      "lib/pom.xml": pom("lib"),
      "other/pom.xml": pom("other"),
      "empty/pom.xml": pom("empty"),
      ".mvn/maven.config": "-q\n",
    },
    inputs: ["pom.xml", "app/pom.xml", ".mvn/maven.config"],
  },
];

for (const { name, files, inputs } of builds) {
  describe(`${name}: removed files and build files`, () => {
    for (const path of ["lib/src/main/java/example/Gone.java", "lib/src/main/kotlin/example/Gone.kt", "lib/src/test/java/example/GoneHelper.java", "lib/src/main/resources/gone.txt"]) {
      test(`deleting ${path} selects what editing its project does`, async () => {
        const edited = await analyze(files, { path: "lib/src/main/java/example/Lib.java", changeType: "modified" });
        assert.deepEqual(edited, { tests: [APP_TEST, LIB_TEST], reasons: [] });
        assert.deepEqual(await analyze(files, { path, changeType: "deleted" }), edited);
      });
    }

    test("moving a source to another project selects both projects' tests", async () => {
      const result = await analyze(files, { path: "other/src/main/java/example/Other.java", oldPath: "lib/src/main/java/example/Other.java", changeType: "renamed" });
      assert.deepEqual(result, { tests: [APP_TEST, LIB_TEST, "other/src/test/java/example/OtherTest.java"], reasons: [] });
    });

    test("deleting a Groovy source runs everything, as editing one does", async () => {
      const result = await analyze(files, { path: "lib/src/test/groovy/example/GoneSpec.groovy", changeType: "deleted" });
      assert.match(result.reasons.join("; "), /^Deleted source\/asset lib\/src\/test\/groovy/);
    });

    test("deleting the last file of a project runs everything", async () => {
      const result = await analyze(files, { path: "empty/src/main/java/example/Last.java", changeType: "deleted" });
      assert.match(result.reasons.join("; "), /^Deleted source\/asset empty\/src\/main\/java\/example\/Last\.java not present/);
    });

    for (const path of inputs) {
      test(`${path} runs everything even when a script names it`, async () => {
        const script = { ...files, "version.sh": `#!/bin/bash\nsed -i s/a/b/ ${path}\n` };
        for (const repository of [files, script]) {
          const { reasons } = await analyze(repository, { path, changeType: "modified" });
          assert.equal(reasons.length, 1, reasons.join("; "));
          assert.ok(reasons[0]!.includes(path));
        }
      });
    }
  });
}
