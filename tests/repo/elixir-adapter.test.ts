// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import {
  analyzeElixir,
  elixirAdapter,
  mapElixirModules,
  parseElixirModules,
  stripElixirNonCode,
} from "../../src/repo/adapters/elixir.js";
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
      assert.equal(result.version, "2");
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

describe("Elixir defmodule mapping (#590 step 2)", () => {
  test("maps multiple top-level modules in one file", () => {
    const parsed = parseElixirModules(
      "lib/multi.ex",
      [
        "defmodule App.One do",
        "  def value, do: 1",
        "end",
        "",
        "defmodule App.Two do",
        "  def value, do: 2",
        "end",
      ].join("\n"),
    );

    assert.deepEqual(parsed.blockers, []);
    assert.deepEqual(parsed.modules, ["App.One", "App.Two"]);
  });

  test("resolves nested modules accurately across do:, fn, and nested blocks", () => {
    const parsed = parseElixirModules(
      "lib/outer.ex",
      [
        "defmodule Outer do",
        "  def single, do: :ok",
        "  def apply_fn(x) do",
        "    f = fn y -> y + 1 end",
        "    f.(x)",
        "  end",
        "  defmodule Inner do",
        "    defmodule Deep, do: :leaf",
        "    defmodule Sibling do",
        "    end",
        "  end",
        "end",
        "defmodule AfterOuter do",
        "end",
      ].join("\n"),
    );

    assert.deepEqual(parsed.blockers, []);
    assert.deepEqual(parsed.modules, [
      "Outer",
      "Outer.Inner",
      "Outer.Inner.Deep",
      "Outer.Inner.Sibling",
      "AfterOuter",
    ]);
  });

  test("ignores defmodule inside comments, strings, charlists, and @moduledoc heredocs", () => {
    const source = [
      "# defmodule Fake.Comment do end",
      "defmodule Real.App do",
      "  @moduledoc \"\"\"",
      "  Example:",
      "      defmodule Fake.ModuleDoc do",
      "      end",
      "  \"\"\"",
      "  @doc '''",
      "  defmodule Fake.DocSingle do end",
      "  '''",
      "  def sample_string, do: \"defmodule Fake.String do end\"",
      "  def sample_charlist, do: 'defmodule Fake.Charlist do end'",
      "end",
    ].join("\n");

    assert.ok(!stripElixirNonCode(source).includes("defmodule Fake."));
    const parsed = parseElixirModules("lib/real.ex", source);
    assert.deepEqual(parsed.blockers, []);
    assert.deepEqual(parsed.modules, ["Real.App"]);
  });

  test("records a blocker naming the file for unreadable or dynamic defmodule names", () => {
    const parsed = parseElixirModules(
      "lib/dynamic.ex",
      [
        "defmodule Outer do",
        "  defmodule unquote(name) do",
        "    def ok, do: true",
        "  end",
        "  defmodule Inner do",
        "  end",
        "end",
      ].join("\n"),
    );

    assert.deepEqual(parsed.modules, ["Outer", "Outer.Inner"]);
    assert.deepEqual(parsed.blockers, [
      "Elixir lib/dynamic.ex: dynamic or unreadable defmodule name requires full validation",
    ]);
  });

  test("keeps both files when the same module is defined in two files", () => {
    const files: Record<string, string> = {
      "lib/a.ex": "defmodule Shared.Mod do\nend\n",
      "lib/b.ex": "defmodule Shared.Mod do\nend\n",
      "test/shared_test.exs": "defmodule Shared.ModTest do\nend\n",
    };

    const mapped = mapElixirModules(Object.keys(files), file => files[file]!);
    assert.deepEqual(mapped.blockers, []);
    assert.deepEqual(mapped.modules, {
      "Shared.Mod": ["lib/a.ex", "lib/b.ex"],
      "Shared.ModTest": ["test/shared_test.exs"],
    });
  });

  test("maps test file modules and surfaces dynamic module blockers in analyzeElixir", () => {
    const result = analyze({
      "mix.exs": "defmodule App.MixProject do\nend\n",
      "lib/app.ex": "defmodule App do\nend\n",
      "test/app_test.exs": "defmodule AppTest do\n  defmodule unquote(helper) do\n  end\nend\n",
    });

    assert.ok(
      result.blockers.includes("Elixir test/app_test.exs: dynamic or unreadable defmodule name requires full validation"),
      result.blockers.join("; "),
    );
    assert.ok(
      result.blockers.includes("Elixir dependency analysis is not yet implemented; full validation required"),
      result.blockers.join("; "),
    );
  });

  test("handles character literals, sigils, and nested quotes in interpolation", () => {
    const parsed = parseElixirModules(
      "lib/syntax.ex",
      [
        "defmodule A do",
        "  def quote_char, do: ?\"",
        "  def hash_char do ?# end",
        "  def q(s), do: s =~ ~r/\"/",
        "  def s, do: ~s(it's)",
        "  def h, do: ~r/#/",
        "  def w, do: ~w(if do)",
        "  def interp(f), do: \"#{f(\"do\")}\"",
        "  def charlist_interp(f), do: '#{f('do')}'",
        "  defmodule Inner do",
        "  end",
        "end",
        "defmodule B do",
        "end",
      ].join("\n"),
    );

    assert.deepEqual(parsed.blockers, []);
    assert.deepEqual(parsed.modules, ["A", "A.Inner", "B"]);
  });

  test("ignores atoms (:do, :end) and suffixed names (end?, do!) when tracking nesting", () => {
    const parsed = parseElixirModules(
      "lib/atoms.ex",
      [
        "defmodule A do",
        "  def check(o) do",
        "    _ = Keyword.get(o, :end)",
        "    _ = Keyword.get(o, :do)",
        "    _ = end?(o)",
        "    _ = do!(o)",
        "  end",
        "  defmodule Inner do",
        "  end",
        "end",
        "defmodule B do",
        "end",
      ].join("\n"),
    );

    assert.deepEqual(parsed.blockers, []);
    assert.deepEqual(parsed.modules, ["A", "A.Inner", "B"]);
  });

  test("treats multiline defmodule with do: on the next line as single-line", () => {
    const parsed = parseElixirModules(
      "lib/multiline.ex",
      [
        "defmodule Tiny,",
        "  do: :ok",
        "",
        "defmodule After do",
        "end",
      ].join("\n"),
    );

    assert.deepEqual(parsed.blockers, []);
    assert.deepEqual(parsed.modules, ["Tiny", "After"]);
  });

  test("prefixes modules nested in a parenthesized do: body, and only those", () => {
    const parsed = parseElixirModules(
      "lib/inline.ex",
      [
        "defmodule O, do: (defmodule I, do: nil)",
        "defmodule P,",
        "  do: (",
        "    defmodule Q do",
        "      def f(x), do: (x)",
        "    end",
        "    defmodule R, do: (defmodule S, do: nil)",
        "    defmodule T, do: nil",
        "  )",
        "defmodule After do",
        "  defmodule Inner, do: (nil)",
        "  defmodule Last do",
        "  end",
        "end",
      ].join("\n"),
    );

    assert.deepEqual(parsed.blockers, []);
    assert.deepEqual(parsed.modules, [
      "O", "O.I", "P", "P.Q", "P.R", "P.R.S", "P.T", "After", "After.Inner", "After.Last",
    ]);
  });

  test("records a blocker for a module nested in an unparenthesized do:", () => {
    const parsed = parseElixirModules("lib/bare.ex", "defmodule O, do: defmodule I, do: nil\n");
    assert.deepEqual(parsed.blockers, [
      "Elixir lib/bare.ex: defmodule nested in an unparenthesized do: requires full validation",
    ]);
  });

  test("counts an end followed directly by !=", () => {
    const parsed = parseElixirModules(
      "lib/operator.ex",
      [
        "defmodule A do",
        "  def q(x) do",
        "    if x do 1 else 2 end!= 3",
        "  end",
        "  defmodule Inner do",
        "  end",
        "end",
        "defmodule B do",
        "end",
      ].join("\n"),
    );

    assert.deepEqual(parsed.blockers, []);
    assert.deepEqual(parsed.modules, ["A", "A.Inner", "B"]);
  });
});
