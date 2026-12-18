// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { directToolCall, discoverPythonChecks, narrowPythonChecks } from "../../src/planner/python-checks.js";

const reader = (files: Record<string, string>) => (path: string): string | undefined => files[path];
const workflow = (text: string, path = ".github/workflows/style.yml") => [{ path, text }];

// Shaped after langgenius/dify's style workflow and Makefile (2026-11-18).
const DIFY_WORKFLOW = `
jobs:
  python-style:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Sync
        run: uv sync --project api --dev
      - name: Contracts
        run: uv run --project api --dev python api/dev/lint_response_contracts.py --fail-on-mismatch
      - name: Type check
        run: make type-check-core
      - name: Agent checks
        run: make -C dify-agent check
  web-style:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: ./web
    steps:
      - run: vp run lint
`;
const DIFY_FILES = {
  Makefile: [
    ".PHONY: lint type-check-core",
    "lint:",
    "\t@uv run --project api --dev ruff format ./api",
    "\t@uv run --project api --dev ruff check --fix ./api",
    "",
    "type-check-core:",
    "\t@echo \"Running core type checks (pyrefly)...\"",
    "\t@./dev/pyrefly-check-local $(PATH_TO_CHECK)",
    "\t@echo \"done\"",
    "",
    "test:",
    "\t@uv run pytest",
  ].join("\n"),
  "dev/pyrefly-check-local": "#!/usr/bin/env bash\nset -e\nuv run --directory api --dev pyrefly check \"$@\"\n",
  "dify-agent/Makefile": "check: lint-imports\n\tuv run ruff check .\n",
};

describe("discoverPythonChecks", () => {
  it("reads dify's make targets and leaves everything else out", () => {
    const checks = discoverPythonChecks(workflow(DIFY_WORKFLOW), reader(DIFY_FILES));
    assert.deepEqual(checks.map((c) => [c.command, c.kind, c.pythonOnly, c.triggers]), [
      ["make type-check-core", "typecheck", true, ["Makefile", "dev/pyrefly-check-local"]],
      ["make -C dify-agent check", "lint", false, ["dify-agent/Makefile"]],
    ]);
    assert.ok(checks.every((c) => c.decision === "RUN" && c.reason === "run by CI workflow .github/workflows/style.yml"));
  });

  it("never runs a target whose recipe rewrites files", () => {
    const checks = discoverPythonChecks(workflow("jobs:\n  a:\n    steps:\n      - run: make lint\n"), reader(DIFY_FILES));
    assert.deepEqual(checks, []);
  });

  it("ignores targets that are not check-named or not defined", () => {
    const text = "jobs:\n  a:\n    steps:\n      - run: make test\n      - run: make check-missing\n";
    assert.deepEqual(discoverPythonChecks(workflow(text), reader(DIFY_FILES)), []);
  });

  it("reads direct tool calls behind the usual runners", () => {
    const text = [
      "jobs:",
      "  a:",
      "    steps:",
      "      - run: |",
      "          uv run --project api --dev ruff check ./api --output-format=github",
      "          poetry run mypy src",
      "          python -m pyright",
      "          ruff format --check .",
      "          uv run pyrefly check",
    ].join("\n");
    assert.deepEqual(discoverPythonChecks(workflow(text), reader({})).map((c) => [c.command, c.kind, c.pythonOnly]), [
      ["uv run --project api --dev ruff check ./api --output-format=github", "lint", true],
      ["poetry run mypy src", "typecheck", true],
      ["python -m pyright", "typecheck", true],
      ["ruff format --check .", "format", true],
      ["uv run pyrefly check", "typecheck", true],
    ]);
  });

  it("reads the uv directory option in Dify's agent check, directly and in its Make recipe", () => {
    const command = "uv --directory dify-agent run --project . pyrefly check";
    const text = `jobs:\n  agent:\n    steps:\n      - run: ${command}\n      - run: make check\n`;
    const checks = discoverPythonChecks(workflow(text), reader({ Makefile: `check:\n\t${command}\n` }));
    assert.deepEqual(checks.map((c) => [c.command, c.kind, c.pythonOnly]), [
      [command, "typecheck", true], ["make check", "typecheck", true],
    ]);
    for (const [path, decision] of [["dify-agent/main.py", "RUN"], ["dify-agent/uv.toml", "RUN"], ["web/main.ts", "SKIP"]] as const) {
      assert.deepEqual(narrowPythonChecks(checks, [{ path, status: "modified" }]).map((c) => c.decision), [decision, decision]);
    }
    const nested = text.replace("- run:", "- working-directory: api\n        run:");
    assert.deepEqual(discoverPythonChecks(workflow(nested), reader({})).map((c) => c.command), [`cd api && ${command}`]);
  });

  it("keeps a Make check unconditional when a Make variable supplies part of the uv invocation", () => {
    const files = { Makefile: "check:\n\tuv --directory api run $(CHECK) pyrefly check\n" };
    const checks = discoverPythonChecks(workflow("jobs:\n  a:\n    steps:\n      - run: make check\n"), reader(files));
    assert.equal(checks[0]?.pythonOnly, false);
    assert.equal(narrowPythonChecks(checks, [{ path: "web/main.ts", status: "modified" }])[0]?.decision, "RUN");
  });

  it("reads only supported uv globals with their operands before run", () => {
    const command = "uv --offline --project=./api --no-progress run --frozen ruff check .";
    assert.deepEqual(directToolCall(command), { command, kind: "lint" });
    for (const line of [
      "uv --directory run pyrefly check", "uv --project= run mypy", "uv --directory --offline run mypy",
      "uv --directory ../api run mypy", "uv --directory /api run mypy", "uv --unknown run mypy",
      "uv --offline --offline run mypy", "uv --project=a --project=b run mypy",
      "uv --group dev run mypy", "uv --offline sync", "uv --offline run unknown-check .",
      "uv --offline run ruff format .", "uv --offline run ruff check --fix .",
    ]) assert.equal(directToolCall(line), undefined, line);
  });

  it("leaves out calls that rewrite files, write output or need the shell", () => {
    for (const line of ["ruff check --fix .", "ruff format .", "mypy --install-types src", "mypy src --junit-xml out.xml", "mypy src | tee out", "mypy $SRC", "mypy \"src\""]) {
      assert.equal(directToolCall(line), undefined, line);
    }
  });

  it("adds nothing from blocks that change directory or environment, or from disabled jobs", () => {
    const text = [
      "jobs:",
      "  a:",
      "    steps:",
      "      - run: |",
      "          cd api",
      "          mypy .",
      "      - run: mypy ${{ inputs.path }}",
      "      - if: false",
      "        run: mypy src",
      "  b:",
      "    if: ${{ false }}",
      "    steps:",
      "      - run: mypy src",
    ].join("\n");
    assert.deepEqual(discoverPythonChecks(workflow(text), reader({})), []);
  });

  it("takes make through a step's working directory with -C and direct calls there with cd", () => {
    const text = "jobs:\n  a:\n    steps:\n      - working-directory: dify-agent\n        run: |\n          make check\n          mypy .\n";
    assert.deepEqual(discoverPythonChecks(workflow(text), reader(DIFY_FILES)).map((c) => c.command),
      ["make -C dify-agent check", "cd dify-agent && mypy ."]);
  });

  // Shaped after skyflo-ai/skyflo's CI workflow, mcp job (2026-12-18).
  const SKYFLO_WORKFLOW = `
jobs:
  engine:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Lint
        working-directory: engine
        run: hatch run lint
  mcp:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: astral-sh/setup-uv@v7
        with:
          python-version: "3.11"
      - name: Verify lockfile is up-to-date
        working-directory: mcp
        run: uv lock --check
      - name: Install dependencies
        working-directory: mcp
        run: uv sync --frozen --extra dev
      - name: Lint
        working-directory: mcp
        run: |
          uv run ruff check .
          uv run ruff format --check .
      - name: Type check
        working-directory: mcp
        run: uv run mypy main.py config/ utils/
      - name: Tests
        working-directory: mcp
        run: uv run pytest tests
`;

  it("carries a step's working directory into direct calls, as in skyflo's mcp job", () => {
    const checks = discoverPythonChecks(workflow(SKYFLO_WORKFLOW, ".github/workflows/ci.yml"), reader({}));
    assert.deepEqual(checks.map((c) => [c.command, c.kind, c.pythonOnly]), [
      ["cd mcp && uv run ruff check .", "lint", true],
      ["cd mcp && uv run ruff format --check .", "format", true],
      ["cd mcp && uv run mypy main.py config/ utils/", "typecheck", true],
    ]);
    assert.ok(checks.every((c) => c.id === c.command && c.reason === "run by CI workflow .github/workflows/ci.yml"));
    for (const [path, decision] of [["mcp/main.py", "RUN"], ["mcp/pyproject.toml", "RUN"], ["ui/app/page.tsx", "SKIP"]] as const) {
      assert.deepEqual(new Set(narrowPythonChecks(checks, [{ path, status: "modified" }]).map((c) => c.decision)), new Set([decision]));
    }
  });

  it("takes the working directory from job and workflow defaults, normalized", () => {
    for (const [defaults, dir] of [["./mcp/", "mcp"], ["services\\\\api", "services/api"], ["api.v2/src", "api.v2/src"]]) {
      const job = `jobs:\n  a:\n    defaults:\n      run:\n        working-directory: '${defaults}'\n    steps:\n      - run: mypy .\n`;
      assert.deepEqual(discoverPythonChecks(workflow(job), reader({})).map((c) => c.command), [`cd ${dir} && mypy .`]);
      const top = `defaults:\n  run:\n    working-directory: '${defaults}'\njobs:\n  a:\n    steps:\n      - run: mypy .\n`;
      assert.deepEqual(discoverPythonChecks(workflow(top), reader({})).map((c) => c.command), [`cd ${dir} && mypy .`]);
    }
    // The step's own directory wins over the job default, and `.` is the root.
    const both = "jobs:\n  a:\n    defaults:\n      run:\n        working-directory: api\n    steps:\n      - working-directory: .\n        run: mypy .\n";
    assert.deepEqual(discoverPythonChecks(workflow(both), reader({})).map((c) => c.command), ["mypy ."]);
  });

  it("keeps the same call in different working directories apart", () => {
    const text = "jobs:\n  a:\n    steps:\n      - working-directory: api\n        run: uv run mypy .\n      - working-directory: sdk\n        run: uv run mypy .\n      - run: uv run mypy .\n";
    assert.deepEqual(discoverPythonChecks(workflow(text), reader({})).map((c) => c.command),
      ["cd api && uv run mypy .", "cd sdk && uv run mypy .", "uv run mypy ."]);
  });

  it("adds nothing for a working directory that is not a plain relative path", () => {
    for (const dir of ["../api", "/abs/api", "api/../web", ".hidden", "api/.venv", "my dir", "api;rm", "${{ matrix.dir }}", "a&b", "$HOME/api", "'%CD%'"]) {
      const text = `jobs:\n  a:\n    steps:\n      - working-directory: "${dir}"\n        run: mypy .\n`;
      assert.deepEqual(discoverPythonChecks(workflow(text), reader({})), [], dir);
    }
    const listed = "jobs:\n  a:\n    steps:\n      - working-directory: [api]\n        run: mypy .\n";
    assert.deepEqual(discoverPythonChecks(workflow(listed), reader({})), []);
  });

  it("still adds nothing in a working directory when the call or block is not read", () => {
    for (const run of ["uv run ruff check --fix .", "mypy . > out.txt", "cd src\\n          mypy .", "export X=1\\n          mypy .", "hatch run lint", "uv run pytest tests"]) {
      const text = `jobs:\n  a:\n    steps:\n      - working-directory: api\n        run: |\n          ${run}\n`;
      assert.deepEqual(discoverPythonChecks(workflow(text), reader({})), [], run);
    }
  });

  it("does not read a script that also calls a JavaScript tool as Python-only", () => {
    const files = { Makefile: "typecheck:\n\t./scripts/types.sh\n", "scripts/types.sh": "mypy src\nnpx tsc --noEmit\n" };
    const [check] = discoverPythonChecks(workflow("jobs:\n  a:\n    steps:\n      - run: make typecheck\n"), reader(files));
    assert.equal(check?.pythonOnly, false);
  });

  it("keeps the original command when a literal sub-make runs a Python check", () => {
    const files = { Makefile: "check:\n\t$(MAKE) mypy\nmypy:\n\tmypy src\n" };
    const [check] = discoverPythonChecks(workflow("jobs:\n  a:\n    steps:\n      - run: make check\n"), reader(files));
    assert.equal(check?.command, "make check");
    assert.equal(check?.pythonOnly, true);
    assert.equal(narrowPythonChecks([check!], [{ path: "web/page.tsx", status: "modified" }])[0]!.decision, "SKIP");
  });

  it("returns nothing for a workflow that does not parse", () => {
    assert.deepEqual(discoverPythonChecks(workflow("jobs: [unclosed"), reader({})), []);
  });
});

describe("literal sub-makes", () => {
  // langgenius/dify's style.yml calls make -C dify-agent check. Its root Makefile uses
  // @$(MAKE) api-contract-lint. Combine those two shapes in a synthetic Python-only chain.
  const text = "jobs:\n  style:\n    steps:\n      - run: make -C dify-agent check\n";
  const entry = "check:\n\t@$(MAKE) api-contract-lint\n";
  const leaf = "api-contract-lint:\n\tmypy src\n";
  const discover = (source: string, files: Record<string, string> = {}, yaml = text) =>
    discoverPythonChecks(workflow(yaml), reader({ "dify-agent/Makefile": source, ...files }));

  it("follows branches, reuses a child and keeps nested script triggers relative to the Makefile", () => {
    const makefile = ".PHONY: check api-contract-lint types\n" + entry + "\t$(MAKE) types\n"
      + "api-contract-lint:\n\truff format --isolated --check .\n\t$(MAKE) types\ntypes:\n\t./scripts/types.sh\n";
    const files = { "dify-agent/scripts/types.sh": "#!/bin/sh\nset -e\nmypy --config-file= src\n" };
    for (const yaml of [text, text.replace("run: make -C dify-agent check", "working-directory: ./dify-agent\n        run: make check")]) {
      const checks = discover(makefile, files, yaml);
      assert.deepEqual(checks.map((c) => [c.command, c.pythonOnly]), [["make -C dify-agent check", true]]);
      const decision = (path: string) => narrowPythonChecks(checks, [{ path, status: "modified" }])[0]!.decision;
      for (const path of ["dify-agent/Makefile", "dify-agent/makefile", "dify-agent/GNUmakefile",
        "dify-agent/scripts/types.sh", "api/file.py", "api/pyproject.toml", ".github/workflows/style.yml"]) {
        assert.equal(decision(path), "RUN", path);
      }
      for (const path of ["README.md", "web/Makefile", "web/scripts/types.sh"]) assert.equal(decision(path), "SKIP", path);
      assert.equal(decision("dify-agent/.gitignore"), "RUN");
      assert.equal(narrowPythonChecks(checks, [{ path: "README.md", status: "modified" }], () => false)[0]!.decision, "RUN");
    }
  });

  it("tracks explicit inputs without a Python extension in recipes and scripts", () => {
    const checks = discover(entry + "api-contract-lint:\n\tmypy --config-file= bin/tool\n\t./scripts/types.sh\n",
      { "dify-agent/scripts/types.sh": "ruff check --isolated ./bin/helper\n" });
    const decision = (path: string) => narrowPythonChecks(checks, [{ path, status: "modified" }])[0]?.decision;
    assert.equal(decision("dify-agent/bin/tool"), "RUN");
    assert.equal(decision("dify-agent/bin/helper"), "RUN");
    assert.equal(decision("web/bin/tool"), "SKIP");
  });

  it("leaves unresolved or potentially writing chains to CI, even with another safe command", () => {
    for (const line of ["ruff check --fix .", "ruff format .", "mypy --junit-xml out.xml src", "ruff check -oout .",
      "npm test", "echo ok && npm test", "mypy $(ARGS) src", "mypy src > log", "$(MAKE) check", "$(MAKE) missing",
      "ruff check .", "pdm run mypy src", "uv run --directory ../web mypy src",
      "$(MAKE) -C web types", "$(MAKE) types X=y", "$(MAKE) types other", "$(MAKE) $(TARGET)", "$(MAKE) types && node x"]) {
      assert.deepEqual(discover(entry + leaf + "\t" + line + "\ntypes:\n\tmypy src\n"), [], line);
    }
    for (const body of ["mypy src\nnpm test", "ruff check --fix .", "echo mypy", "mypy src\n$(MAKE) check"]) {
      assert.deepEqual(discover(entry + leaf + "\t./types.sh\n", { "dify-agent/types.sh": body }), [], body);
    }
  });

  it("requires a single unambiguous rule per target in the selected file and a plain workflow context", () => {
    for (const source of [entry, entry + leaf + leaf, "MAKE = other\n" + entry + leaf, "include other.mk\n" + entry + leaf,
      entry + "ifdef TOOL\n" + leaf + "endif\n", entry + "api-contract-lint: build\n\tmypy src\n",
      "check: build\n\t$(MAKE) api-contract-lint\n" + leaf, entry + "api-contract-lint: ; mypy src\n",
      entry + leaf + "Makefile:\n\techo changed\n", entry + leaf + "\t# $(shell other)\n"]) {
      assert.deepEqual(discover(source), [], source);
    }
    assert.deepEqual(discover("check:\n\tmypy src\n" + entry + leaf), []);
    assert.deepEqual(discover(leaf, { "dify-agent/GNUmakefile": entry }), []);
    assert.deepEqual(discover(entry + leaf, { "mypy.ini": "[mypy]\nhtml_report = out\n" }), []);
    assert.deepEqual(discover(entry + leaf, {}, text.replace("steps:", "env: { MAKEFLAGS: -B }\n    steps:")), []);
    assert.deepEqual(discover(entry + leaf, {}, text.replace("- run:", "- uses: actions/checkout@v4\n        with: { ref: other }\n      - run:")), []);
    assert.deepEqual(discover(entry + leaf, {}, text.replace("run: make", "run: |\n          MAKEFLAGS=-B\n          make")), []);
    for (const command of ["@make api-contract-lint", "${MAKE} api-contract-lint", "$(MAKE) -f other.mk check"]) {
      assert.deepEqual(discover("check:\n\t" + command + "\n" + leaf), []);
    }
  });

  it("bounds both call depth and fan-out", () => {
    const chain = (depth: number, repeat = 1) => Array.from({ length: depth }, (_, i) =>
      (i ? "t" + i : "check") + ":\n" + ("\t$(MAKE) t" + (i + 1) + "\n").repeat(repeat)).join("") + "t" + depth + ":\n\tmypy src\n";
    assert.equal(discover(chain(8))[0]?.pythonOnly, true);
    assert.deepEqual(discover(chain(9)), []);
    assert.deepEqual(discover(chain(8, 2)), []);
  });
});

describe("narrowPythonChecks", () => {
  const checks = discoverPythonChecks(workflow(DIFY_WORKFLOW), reader(DIFY_FILES));

  it("treats uv.toml as Python configuration for plain uv run and other Python checks", () => {
    const text = "jobs:\n  a:\n    steps:\n      - run: uv run mypy\n      - run: python -m pyright\n";
    const direct = discoverPythonChecks(workflow(text), reader({}));
    for (const [path, decision] of [["uv.toml", "RUN"], ["api/uv.toml", "RUN"], ["api/uv.toml.bak", "SKIP"]] as const) {
      assert.deepEqual(narrowPythonChecks(direct, [{ path, status: "modified" }]).map((c) => [c.command, c.decision]), [
        ["uv run mypy", decision], ["python -m pyright", decision],
      ], path);
    }
  });

  it("skips a Python-only check when only web files changed, and runs the rest", () => {
    const narrowed = narrowPythonChecks(checks, [{ path: "web/app/page.tsx", status: "modified" }]);
    assert.deepEqual(narrowed.map((c) => [c.command, c.decision]), [["make type-check-core", "SKIP"], ["make -C dify-agent check", "RUN"]]);
    assert.match(narrowed[0]!.reason, /no changed Python file/);
    assert.match(narrowed[1]!.reason, /not read as Python-only/);
  });

  it("runs a Python-only check for a Python file, Python configuration or one of its triggers", () => {
    for (const path of ["api/services/app.py", "api/pyproject.toml", "uv.lock", "api/requirements-dev.txt", "dev/pyrefly-check-local", "Makefile", ".github/workflows/style.yml"]) {
      assert.equal(narrowPythonChecks(checks, [{ path, status: "modified" }])[0]!.decision, "RUN", path);
    }
  });
});

describe("tox and nox workflow checks", () => {
  // mykrok/mykrok's CI selects lint,type in tox.ini. googleads/google-ads-mcp's CI calls
  // nox -s lint with venv_backend="none". The fixtures use preinstalled, read-only tools.
  const tox = [
    "[tox]", "envlist = lint,type", "[testenv]", "skip_install = true",
    "allowlist_externals =", "    ruff", "    mypy",
    "[testenv:lint]", "commands = ruff check --no-fix --no-fix-only --isolated .",
    "[testenv:type]", "commands = mypy --config-file= src",
  ].join("\n");
  const nox = [
    "import nox", '@nox.session(venv_backend="none")', "def lint(session: nox.Session) -> None:",
    '    session.run("ruff", "format", "--check", "--isolated", ".")',
    "@nox.session(python=False)", "def types(session):", "    session.run('mypy', '--config-file=', 'src')",
  ].join("\n");
  const files = { "tox.ini": tox, "noxfile.py": nox };
  const run = (line: string, config: Record<string, string> = files) =>
    discoverPythonChecks(workflow("jobs:\n  checks:\n    steps:\n      - run: " + line), reader(config));

  const afterSetup = (steps: string[], command = "nox -s lint", configs = files,
    inputs: Record<string, string | null> = {}, runner = "ubuntu-latest") => {
    const text = ["jobs:", "  checks:", "    runs-on: " + runner, "    steps:",
      ...[...steps, "- run: " + command].map((step) => "      " + step)].join("\n");
    return discoverPythonChecks(workflow(text), reader(configs), reader(configs), (path) => inputs[path]).map((c) => c.command);
  };
  const checkout = "- uses: actions/checkout@v4";
  const setupPython = ["- uses: actions/setup-python@v5", "  with:", "    python-version: '3.12'"];
  const mykrok = [checkout, ...setupPython, "- run: pip install tox tox-uv"];
  const google = ["- uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
    "- uses: actions/setup-python@a26af69be951a213d495a4c3e4e4022e16d87065", "  with:", "    python-version: '3.13'",
    "- run: |", "    python -m pip install --upgrade pip", "    pip install black nox"];

  it("plans the named session after the mykrok and Google setup sequences", () => {
    assert.deepEqual(afterSetup(mykrok, "tox -e lint,type"), ["tox -e lint,type"]);
    assert.deepEqual(afterSetup(google), ["nox -s lint"]);
    assert.deepEqual(afterSetup(mykrok, "tox -e lint,type", { ...files, "tox.ini": tox.replace("skip_install = true", "deps = .[devel]") }), []);
    assert.deepEqual(afterSetup(google, "nox -s lint", { ...files, "noxfile.py": nox.replace(/    session\.run\(.+/, "    run_formatter(session)") }), []);
  });

  it("accepts literal checkout, interpreter, uv and installer forms", () => {
    for (const steps of [
      ["- uses: actions/checkout@v4.2.2", "  with:", "    fetch-depth: 0", "    persist-credentials: 'false'", "    ref: ''"],
      [checkout, ...setupPython, "    cache: pip", "- run: python -m pip install ruff mypy"],
      [checkout, "- uses: astral-sh/setup-uv@d4b2f3b6ecc6e67c4457f6d3e41ec42d3d0fcb86", "  with:", "    version: '0.12.22'", "    enable-cache: false", "- run: uv tool install nox"],
      [checkout, "- run: uv pip install --system mypy ruff"],
      [checkout, "- run: pip install --upgrade pip", "- run: pip install nox"],
      [checkout, "- run: |", "    # Tools for the lint session", "    pip install nox", "    #pip install ruff"],
    ]) assert.deepEqual(afterSetup(steps), ["nox -s lint"], steps.join("\n"));
    assert.deepEqual(afterSetup([checkout, "- run: |", "    # only a comment"]), []);
    assert.deepEqual(afterSetup([checkout, "- run: |", "    pip install nox # tools"]), []);
  });

  it("keeps changed sources, unknown setup and mixed run blocks with CI", () => {
    for (const steps of [
      ["- uses: actions/checkout@v4.2.2", "  with:", "    ref: main"],
      [checkout, "  with:", "    path: other"], [checkout, "  with:", "    repository: other/project"],
      [checkout, "  with:", "    sparse-checkout: src"], [checkout, "  with:", "    fetch-depth: -1"],
      ["- uses: actions/setup-python@main"], ["- uses: tools/setup-python@v5"],
      ["- uses: actions/setup-python@v5", "  with:", "    python-version-file: .python-version"],
      [...setupPython, "    architecture: arm64"], [...setupPython, "  if: github.ref"],
      ["- uses: actions/setup-python@v5", "  with:", "    python-version: '${{ matrix.python }}'"],
      ["- uses: astral-sh/setup-uv@v5", "  with:", "    version: latest"],
      ["- run: pip install -r requirements.txt"], ["- run: pip install -e ."], ["- run: pip install nox[uv]"],
      ["- run: pip install nox unknown"], ["- run: uv tool install nox ruff"], ["- run: uv pip install ruff"],
      ["- run: pip install --upgrade nox"], ["- run: pip install ruff && pip install mypy"],
      ["- run: pip install nox", "  working-directory: other"], ["- run: pip install nox", "  shell: custom"],
      ["- run: pip install nox", "  env: {MODE: custom}"], ["- run: pip install nox", "  continue-on-error: true"],
      ["- run: |", "    pip install nox", "    prepare"], ["- run: pip install nox", "- uses: elsewhere/setup@v1"],
      ["- run: prepare", ...google],
    ]) assert.deepEqual(afterSetup([checkout, ...steps]), [], steps.join("\n"));
    assert.deepEqual(afterSetup([...setupPython, "- run: pip install nox"]), []);
    for (const runner of ["self-hosted", "'${{ inputs.runner }}'", "[self-hosted, linux]"]) {
      assert.deepEqual(afterSetup(google, "nox -s lint", files, {}, runner), []);
    }
    assert.deepEqual(afterSetup(["- run: prepare", ...google, "- run: nox -s lint"], "uv run mypy src"), ["uv run mypy src"]);
  });

  it("requires evidence about local installer inputs", () => {
    for (const name of ["nox", "pip.py"]) assert.deepEqual(afterSetup(google, "nox -s lint", files, { [name]: null }), []);
    const uv = [checkout, "- run: uv pip install --system nox"];
    assert.deepEqual(afterSetup(uv, "nox -s lint", files, { "uv.toml": "# local comment\n" }), ["nox -s lint"]);
    assert.deepEqual(afterSetup(uv, "nox -s lint", files, { "uv.toml": "offline = true" }), []);
    assert.deepEqual(afterSetup(uv, "nox -s lint", files, { "pyproject.toml": null }), []);
    for (const project of [
      '[project]\nname = "sample"\ndescription = "Linted with uv, ruff and nox"\ndependencies = ["uv>=0.5"]\n',
      '[project]\nname = "uv-plugin"\nkeywords = ["uv", "tox"]\n\n[tool.ruff]\nline-length = 100\n',
    ]) assert.deepEqual(afterSetup(uv, "nox -s lint", files, { "pyproject.toml": project }), ["nox -s lint"], project);
    for (const project of [
      "[tool.uv]\nindex-url = 'x'\n", "[ tool . uv . pip ]\nonly-binary = [':all:']\n", "[[tool.uv.index]]\nurl = 'x'\n",
      "[tool]\nuv = { index-url = 'x' }\n", "[tool]\nuv.index-url = 'x'\n", "tool.uv.index-url = 'x'\n",
      "tool . 'uv' . index-url = 'x'\n", "tool = { uv = { index-url = 'x' } }\n", 'tool = { ruff = {}, "uv" = {} }\n',
      "[tool]\nu\\u0076 = {}\n",
    ]) assert.deepEqual(afterSetup(uv, "nox -s lint", files, { "pyproject.toml": project }), [], project);
    const steps = "jobs:\n  checks:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: pip install nox\n      - run: nox -s lint";
    assert.deepEqual(discoverPythonChecks(workflow(steps), reader(files)), []);
  });

  it("preserves existing checkout-only pins without extending them to new setup sequences", () => {
    const unverified = "- uses: actions/checkout@" + "a".repeat(40);
    assert.deepEqual(afterSetup([unverified]), ["nox -s lint"]);
    assert.deepEqual(afterSetup([unverified, ...setupPython]), []);
    assert.deepEqual(afterSetup(["- run: pip install nox", unverified]), []);
    assert.deepEqual(afterSetup([checkout, ...setupPython, "- run: nox -s lint"], "tox -e lint,type"), ["nox -s lint", "tox -e lint,type"]);
  });

  it("keeps the regular workflow's session when a linked workflow declares the same command", () => {
    for (const command of ["tox -e lint,type", "nox -s lint"]) {
      const text = `jobs:\n  checks:\n    steps:\n      - run: ${command}\n      - run: uv run mypy src`;
      const linked = { path: ".github/workflows/alias.yml", text, canDeclareSessions: false };
      const regular = { path: ".github/workflows/checks.yml", text };
      for (const workflows of [[linked, regular], [regular, linked]]) {
        const checks = discoverPythonChecks(workflows, reader(files));
        assert.deepEqual(checks.filter((c) => c.command === command).map((c) => c.script), [regular.path]);
        assert.deepEqual(checks.filter((c) => c.command === "uv run mypy src").map((c) => c.script), [workflows[0]!.path]);
      }
      const linkedOnly = discoverPythonChecks([linked], reader(files), () => assert.fail("linked workflow requested a session config"));
      assert.deepEqual(linkedOnly.map((c) => c.command), ["uv run mypy src"]);
    }
  });

  it("preserves each explicit selector and classifies the commands it actually selects", () => {
    for (const [command, kind] of [
      ["tox -e lint", "lint"], ["tox -e type", "typecheck"], ["tox -e type,lint", "script"],
      ["nox -s lint", "format"], ["nox -s types", "typecheck"], ["nox -s types lint", "script"],
    ] as const) {
      const checks = run(command);
      assert.deepEqual(checks.map((c) => [c.command, c.kind, c.pythonOnly]), [[command, kind, true]]);
      for (const [path, decision] of [
        ["src/app.py", "RUN"], ["uv.toml", "RUN"], [command.startsWith("tox") ? "tox.ini" : "noxfile.py", "RUN"],
        ["src/.gitignore", "RUN"], [".github/workflows/check.yml", "RUN"], ["README.md", "SKIP"],
      ] as const) {
        assert.equal(narrowPythonChecks(checks, [{ path, status: "modified" }], () => true)[0]?.decision, decision, path);
      }
    }
  });

  it("accounts for runner configuration when narrowing", () => {
    const [check] = run("nox -s lint", { "noxfile.py": nox.replace('"--isolated", ', "") });
    assert.equal(check?.pythonOnly, false);
    assert.equal(narrowPythonChecks([check!], [{ path: "docs/guide.txt", status: "modified" }])[0]?.decision, "RUN");
    assert.deepEqual(run("tox -e type", { "tox.ini": tox.replace("mypy --config-file= src", "mypy src") }), []);
    assert.deepEqual(run("tox -e lint", { "tox.ini": tox.replace(" --no-fix-only", "") }), []);
    const isolated = run("tox -e lint");
    const changes = [{ path: "input.txt", status: "modified" as const }];
    assert.equal(narrowPythonChecks(isolated, changes)[0]?.decision, "RUN");
    assert.equal(narrowPythonChecks(isolated, changes, () => false)[0]?.decision, "RUN");
  });

  it("requires the entire selection, explicit names and the root execution context", () => {
    for (const line of ["tox", "tox -e lint,missing", "tox -e lint,lint", "tox -e lint -- --fix",
      "nox", "nox -s missing lint", "nox -s lint lint", "nox -s lint --extra", "nox -s ${{ matrix.session }}"]) {
      assert.deepEqual(run(line), [], line);
    }
    for (const field of ["working-directory: subdir", "shell: custom", "if: github.ref", "env: {MODE: alternate}", "continue-on-error: true"]) {
      assert.deepEqual(discoverPythonChecks(workflow("jobs:\n  a:\n    steps:\n      - " + field + "\n        run: tox -e type"), reader(files)), []);
    }
    for (const text of [
      "env: {MODE: alternate}\njobs:\n  a:\n    steps:\n      - run: nox -s lint",
      "jobs:\n  a:\n    defaults:\n      run:\n        shell: custom\n    steps:\n      - run: nox -s lint",
      "jobs:\n  a:\n    env: {MODE: local}\n    steps:\n      - run: tox -e lint",
      "jobs:\n  a:\n    steps:\n      - run: |\n          prepare\n          tox -e lint",
      "jobs:\n  a:\n    steps:\n      - run: \"\u00a0nox -s lint\"",
      "jobs:\n  a:\n    steps:\n      - run: echo MODE=local >> $GITHUB_ENV\n      - run: tox -e lint",
      "jobs:\n  a:\n    steps:\n      - run: prepare_config\n      - run: nox -s lint",
      "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n        with: {path: alternate}\n      - run: tox -e lint",
      "jobs:\n  a:\n    steps:\n      - run: |\n          # ${{ inputs.detail }}\n          nox -s lint",
    ]) assert.deepEqual(discoverPythonChecks(workflow(text), reader(files)), []);
    const checkout = "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n      - run: tox -e type\n      - run: nox -s lint";
    assert.deepEqual(discoverPythonChecks(workflow(checkout), reader(files)).map((c) => c.command), ["tox -e type", "nox -s lint"]);
    for (const dir of [".", "./", ".\\", "\\.", "", "sub/.."]) {
      const text = `defaults:\n  run:\n    working-directory: '${dir}'\njobs:\n  a:\n    steps:\n      - run: nox -s lint`;
      assert.equal(discoverPythonChecks(workflow(text), reader(files)).length, dir === "." || dir === "./" ? 1 : 0, dir);
    }
  });

  it("declines ambiguous tox configurations, hooks and mixed commands", () => {
    for (const config of [
      tox.replace("skip_install = true", "skip_install = false"), tox.replace("skip_install = true", "deps = mypy"),
      tox.replace("[testenv:type]", "[testenv:type]\ncommands_pre = prepare"),
      tox.replace("[testenv:type]", "[testenv:type]\ncommands_post = finish"),
      tox.replace("[testenv:type]", "[testenv:type]\nchangedir = src"),
      tox.replace("[testenv:type]", "[testenv:type]\nsetenv = MODE=local"),
      tox.replace("envlist =", "requires = plugin\nenvlist ="), tox.replace("mypy --config-file= src", "mypy {posargs:src}"),
      tox.replace("    mypy", "    *"), tox + "\n[testenv:lint]\ncommands = ruff format .",
      tox + "\n    ruff format .", tox.replace("src", "../other"), tox.replace("src", "result.txt"),
    ]) assert.deepEqual(run("tox -e lint,type", { "tox.ini": config }), [], config);
    for (const plugin of ["toxfile.py", "☣.py"]) assert.deepEqual(run("tox -e type", { ...files, [plugin]: "" }), []);
    assert.deepEqual(run("tox -e type", {}), []);
  });

  it("keeps Make script reads independent of session configuration checks", () => {
    const text = "jobs:\n  a:\n    steps:\n      - run: tox -e type\n      - run: make check";
    const repo = { ...files, Makefile: "check:\n\t./toxfile.py\n", "toxfile.py": "#!/usr/bin/env python3\nimport mypy\n" };
    const checks = discoverPythonChecks(workflow(text), reader(repo), reader({ ...files, "toxfile.py": "" }));
    assert.deepEqual(checks.map((c) => [c.command, c.pythonOnly, c.triggers]), [["make check", true, ["Makefile", "toxfile.py"]]]);
    assert.equal(narrowPythonChecks(checks, [{ path: "README.md", status: "modified" }])[0]?.decision, "SKIP");
  });

  it("reads only literal Nox declarations and calls, including the rest of the module", () => {
    const call = '    session.run("ruff", "format", "--check", "--isolated", ".")';
    for (const config of [
      nox.replace('venv_backend="none"', ""), nox.replace(call, call + '\n    session.run("ruff", "format", ".")'),
      nox.replace(call, '    session.install("ruff")\n' + call), nox.replace(call, '    session.chdir("src")\n' + call),
      nox.replace(call, '    session.notify("types")\n' + call), nox.replace(call, '    session.run("ruff", "format --check")'),
      nox.replace(call, '    session.run("ruff", *session.posargs)'), nox.replace("def types(session):", "def lint(session):"),
      nox + "\nconfigure_sessions()", "# coding: latin-1\n" + nox, "# /// script\n# dependencies = ['ruff']\n# ///\n" + nox,
    ]) assert.deepEqual(run("nox -s lint", { "noxfile.py": config }), [], config);
    assert.deepEqual(run("nox -s lint", {}), []);
  });
});

describe("pre-commit workflow checks", () => {
  // Shaped after UKGovernmentBEIS/inspect_k8s_sandbox's pre-commit workflow and configuration (2026-12-18).
  const INSPECT_WORKFLOW = `
jobs:
  pre-commit:
    runs-on: ubuntu-latest
    steps:
    - uses: actions/checkout@v4
      with:
        persist-credentials: false
    - uses: actions/setup-python@v5.1.0
      with:
        python-version: "3.11"
    - name: Set skips
      run: echo "SKIP=ruff,ruff-format" >> $GITHUB_ENV
    - uses: pre-commit/action@v3.0.1
`;
  const INSPECT_CONFIG = `repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    rev: v0.9.6
    hooks:
      - id: ruff
        args: [--fix]
      - id: ruff-format
  - repo: https://github.com/pre-commit/pre-commit-hooks
    rev: v4.6.0
    hooks:
      - id: check-added-large-files
      - id: check-json
        exclude: 'devcontainer.json'
      - id: check-yaml
        exclude: .*/templates/
      - id: debug-statements
      - id: detect-private-key
      - id: end-of-file-fixer
        exclude: .*/agent-env/README.md
      - id: trailing-whitespace
  - repo: https://github.com/norwoodj/helm-docs
    rev: v1.14.2
    hooks:
      - id: helm-docs-built
        args:
          - --chart-search-root=src/k8s_sandbox/resources/helm/agent-env
`;
  const READ_ONLY_HOOKS = ["check-added-large-files", "check-json", "check-yaml", "debug-statements", "detect-private-key"];
  const discover = (text: string, config = INSPECT_CONFIG, setup?: Record<string, string | null>) =>
    discoverPythonChecks(workflow(text, ".github/workflows/pre-commit.yml"), reader({ ".pre-commit-config.yaml": config }), undefined,
      setup && ((path) => setup[path]));
  const withoutSkips = INSPECT_WORKFLOW.replace(/    - name: Set skips\n.*\n/, "");

  it("adds nothing after inspect_k8s_sandbox's SKIP step, which changes which hooks run", () => {
    assert.deepEqual(discover(INSPECT_WORKFLOW), []);
  });

  it("plans each read-only hook on its own and never the fixers, formatters or unknown hooks", () => {
    const checks = discover(withoutSkips);
    assert.deepEqual(checks.map((c) => c.command), READ_ONLY_HOOKS.map((id) => `pre-commit run ${id} --all-files`));
    assert.ok(checks.every((c) => c.kind === "lint" && c.decision === "RUN" && !c.pythonOnly && c.reason.includes("pre-commit hook")));
  });

  it("reads the run forms and the action's default arguments", () => {
    const steps = "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n      - ";
    for (const step of ["run: pre-commit run --all-files", "run: pre-commit run -a --show-diff-on-failure --color=always",
      "run: uvx pre-commit run --all-files --color never", "uses: pre-commit/action@v3", "uses: pre-commit/action@v3.0.1\n        with:\n          extra_args: --all-files",
      "name: Lint\n        id: lint\n        run: pre-commit run --all-files"]) {
      assert.deepEqual(discover(steps + step).map((c) => c.command).length, READ_ONLY_HOOKS.length, step);
    }
    for (const step of ["run: pre-commit run", "run: pre-commit run --all-files --all-files", "run: pre-commit run --all-files -a",
      "run: pre-commit run ruff --all-files", "run: pre-commit run --all-files --hook-stage manual", "run: pre-commit run --all-files -c other.yaml",
      "run: pre-commit run --from-ref a --to-ref b", "run: pre-commit run --all-files || true", "run: |\n          pre-commit run --all-files\n          echo done",
      "uses: pre-commit/action@v2.0.3", "uses: pre-commit/action@576ff52938d158a24ac7e009dfa94b1455e7df99", "uses: pre-commit/action@v3\n        with:\n          extra_args: ruff --all-files",
      "uses: pre-commit/action@v3\n        env:\n          SKIP: check-yaml", "run: pre-commit run --all-files\n        env:\n          SKIP: check-yaml",
      "run: pre-commit run --all-files\n        working-directory: sub", "run: pre-commit run --all-files\n        if: github.event_name == 'push'",
      "run: pre-commit run --all-files\n        continue-on-error: true"]) {
      assert.deepEqual(discover(steps + step), [], step);
    }
  });

  it("requires the same plain or known setup context as a session", () => {
    const job = (steps: string, head = "") => `${head}jobs:\n  a:\n    runs-on: ubuntu-latest\n${steps}`;
    const tail = "      - run: pre-commit run --all-files\n";
    const setup = "    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-python@v5\n        with:\n          python-version: '3.12'\n      - run: pip install pre-commit\n";
    assert.equal(discover(job(setup + tail), INSPECT_CONFIG, {}).length, READ_ONLY_HOOKS.length);
    // A local pre-commit package next to the workflow would be installed instead, and without
    // evidence about the checkout the installer step stays with CI.
    assert.deepEqual(discover(job(setup + tail), INSPECT_CONFIG, { "pre-commit": "" }), []);
    assert.deepEqual(discover(job(setup + tail), INSPECT_CONFIG), []);
    for (const head of ["env:\n  SKIP: check-yaml\n", "defaults:\n  run:\n    shell: bash\n"]) {
      assert.deepEqual(discover(job("    steps:\n      - uses: actions/checkout@v4\n" + tail, head)), [], head);
    }
    for (const extra of ["    env: { SKIP: check-yaml }\n", "    container: python:3.12\n", "    strategy: { matrix: { a: [1] } }\n", "    if: github.ref == 'main'\n"]) {
      assert.deepEqual(discover(job(extra + "    steps:\n      - uses: actions/checkout@v4\n" + tail)), [], extra);
    }
    assert.deepEqual(discover(job("    steps:\n      - uses: actions/checkout@v4\n      - run: pip install -e .\n" + tail)), []);
    assert.deepEqual(discover(job("    steps:\n      - uses: actions/checkout@v4\n        with: { ref: other }\n" + tail)), []);
    // A linked workflow file cannot declare the checks.
    const linked = [{ path: ".github/workflows/pre-commit.yml", text: job("    steps:\n      - uses: actions/checkout@v4\n" + tail), canDeclareSessions: false }];
    assert.deepEqual(discoverPythonChecks(linked, reader({ ".pre-commit-config.yaml": INSPECT_CONFIG })), []);
  });

  it("plans Ruff hooks only when their own arguments rule out fixes and writes", () => {
    const ruff = (hooks: string) => discover(withoutSkips, `repos:\n  - repo: https://github.com/astral-sh/ruff-pre-commit\n    rev: v0.9.6\n    hooks:\n${hooks}`)
      .map((c) => [c.command, c.kind]);
    assert.deepEqual(ruff("      - id: ruff-format\n        args: [--check]\n      - id: ruff-check\n        args: [--no-fix, --no-fix-only]\n"),
      [["pre-commit run ruff-format --all-files", "format"], ["pre-commit run ruff-check --all-files", "lint"]]);
    assert.deepEqual(ruff("      - id: ruff\n        args: [--diff, --no-fix, --no-fix-only, --select=E]\n"), [["pre-commit run ruff --all-files", "lint"]]);
    for (const hooks of ["      - id: ruff-format\n", "      - id: ruff\n", "      - id: ruff\n        args: [--no-fix]\n",
      "      - id: ruff\n        args: [--no-fix, --no-fix-only, --fix]\n", "      - id: ruff-format\n        args: [--check, --output-file=out.txt]\n",
      "      - id: ruff-format\n        args: [--check, '$(touch x)']\n", "      - id: ruff-format\n        args: --check\n"]) {
      assert.deepEqual(ruff(hooks), [], hooks);
    }
  });

  it("leaves out overridden hooks, shared ids and aliases, and configurations it cannot read", () => {
    const hooks = (body: string, head = "") => discover(withoutSkips, `${head}repos:\n  - repo: https://github.com/pre-commit/pre-commit-hooks\n    rev: v4.6.0\n    hooks:\n${body}`)
      .map((c) => c.command);
    assert.deepEqual(hooks("      - id: check-yaml\n        args: [--unsafe]\n        files: ^deploy/\n        verbose: true\n"), ["pre-commit run check-yaml --all-files"]);
    for (const field of ["entry: rm -rf .", "language: system", "additional_dependencies: [other]", "stages: [manual]", "pass_filenames: false",
      "always_run: true", "log_file: out.log", "minimum_pre_commit_version: '3'"]) {
      assert.deepEqual(hooks(`      - id: check-yaml\n        ${field}\n`), [], field);
    }
    // `pre-commit run check-yaml` also runs a fixer whose alias is check-yaml, and a second hook with that id.
    assert.deepEqual(hooks("      - id: check-yaml\n      - id: end-of-file-fixer\n        alias: check-yaml\n"), []);
    assert.deepEqual(hooks("      - id: check-yaml\n      - id: check-yaml\n        entry: other\n"), []);
    assert.deepEqual(hooks("      - id: check-yaml\n      - id: check-yaml\n        args: [--unsafe]\n"), ["pre-commit run check-yaml --all-files"]);
    for (const head of ["default_stages: [manual]\n", "unknown_key: 1\n"]) assert.deepEqual(hooks("      - id: check-yaml\n", head), [], head);
    const local = discover(withoutSkips, "repos:\n  - repo: local\n    hooks:\n      - id: check-yaml\n        name: mine\n        entry: ./fix.sh\n        language: script\n");
    assert.deepEqual(local, []);
    for (const config of ["", "repos: [", "repos: {}", "- a", "repos:\n  - repo: https://github.com/pre-commit/pre-commit-hooks\n    rev: v4\n    hooks:\n      - id: check-yaml\n    sha: abc\n",
      "repos:\n  - repo: https://github.com/pre-commit/pre-commit-hooks.evil.example/x\n    rev: v4\n    hooks:\n      - id: check-yaml\n", "# " + "x".repeat(64 * 1024) + "\nrepos: []\n"]) {
      assert.deepEqual(discover(withoutSkips, config), [], config.slice(0, 80));
    }
  });

  it("narrows each hook to the changed files and runs it on every file when its inputs changed", () => {
    // inspect_k8s_sandbox's own ruff-format hook, switched to its check-only form.
    const checks = discover(withoutSkips, INSPECT_CONFIG.replace("      - id: ruff-format\n", "      - id: ruff-format\n        args: [--check]\n"));
    const narrow = (changes: { path: string; status: "added" | "modified" | "deleted" }[]) =>
      narrowPythonChecks(checks, changes).map((c) => [c.decision, c.command]);
    const yaml = narrow([{ path: "src/k8s_sandbox/values.yaml", status: "modified" }, { path: "src/old.py", status: "deleted" }]);
    assert.deepEqual(yaml, ["ruff-format", ...READ_ONLY_HOOKS].map((id) => ["NARROWED", `pre-commit run ${id} --files src/k8s_sandbox/values.yaml`]));
    // Added files can change Ruff's first-party import classification for unchanged files.
    const added = narrow([{ path: "src/new_pkg/__init__.py", status: "added" }]);
    assert.deepEqual(added[0], ["RUN", "pre-commit run ruff-format --all-files"]);
    assert.deepEqual(added[1], ["NARROWED", "pre-commit run check-added-large-files --files src/new_pkg/__init__.py"]);
    for (const path of [".pre-commit-config.yaml", ".github/workflows/lint.yml"]) {
      assert.ok(narrow([{ path, status: "modified" }]).every(([decision]) => decision === "RUN"), path);
    }
    const config = narrow([{ path: "pyproject.toml", status: "modified" }]);
    assert.deepEqual(config[0], ["RUN", "pre-commit run ruff-format --all-files"]);
    assert.equal(config[1]?.[0], "NARROWED");
    assert.ok(narrow([{ path: "src/gone.yaml", status: "deleted" }]).every(([decision]) => decision === "SKIP"));
    for (const path of ["docs/my file.yaml", "docs/$(x).yaml", "docs/a&b.yaml", "-rf.yaml"]) {
      assert.ok(narrow([{ path, status: "modified" }]).every(([decision]) => decision === "RUN"), path);
    }
    const many = Array.from({ length: 51 }, (_, i) => ({ path: `data/f${i}.json`, status: "modified" as const }));
    assert.ok(narrow(many).every(([decision]) => decision === "RUN"));
    assert.equal(narrow(many.slice(0, 50))[0]?.[0], "NARROWED");
  });
});
