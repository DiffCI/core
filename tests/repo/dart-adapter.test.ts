// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { analyzeDart, dartAdapter } from "../../src/repo/adapters/dart.js";
import { REPOSITORY_ADAPTERS } from "../../src/repo/adapters/index.js";
import type { AdapterContext, AdapterContribution } from "../../src/repo/adapters/types.js";
import type { RepositoryProfile } from "../../src/repo/types.js";

// Step 1 of #588: detect a Dart or Flutter package and find its test files.
// The adapter is intentionally not registered in REPOSITORY_ADAPTERS yet.

function withFixture(files: Record<string, string>, run: (context: AdapterContext) => void): void {
  const root = mkdtempSync(join(tmpdir(), "diffci-dart-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    run({ repoPath: root, files: Object.keys(files).sort(), profile: {} as RepositoryProfile });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function analyze(files: Record<string, string>): AdapterContribution {
  let result!: AdapterContribution;
  withFixture(files, context => {
    result = analyzeDart(context);
  });
  return result;
}

const PUBSPEC = "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n";

describe("Dart adapter (#588 step 1)", () => {
  test("stays unregistered in REPOSITORY_ADAPTERS", () => {
    assert.ok(!REPOSITORY_ADAPTERS.some(adapter => adapter.id === "dart"));
  });

  test("detects a root package and discovers lib sources and test files", () => {
    const files = {
      "pubspec.yaml": PUBSPEC,
      "lib/app.dart": "void main() {}\n",
      "lib/src/math.dart": "int add(int a, int b) => a + b;\n",
      "test/app_test.dart": "void main() {}\n",
      "test/src/math_test.dart": "void main() {}\n",
      "test/helpers.dart": "void helper() {}\n",
      "test/fixtures/answer.json": "{}\n",
      "integration_test/app_test.dart": "void main() {}\n",
      ".dart_tool/package_config.json": "{}\n",
      ".dart_tool/build/generated/app.g.dart": "// generated\n",
      "build/unit_test_assets/AssetManifest.json": "{}\n",
    };

    withFixture(files, context => {
      assert.equal(dartAdapter.detect(context), true);
      const result = dartAdapter.analyze(context);
      assert.equal(result.id, "dart");
      assert.equal(result.version, "1");
      assert.deepEqual(result.testFiles, ["test/app_test.dart", "test/src/math_test.dart"]);
      assert.deepEqual(result.sourcePaths, [
        "lib/app.dart",
        "lib/src/math.dart",
        "test/app_test.dart",
        "test/src/math_test.dart",
      ]);
      assert.ok(
        result.blockers.some(blocker => /dependency analysis is not yet implemented/i.test(blocker)),
        result.blockers.join("; "),
      );
    });
  });

  test("records a blocker when a package has no test files", () => {
    const result = analyze({
      "pubspec.yaml": PUBSPEC,
      "lib/app.dart": "void main() {}\n",
      "test/helpers.dart": "void helper() {}\n",
      "integration_test/app_test.dart": "void main() {}\n",
    });

    assert.deepEqual(result.testFiles, []);
    assert.deepEqual(result.sourcePaths, ["lib/app.dart"]);
    assert.ok(
      result.blockers.some(blocker => /no test\/\*\*\/\*_test\.dart test files/i.test(blocker)),
      result.blockers.join("; "),
    );
  });

  test("records a clear blocker for a package in a subdirectory beside another app", () => {
    const files = {
      "package.json": "{\"name\":\"web\"}\n",
      "src/index.ts": "export const ok = true;\n",
      "app/pubspec.yaml": PUBSPEC,
      "app/lib/main.dart": "void main() {}\n",
      "app/test/widget_test.dart": "void main() {}\n",
    };

    withFixture(files, context => {
      assert.equal(dartAdapter.detect(context), true);
      const result = dartAdapter.analyze(context);
      assert.deepEqual(result.testFiles, []);
      assert.deepEqual(result.sourcePaths, []);
      assert.ok(
        result.blockers.some(blocker => blocker.includes("app/pubspec.yaml") && /outside the repository root/i.test(blocker)),
        result.blockers.join("; "),
      );
    });
  });

  test("keeps lib and test files under a directory named build", () => {
    const files = {
      "pubspec.yaml": PUBSPEC,
      "lib/app.dart": "void main() {}\n",
      "lib/src/build/x.dart": "int x = 1;\n",
      "test/app_test.dart": "void main() {}\n",
      "test/build/foo_test.dart": "void main() {}\n",
      "build/generated/app.g.dart": "// generated\n",
    };

    withFixture(files, context => {
      const result = dartAdapter.analyze(context);
      assert.deepEqual(result.testFiles, ["test/app_test.dart", "test/build/foo_test.dart"]);
      assert.deepEqual(result.sourcePaths, [
        "lib/app.dart",
        "lib/src/build/x.dart",
        "test/app_test.dart",
        "test/build/foo_test.dart",
      ]);
    });
  });

  test("records a blocker for a nested package and still analyzes the root package", () => {
    const files = {
      "pubspec.yaml": PUBSPEC,
      "lib/app.dart": "void main() {}\n",
      "test/app_test.dart": "void main() {}\n",
      "example/pubspec.yaml": PUBSPEC,
      "example/lib/main.dart": "void main() {}\n",
      "example/test/widget_test.dart": "void main() {}\n",
    };

    withFixture(files, context => {
      const result = dartAdapter.analyze(context);
      assert.deepEqual(result.testFiles, ["test/app_test.dart"]);
      assert.deepEqual(result.sourcePaths, ["lib/app.dart", "test/app_test.dart"]);
      assert.ok(
        result.blockers.some(
          blocker => blocker.includes("example/pubspec.yaml") && /below the repository root/i.test(blocker),
        ),
        result.blockers.join("; "),
      );
    });
  });

  test("does not detect unrelated repositories or pubspec.yaml inside ignored directories", () => {
    withFixture(
      {
        "package.json": "{\"name\":\"web\"}\n",
        "src/index.ts": "export const ok = true;\n",
        ".dart_tool/example/pubspec.yaml": PUBSPEC,
        "build/example/pubspec.yaml": PUBSPEC,
      },
      context => {
        assert.equal(dartAdapter.detect(context), false);
        const result = dartAdapter.analyze(context);
        assert.deepEqual(result.sourcePaths, []);
        assert.deepEqual(result.testFiles, []);
        assert.ok(result.blockers.some(blocker => /no pubspec\.yaml/i.test(blocker)));
      },
    );
  });
});
