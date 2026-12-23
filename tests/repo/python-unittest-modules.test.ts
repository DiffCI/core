// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { pythonInterpreter, unittestCommandNames, unittestModules } from "../../src/repo/adapters/python.js";
import { computeAnalysis } from "../../src/git/git-diff.js";
import type { ChangedFile, GitDelta } from "../../src/git/types.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";

describe("python -m unittest commands (#554)", () => {
  it("reads the modules a command names", () => {
    const cases: Array<[string, string[]]> = [
      ["python -m unittest test.test_cpu.main test.test_cpu.test_bisect", ["test.test_cpu.main", "test.test_cpu.test_bisect"]],
      ['python -m unittest "${TEST_MODULE:-test.test_gpu.main}" -v', ["test.test_gpu.main"]],
      ["      - run: python3 -m unittest -v -k fast suite.checks && echo done", ["suite.checks"]],
      ["python -m unittest \\\n  suite.checks", ["suite.checks"]],
      ['command: ["python", "-m", "unittest", "suite/checks.py"]', ["suite/checks.py"]],
      ["python -m unittest discover -s tests", []],
      ["python -m unittest $MODULES", []],
      ["# python -m unittest suite.old", []],
      ["python -m unittest", []],
    ];
    for (const [text, expected] of cases) assert.deepEqual(unittestCommandNames(text), expected, text);
  });

  it("resolves names from the root, the script's directory and nested projects, and ignores other files", () => {
    const text: Record<string, string> = {
      ".ci/test.sh": "python -m unittest suite.checks.CheckTest.test_one missing.module",
      "tools/run.sh": "python -m unittest local",
      ".github/workflows/ci.yml": "jobs:\n  api:\n    steps:\n      - run: cd api && python -m unittest checks\n",
      "docs/notes.md": "python -m unittest notes",
      "config/data.yaml": "python -m unittest notes",
    };
    const files = [...Object.keys(text), "suite/checks.py", "tools/local.py", "api/pyproject.toml", "api/checks.py", "notes.py"];
    assert.deepEqual(unittestModules(files, (path) => text[path]), ["api/checks.py", "suite/checks.py", "tools/local.py"]);
  });
});

const pythonAvailable = pythonInterpreter(process.cwd()) !== undefined;
describe("unittest modules outside python_files, end to end (#554)", { skip: pythonAvailable ? false : "no Python 3 interpreter" }, () => {
  const base = {
    "pyproject.toml": "[project]\nname = \"bench\"\n",
    ".ci/test-gpu.sh": '#!/bin/bash\npython -m unittest "${TEST_MODULE:-test.test_gpu.main}" -v\n',
    "bench/__init__.py": "",
    "bench/total.py": "def total(items):\n    return sum(items)\n",
    "bench/unused.py": "VALUE = 1\n",
    "test/__init__.py": "",
    "test/test_gpu/__init__.py": "",
    "test/test_gpu/test_other.py": "def test_other():\n    pass\n",
    "test/test_gpu/main.py": "import unittest\nfrom bench.total import total\n\nclass TotalTest(unittest.TestCase):\n    def test_total(self):\n        self.assertEqual(total([1, 2]), 3)\n",
  };
  async function analyze(files: Record<string, string>, changed: string) {
    const root = mkdtempSync(join(tmpdir(), "diffci-unittest-"));
    try {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
      }
      const graph = await buildDependencyGraph({ repoPath: root });
      const change: ChangedFile[] = [{ path: changed, changeType: "modified" }];
      const delta: GitDelta = {
        baseSha: "base", headSha: "head", files: change, directories: [],
        summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
        analysis: computeAnalysis(change),
      };
      const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile, { repositoryFiles: new Set(graph.graph.nodes.map((node) => node.path)) });
      return { graph, impact };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("selects the module for a change it imports and runs it with pytest", async () => {
    const { graph, impact } = await analyze(base, "bench/total.py");
    assert.deepEqual(graph.profile.pythonTests, ["test/test_gpu/main.py", "test/test_gpu/test_other.py"]);
    assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
    assert.deepEqual(impact.affectedTests.map((test) => test.path), ["test/test_gpu/main.py"]);
    const plan = planSelectiveTestCommands(graph.profile, ["test/test_gpu/main.py"]);
    assert.deepEqual(plan.commands[0]?.args.slice(-3), ["-m", "pytest", "test/test_gpu/main.py"]);
  });

  it("leaves it out when the change does not reach it", async () => {
    const { impact } = await analyze(base, "bench/unused.py");
    assert.ok(!impact.affectedTests.some((test) => test.path === "test/test_gpu/main.py"));
  });

  it("requires full validation when the module builds its suite with load_tests", async () => {
    const { graph, impact } = await analyze({ ...base, "test/test_gpu/main.py": "from bench.total import total\n\ndef load_tests(loader, tests, pattern):\n    return tests\n" }, "bench/total.py");
    assert.ok(graph.adapterBlockers?.some((reason) => /test\/test_gpu\/main\.py builds its suite with load_tests/.test(reason)));
    assert.equal(impact.fallbackRequired, true);
  });
});
