// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import type { GitDelta } from "../../src/git/types.js";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";
import { jvmBuildRunByCi } from "../../src/repo/adapters/jvm-build.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

// A repository with both a root pom.xml and Gradle settings uses the build whose tests its workflows run.

const CI = ".github/workflows/ci.yml";
const steps = (...lines: string[]) => `on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n${lines.map((line) => `      - ${line}\n`).join("")}`;
const run = (...commands: string[]) => steps(...commands.map((command) => `run: ${JSON.stringify(command)}`));
const choose = (files: Record<string, string>) => jvmBuildRunByCi(Object.keys(files), (path) => files[path]!);

describe("which build CI runs", () => {
  const cases: Array<[string, Record<string, string>, "maven" | "gradle" | undefined]> = [
    ["Maven through the wrapper", { [CI]: run("./mvnw -B verify") }, "maven"],
    ["GitHub's Maven starter workflow", { [CI]: run("mvn -B package --file pom.xml") }, "maven"],
    ["Gradle through the wrapper", { [CI]: run("chmod +x gradlew", "./gradlew build --no-daemon 2>&1") }, "gradle"],
    ["Gradle through its action", { [CI]: steps("uses: gradle/gradle-build-action@v2\n        with:\n          arguments: check") }, "gradle"],
    ["setup that only names the other build", { [CI]: steps("uses: actions/setup-java@v4\n        with:\n          cache: gradle", "run: mvn test") }, "maven"],
    ["the other build only publishes", { [CI]: run("./gradlew check"), ".github/workflows/release.yml": run("mvn -B deploy -DskipTests") }, "gradle"],
    ["a cache path of the other build", { [CI]: run("rm -rf ~/.gradle/caches", "mvn test") }, "maven"],
    ["the other build in a disabled job", { [CI]: run("mvn test"), ".github/workflows/old.yml": "on: push\njobs:\n  old:\n    if: false\n    runs-on: x\n    steps:\n      - run: ./gradlew test\n" }, "maven"],
    ["both builds, as Spring PetClinic runs them", { ".github/workflows/maven-build.yml": run("./mvnw -B verify"), ".github/workflows/gradle-build.yml": run("./gradlew build") }, undefined],
    ["no workflows", {}, undefined],
    ["workflows that run neither", { [CI]: run("echo hello") }, undefined],
    ["a chosen build that skips its tests", { [CI]: run("mvn package -DskipTests") }, undefined],
    ["a chosen build in another directory", { [CI]: run("cd sub && ./gradlew test") }, undefined],
    ["a chosen build of another POM", { [CI]: run("mvn -f sub/pom.xml test") }, undefined],
    ["an unknown task of the other build", { [CI]: run("mvn test", "./gradlew integrationSuite") }, undefined],
    ["the other build's default goal", { [CI]: run("./gradlew check", "mvn -B") }, undefined],
    ["the other build only reports its version", { [CI]: run("./gradlew check", "mvn -v") }, "gradle"],
    ["the other build's default tasks", { [CI]: run("mvn test", "./gradlew") }, undefined],
    ["a computed tool", { [CI]: "on: push\njobs:\n  build:\n    strategy:\n      matrix:\n        tool: [./gradlew]\n    steps:\n      - run: ${{ matrix.tool }} test\n      - run: mvn test\n" }, undefined],
    ["a tool held in a variable", { [CI]: run("B=./mvnw; $B verify", "./gradlew test") }, undefined],
    ["a script that runs the other build", { [CI]: run("mvn test", "make integration"), Makefile: "integration:\n\t./gradlew test\n" }, undefined],
    ["a script without an extension", { [CI]: run("mvn test", "./ci/verify"), "ci/verify": "./gradlew test\n" }, undefined],
    ["a script that is not in the listing", { [CI]: run("mvn test", "build/ci.sh") }, undefined],
    ["an unknown action", { [CI]: steps("run: mvn test", "uses: example/build@v1") }, undefined],
    ["an outside reusable workflow", { [CI]: run("mvn test"), ".github/workflows/x.yml": "on: push\njobs:\n  x:\n    uses: example/ci/.github/workflows/build.yml@main\n" }, undefined],
    ["a composite action that runs the other build", { [CI]: steps("uses: ./.github/actions/it", "run: mvn test"), ".github/actions/it/action.yml": "runs:\n  using: composite\n  steps:\n    - run: ./gradlew test\n      shell: bash\n" }, undefined],
    ["another CI system", { [CI]: run("mvn test"), Jenkinsfile: "buildPlugin()" }, undefined],
    ["another CI system that names the other build", { [CI]: run("mvn test"), ".travis.yml": "script: ./gradlew check\n" }, undefined],
    ["another CI system that names only the same build", { [CI]: run("./gradlew check"), ".travis.yml": "script: ./gradlew check\n" }, "gradle"],
    ["a POM that runs Gradle", { [CI]: run("mvn test"), "pom.xml": "<executable>${basedir}/gradlew</executable>" }, undefined],
    ["a Gradle build that runs Maven", { [CI]: run("./gradlew test"), "build.gradle": "task it(type: Exec) { commandLine './mvnw', 'verify' }" }, undefined],
    ["a workflow that does not parse", { [CI]: run("mvn test"), ".github/workflows/x.yml": "jobs: [\n" }, undefined],
  ];
  for (const [name, files, expected] of cases) test(name, () => assert.equal(choose(files), expected));
});

const java = (name: string) => `package example; public class ${name} {}`;
const pom = (artifact: string, rest = "") => `<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>${artifact}</artifactId><version>1</version>${rest}</project>`;
const both: Record<string, string> = {
  "pom.xml": pom("parent", "<packaging>pom</packaging><modules><module>core</module><module>other</module></modules>"),
  "core/pom.xml": pom("core"), "other/pom.xml": pom("other"),
  "settings.gradle": "include ':core', ':other'\n", "gradlew": "#!/bin/sh\n",
  "core/build.gradle": "plugins { id 'java' }\n", "other/build.gradle": "plugins { id 'java' }\n",
  "core/src/main/java/example/Core.java": java("Core"), "core/src/test/java/example/CoreTest.java": java("CoreTest"),
  "other/src/main/java/example/Other.java": java("Other"), "other/src/test/java/example/OtherTest.java": java("OtherTest"),
};

async function plan(extra: Record<string, string>, changed: string) {
  const root = mkdtempSync(join(tmpdir(), "diffci-jvm-build-"));
  try {
    for (const [path, content] of Object.entries({ ...both, ...extra })) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const graph = await buildDependencyGraph({ repoPath: root });
    const delta: GitDelta = {
      baseSha: "base", headSha: "head", files: [{ path: changed, changeType: "modified" }], directories: [],
      summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
      analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
    };
    const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile);
    const tests = impact.affectedTests.map((item) => item.path).sort();
    return { impact, tests, adapters: graph.profile.adapters?.map(({ id }) => id), command: planSelectiveTestCommands(graph.profile, tests).commands[0] };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

describe("a repository with both builds", () => {
  const source = "core/src/main/java/example/Core.java";
  for (const [build, command, selected] of [
    ["maven", "./mvnw verify", "mvn -pl core -am test"],
    ["gradle", "./gradlew check", "./gradlew :core:test --continue"],
  ] as const) {
    test(`narrows with the ${build} build when CI runs it`, async () => {
      const result = await plan({ [CI]: run(command) }, source);
      assert.equal(result.impact.fallbackRequired, false, result.impact.fallbackReasons.join("; "));
      assert.deepEqual(result.tests, ["core/src/test/java/example/CoreTest.java"]);
      assert.deepEqual(result.adapters, [build]);
      assert.equal([result.command!.executable, ...result.command!.args].join(" "), selected);
    });
    for (const file of ["pom.xml", "core/pom.xml", "settings.gradle", "core/build.gradle"]) {
      test(`a change to ${file} runs everything when CI runs ${build}`, async () => {
        assert.equal((await plan({ [CI]: run(command) }, file)).impact.fallbackRequired, true);
      });
    }
  }

  test("runs everything when CI runs both", async () => {
    const { impact } = await plan({ [CI]: run("./mvnw verify", "./gradlew check") }, source);
    assert.equal(impact.fallbackRequired, true);
    assert.ok(impact.fallbackReasons.some((reason) => /Gradle and Maven builds in one repository/.test(reason)), impact.fallbackReasons.join("; "));
  });
});
