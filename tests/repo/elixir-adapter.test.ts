// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { analyzeElixir, elixirAdapter } from "../../src/repo/adapters/elixir.js";
import { REPOSITORY_ADAPTERS } from "../../src/repo/adapters/index.js";
import type { AdapterContext, AdapterContribution } from "../../src/repo/adapters/types.js";
import type { RepositoryProfile } from "../../src/repo/types.js";

// Step 1 of #590: detect a Mix project and find its ExUnit test files.
// The adapter is intentionally not registered in REPOSITORY_ADAPTERS yet.

function withFixture(files: Record<string, string>, run: (context: AdapterContext) => void): void {
  const root = mkdtempSync(join(tmpdir(), "diffci-elixir-"));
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
    result = analyzeElixir(context);
  });
  return result;
}

describe("Elixir adapter (#590 step 1)", () => {
  test("stays unregistered in REPOSITORY_ADAPTERS", () => {
    assert.ok(!REPOSITORY_ADAPTERS.some(adapter => adapter.id === "elixir"));
  });

  test("detects a root Mix project and discovers lib sources and ExUnit tests", () => {
    const files = {
      "mix.exs": "defmodule App.MixProject do\nend\n",
      "lib/app.ex": "defmodule App do\nend\n",
      "lib/app/math.ex": "defmodule App.Math do\nend\n",
      "test/test_helper.exs": "ExUnit.start()\n",
      "test/app_test.exs": "defmodule AppTest do\nend\n",
      "test/app/math_test.exs": "defmodule App.MathTest do\nend\n",
      "test/support/factory.ex": "defmodule App.Factory do\nend\n",
      "deps/dep_a/mix.exs": "defmodule DepA.MixProject do\nend\n",
      "deps/dep_a/test/dep_a_test.exs": "defmodule DepATest do\nend\n",
      "_build/test/lib/app/ebin/app.app": "",
    };

    withFixture(files, context => {
      assert.equal(elixirAdapter.detect(context), true);
      const result = elixirAdapter.analyze(context);
      assert.equal(result.id, "elixir");
      assert.equal(result.version, "1");
      assert.deepEqual(result.testFiles, ["test/app/math_test.exs", "test/app_test.exs"]);
      assert.deepEqual(result.sourcePaths, [
        "lib/app.ex",
        "lib/app/math.ex",
        "test/app/math_test.exs",
        "test/app_test.exs",
      ]);
      assert.ok(
        result.blockers.some(blocker => /dependency analysis is not yet implemented/i.test(blocker)),
        result.blockers.join("; "),
      );
    });
  });

  test("records a blocker when a Mix project has no ExUnit test files", () => {
    const result = analyze({
      "mix.exs": "defmodule App.MixProject do\nend\n",
      "lib/app.ex": "defmodule App do\nend\n",
      "test/test_helper.exs": "ExUnit.start()\n",
    });

    assert.deepEqual(result.testFiles, []);
    assert.deepEqual(result.sourcePaths, ["lib/app.ex"]);
    assert.ok(
      result.blockers.some(blocker => /no test\/\*\*\/\*_test\.exs test files/i.test(blocker)),
      result.blockers.join("; "),
    );
  });

  test("records a clear blocker for a Mix project in a subdirectory beside another app", () => {
    const files = {
      "package.json": "{\"name\":\"web\"}\n",
      "src/index.ts": "export const ok = true;\n",
      "backend/mix.exs": "defmodule Backend.MixProject do\nend\n",
      "backend/lib/backend.ex": "defmodule Backend do\nend\n",
      "backend/test/backend_test.exs": "defmodule BackendTest do\nend\n",
    };

    withFixture(files, context => {
      assert.equal(elixirAdapter.detect(context), true);
      const result = elixirAdapter.analyze(context);
      assert.deepEqual(result.testFiles, []);
      assert.deepEqual(result.sourcePaths, []);
      assert.ok(
        result.blockers.some(blocker => blocker.includes("backend/mix.exs") && /outside the repository root/i.test(blocker)),
        result.blockers.join("; "),
      );
    });
  });

  test("does not detect unrelated repositories or mix.exs inside ignored directories", () => {
    withFixture(
      {
        "package.json": "{\"name\":\"web\"}\n",
        "src/index.ts": "export const ok = true;\n",
        "deps/other/mix.exs": "defmodule Other.MixProject do\nend\n",
        "_build/dev/mix.exs": "defmodule Build.MixProject do\nend\n",
      },
      context => {
        assert.equal(elixirAdapter.detect(context), false);
        const result = elixirAdapter.analyze(context);
        assert.deepEqual(result.sourcePaths, []);
        assert.deepEqual(result.testFiles, []);
        assert.ok(result.blockers.some(blocker => /no mix\.exs/i.test(blocker)));
      },
    );
  });
});
