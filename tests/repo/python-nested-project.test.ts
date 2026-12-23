// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { analyzePythonRepository, nestedPytestProjects, pythonAdapter, type PythonFileImports } from "../../src/repo/adapters/python.js";
import type { RepositoryProfile } from "../../src/repo/types.js";

// dify (2026-12-13, DiffCI/core#460): the Python project lives in `api/` (pyproject.toml, pytest.ini with
// `pythonpath = .`, conftest.py) beside a TypeScript app, and the root has no Python project file. The adapter
// was never detected, so none of the pytest files were tests and every `.py` change was an unknown file.

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-python-nested-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const DIFY_LIKE: Record<string, string> = {
  "package.json": "{}\n",
  "web/app.ts": "export const app = 1;\n",
  "api/pyproject.toml": "[project]\nname = \"api\"\n",
  "api/pytest.ini": "[pytest]\npythonpath = .\naddopts = -p no:opik --import-mode=importlib\n",
  "api/conftest.py": "",
  "api/core/__init__.py": "",
  "api/core/workflow.py": "",
  "api/tests/unit_tests/test_workflow.py": "",
  "api/tests/unit_tests/helper.py": "",
  "sdks/python/test_client.py": "",
};

const IMPORTS: Record<string, PythonFileImports> = {
  "api/conftest.py": { imports: [] },
  "api/core/__init__.py": { imports: [] },
  "api/core/workflow.py": { imports: [] },
  "api/tests/unit_tests/test_workflow.py": { imports: [["core.workflow", 0, []]] },
  "api/tests/unit_tests/helper.py": { imports: [] },
  "sdks/python/test_client.py": { imports: [] },
};

describe("a pytest project below the repository root (#460)", () => {
  it("is detected, and its own settings decide its tests and import roots", () => {
    const root = repo(DIFY_LIKE);
    try {
      const files = Object.keys(DIFY_LIKE);
      const read = (path: string) => DIFY_LIKE[path];
      assert.deepEqual(nestedPytestProjects(files, read), ["api"]);
      assert.equal(pythonAdapter.detect({ repoPath: root, files, profile: {} as RepositoryProfile }), true);

      const result = analyzePythonRepository({ repoPath: root, files, profile: {} as RepositoryProfile }, () => IMPORTS);
      assert.deepEqual(result.blockers, []);
      assert.deepEqual(result.testFiles.sort(), ["api/tests/unit_tests/test_workflow.py", "sdks/python/test_client.py"]);
      const edges = result.edges.map(({ from, to }) => `${from} -> ${to}`);
      // `pythonpath = .` in api/pytest.ini is api/, so `core.workflow` is api/core/workflow.py.
      assert.ok(edges.includes("api/tests/unit_tests/test_workflow.py -> api/core/workflow.py"), edges.join("\n"));
      assert.ok(edges.includes("api/tests/unit_tests/test_workflow.py -> api/conftest.py"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds a nested pyproject.toml only when it configures pytest", () => {
    const files = ["sdk/pyproject.toml", "sdk/x.py", "svc/pyproject.toml", "svc/y.py"];
    const text: Record<string, string> = { "sdk/pyproject.toml": "[project]\nname = \"sdk\"\n", "svc/pyproject.toml": "[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n" };
    assert.deepEqual(nestedPytestProjects(files, (path) => text[path]), ["svc"]);
  });

  it("keeps the root's settings for the whole repository when the root is configured", () => {
    const files = ["pytest.ini", "api/pytest.ini", "api/x.py"];
    assert.deepEqual(nestedPytestProjects(files, (path) => path.endsWith("pytest.ini") ? "[pytest]\n" : undefined), []);
  });

  it("keeps both Django and a missing interpreter confined to the same backend (#87)", () => {
    const files = { "backend/manage.py": "import django.core.management\n", "web/app.js": "" };
    const root = repo(files);
    try {
      const result = analyzePythonRepository({ repoPath: root, files: Object.keys(files), profile: {} as RepositoryProfile }, () => "missing interpreter");
      assert.deepEqual(result.blockers, []);
      assert.deepEqual(result.directoryBlockers, [
        { directory: "backend", reason: "Django project detected in backend/manage.py requires full validation" },
        { directory: "backend", reason: "missing interpreter" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("confines a missing interpreter to the nested projects", () => {
    const root = repo(DIFY_LIKE);
    try {
      const files = Object.keys(DIFY_LIKE);
      const result = analyzePythonRepository({ repoPath: root, files, profile: {} as RepositoryProfile }, () => "Python analysis needs a Python 3 interpreter (python3, python or py -3) on PATH");
      assert.deepEqual(result.blockers, []);
      assert.deepEqual(result.directoryBlockers?.map(({ directory }) => directory), ["api"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a setup.py module inside a package (#460)", () => {
  it("is not a project root, so its subpackages do not hide installed packages", async () => {
    const { pythonProjectRoots } = await import("../../src/repo/adapters/python.js");
    const files = ["api/pyproject.toml", "api/controllers/__init__.py", "api/controllers/console/__init__.py", "api/controllers/console/setup.py", "api/controllers/console/socketio/__init__.py", "tools/pkg/setup.py", "tools/pkg/pkg/__init__.py"];
    assert.deepEqual(pythonProjectRoots(files), ["api", "tools/pkg"]);
  });
});
