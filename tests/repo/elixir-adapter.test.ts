// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import {
  analyzeElixir,
  elixirAdapter,
  linkElixirDependencies,
  mapElixirModules,
  parseElixirFile,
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
      assert.equal(result.version, "3");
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

describe("Elixir dependency linking (#590 step 3)", () => {
  test("resolves alias forms and scopes aliases to their enclosing block", () => {
    const parsed = parseElixirFile(
      "lib/aliases.ex",
      [
        "defmodule App.Outer do",
        "  defmodule Inner do",
        "    def ping, do: :pong",
        "  end",
        "  defmodule User do",
        "    alias App.Alpha",
        "    alias App.Beta, as: B",
        "    alias App.Group.{Gamma, Delta}",
        "    alias __MODULE__.Sub",
        "    def run do",
        "      Alpha.go()",
        "      B.go()",
        "      Gamma.go()",
        "      Delta.go()",
        "      Sub.go()",
        "    end",
        "  end",
        "  defmodule Outside do",
        "    def check, do: B.other()",
        "  end",
        "end",
      ].join("\n"),
    );

    assert.deepEqual(parsed.blockers, []);
    assert.deepEqual(parsed.references, [
      "App.Alpha",
      "App.Beta",
      "App.Group.Delta",
      "App.Group.Gamma",
      "App.Outer.User.Sub",
      "B",
    ]);
  });

  test("links unaliased remote calls and struct references", () => {
    const files: Record<string, string> = {
      "lib/a/b.ex": "defmodule A.B do\n  defstruct [:x]\n  def run, do: :ok\nend\n",
      "lib/caller.ex": "defmodule Caller do\n  def go, do: {A.B.run(), %A.B{x: 1}}\nend\n",
    };
    const mapped = mapElixirModules(Object.keys(files), file => files[file]!);
    const linked = linkElixirDependencies(Object.keys(files), file => files[file]!, mapped.modules);

    assert.deepEqual(linked.blockers, []);
    assert.deepEqual(linked.edges, [
      { from: "lib/caller.ex", to: "lib/a/b.ex", kind: "import" },
    ]);
  });

  test("links to every file when the same module is defined in two files", () => {
    const files: Record<string, string> = {
      "lib/shared_a.ex": "defmodule Shared.Mod do\nend\n",
      "lib/shared_b.ex": "defmodule Shared.Mod do\nend\n",
      "test/shared_test.exs": "defmodule Shared.ModTest do\n  alias Shared.Mod\n  def t, do: Mod.run()\nend\n",
    };
    const mapped = mapElixirModules(Object.keys(files), file => files[file]!);
    const linked = linkElixirDependencies(Object.keys(files), file => files[file]!, mapped.modules);

    assert.deepEqual(linked.blockers, []);
    assert.deepEqual(linked.edges, [
      { from: "test/shared_test.exs", to: "lib/shared_a.ex", kind: "import" },
      { from: "test/shared_test.exs", to: "lib/shared_b.ex", kind: "import" },
    ]);
  });

  test("records a blocker for unresolved project modules but ignores stdlib and deps", () => {
    const files: Record<string, string> = {
      "lib/app.ex": "defmodule App do\n  use Ecto.Schema\n  def f(x), do: Enum.map(x, & &1)\n  def g, do: App.Missing.run()\nend\n",
    };
    const mapped = mapElixirModules(Object.keys(files), file => files[file]!);
    const linked = linkElixirDependencies(Object.keys(files), file => files[file]!, mapped.modules);

    assert.deepEqual(linked.edges, []);
    assert.deepEqual(linked.blockers, [
      "Elixir lib/app.ex: unresolved project module App.Missing requires full validation",
    ]);
  });

  test("records a blocker for dynamic module directives", () => {
    const files: Record<string, string> = {
      "lib/app.ex": "defmodule App do\n  use unquote(mod)\nend\n",
    };
    const mapped = mapElixirModules(Object.keys(files), file => files[file]!);
    const linked = linkElixirDependencies(Object.keys(files), file => files[file]!, mapped.modules);

    assert.deepEqual(linked.blockers, [
      "Elixir lib/app.ex: dynamic or unreadable module reference requires full validation",
    ]);
  });

  test("transitively reaches callers of a macro user when the macro module changes", () => {
    const files: Record<string, string> = {
      "lib/macros.ex": "defmodule App.Macros do\n  defmacro __using__(_), do: quote(do: :ok)\nend\n",
      "lib/user.ex": "defmodule App.User do\n  use App.Macros\nend\n",
      "test/caller_test.exs": "defmodule App.CallerTest do\n  alias App.User\n  def t, do: User.go()\nend\n",
    };
    const mapped = mapElixirModules(Object.keys(files), file => files[file]!);
    const linked = linkElixirDependencies(Object.keys(files), file => files[file]!, mapped.modules);

    assert.deepEqual(linked.blockers, []);
    const dependents = new Map<string, string[]>();
    for (const edge of linked.edges) {
      const list = dependents.get(edge.to) ?? [];
      list.push(edge.from);
      dependents.set(edge.to, list);
    }
    const reached = new Set<string>();
    const queue = ["lib/macros.ex"];
    while (queue.length) {
      const current = queue.shift()!;
      for (const next of dependents.get(current) ?? []) {
        if (!reached.has(next)) {
          reached.add(next);
          queue.push(next);
        }
      }
    }
    assert.deepEqual([...reached].sort(), ["lib/user.ex", "test/caller_test.exs"]);
  });

  test("analyzeElixir emits dependency edges while keeping the step 3 blocker", () => {
    const result = analyze({
      "mix.exs": "defmodule App.MixProject do\nend\n",
      "lib/app.ex": "defmodule App do\n  def hi, do: :ok\nend\n",
      "test/app_test.exs": "defmodule AppTest do\n  import App\n  def t, do: hi()\nend\n",
    });

    assert.deepEqual(result.edges, [
      { from: "test/app_test.exs", to: "lib/app.ex", kind: "import" },
    ]);
    assert.ok(
      result.blockers.includes("Elixir dependency analysis is not yet implemented; full validation required"),
      result.blockers.join("; "),
    );
  });

  test("links module calls inside string and lowercase sigil interpolation, not uppercase sigils", () => {
    const files: Record<string, string> = {
      "lib/t.ex": "defmodule App.T do\n  def run, do: :ok\nend\n",
      "lib/s.ex": "defmodule App.S do\n  def run, do: :ok\nend\n",
      "lib/caller.ex": [
        "defmodule App.Caller do",
        "  def a, do: \"x #{App.T.run()}\"",
        "  def b, do: ~s(x #{App.S.run()})",
        "  def c, do: ~S(x #{App.Missing.run()})",
        "end",
      ].join("\n"),
    };
    const mapped = mapElixirModules(Object.keys(files), file => files[file]!);
    const linked = linkElixirDependencies(Object.keys(files), file => files[file]!, mapped.modules);

    assert.deepEqual(linked.blockers, []);
    assert.deepEqual(linked.edges, [
      { from: "lib/caller.ex", to: "lib/s.ex", kind: "import" },
      { from: "lib/caller.ex", to: "lib/t.ex", kind: "import" },
    ]);
  });

  test("links remote calls prefixed with __MODULE__", () => {
    const files: Record<string, string> = {
      "lib/c.ex": "defmodule App.C do\n  def go, do: __MODULE__.Inner.run()\nend\n",
      "lib/c/inner.ex": "defmodule App.C.Inner do\n  def run, do: :ok\nend\n",
    };
    const mapped = mapElixirModules(Object.keys(files), file => files[file]!);
    const linked = linkElixirDependencies(Object.keys(files), file => files[file]!, mapped.modules);

    assert.deepEqual(linked.blockers, []);
    assert.deepEqual(linked.edges, [
      { from: "lib/c.ex", to: "lib/c/inner.ex", kind: "import" },
    ]);
  });

  test("ignores Mix.* stdlib modules while flagging missing Mix.Tasks.* modules", () => {
    const files: Record<string, string> = {
      "lib/mix/tasks/app/go.ex": [
        "defmodule Mix.Tasks.App.Go do",
        "  use Mix.Task",
        "  def run(_), do: Mix.shell().info(\"ok\")",
        "  def other, do: Mix.Tasks.App.Missing.run()",
        "end",
      ].join("\n"),
    };
    const mapped = mapElixirModules(Object.keys(files), file => files[file]!);
    const linked = linkElixirDependencies(Object.keys(files), file => files[file]!, mapped.modules);

    assert.deepEqual(linked.edges, []);
    assert.deepEqual(linked.blockers, [
      "Elixir lib/mix/tasks/app/go.ex: unresolved project module Mix.Tasks.App.Missing requires full validation",
    ]);
  });
});
