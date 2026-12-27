// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { computeAnalysis } from "../../src/git/git-diff.js";
import type { ChangedFile, GitDelta } from "../../src/git/types.js";
import { pythonInterpreter } from "../../src/repo/adapters/python.js";
import { repositoryFileReader } from "../../src/repo/file-references.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

const pythonAvailable = pythonInterpreter(process.cwd()) !== undefined;

function delta(file: ChangedFile): GitDelta {
  const count = (type: string) => (file.changeType === type ? 1 : 0);
  return {
    baseSha: "base", headSha: "head", files: [file], directories: [],
    summary: { total: 1, added: 0, modified: count("modified"), deleted: count("deleted"), renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: computeAnalysis([file]),
  };
}

/** Plans a change to `changed` in a repository holding `files`; a deleted file must not be among them. */
async function plan(files: Record<string, string>, changed: string, changeType: "modified" | "deleted" = "modified") {
  const root = mkdtempSync(join(tmpdir(), "diffci-packaging-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const graph = await buildDependencyGraph({ repoPath: root });
    const impact = await new ImpactAnalyzer().analyze(delta({ path: changed, changeType }), graph, graph.profile, { repositoryFiles: new Set(Object.keys(files)), readRepositoryFile: repositoryFileReader(root) });
    return { full: impact.fallbackRequired, reasons: impact.fallbackReasons.join("; "), tests: impact.affectedTests.map((test) => test.path).sort() };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const assertFull = (result: Awaited<ReturnType<typeof plan>>, changed: string, label = changed) => {
  assert.equal(result.full, true, `${label}: expected the full suite, selected ${JSON.stringify(result.tests)}`);
  assert.ok(result.reasons.includes(changed), `${label}: ${result.reasons}`);
};

const pyproject = (name: string) => `[project]\nname = '${name}'\nversion = '0'\n[tool.pytest.ini_options]\ntestpaths = ['tests']\n`;

describe("a packaging file naming a file is not evidence of who uses it (#573)", { skip: pythonAvailable ? false : "no Python 3 interpreter on PATH" }, () => {
  const project = {
    "pyproject.toml": pyproject("pkg"),
    "pkg/__init__.py": "",
    "pkg/ops.py": "def f():\n    return 1\n",
    "tests/test_ops.py": "from pkg.ops import f\n\ndef test_f():\n    assert f() == 1\n",
  };

  it("runs the full suite for a file nothing reads in a package folder named like the project", async () => {
    for (const changed of ["pkg/ops.cc", "pkg/ops.hip", "pkg/ops.metal", "pkg/table.json", "pkg/table.yaml", "pkg/query.sql", "pkg/table.xyz"]) {
      assertFull(await plan({ ...project, [changed]: "x\n" }, changed), changed);
    }
  });

  it("does the same in a src/ layout, and when the names differ", async () => {
    const src = {
      "pyproject.toml": pyproject("pkg"), "src/pkg/__init__.py": "", "src/pkg/ops.py": project["pkg/ops.py"],
      "src/pkg/ops.cc": "x\n", "tests/test_ops.py": project["tests/test_ops.py"],
    };
    assertFull(await plan(src, "src/pkg/ops.cc"), "src/pkg/ops.cc");
    assertFull(await plan({ ...project, "pyproject.toml": pyproject("zzz"), "pkg/ops.cc": "x\n" }, "pkg/ops.cc"), "pkg/ops.cc");
  });

  it("does the same for the other packaging files that name a package folder", async () => {
    const { "pyproject.toml": _, ...bare } = project;
    const packaging: Record<string, string> = {
      "setup.py": "from setuptools import setup\nsetup(name='pkg', packages=['pkg'])\n",
      "setup.cfg": "[metadata]\nname = pkg\n[options]\npackage_dir =\n    pkg = lib/pkg\n    other = pkg/other\n",
      "Cargo.toml": "[package]\nname = \"pkg\"\nversion = \"0.1.0\"\n",
      "package.json": "{\"name\":\"pkg\",\"files\":[\"pkg\"]}\n",
    };
    for (const [file, content] of Object.entries(packaging)) {
      const files = { ...bare, "pytest.ini": "[pytest]\ntestpaths = tests\n", [file]: content, "pkg/table.dat": "x\n" };
      assertFull(await plan(files, "pkg/table.dat"), "pkg/table.dat", file);
    }
  });

  it("does not take a test that reads the packaging file for a test of the changed file", async () => {
    const files = { ...project, "pkg/table.dat": "x\n", "tests/test_version.py": "from pathlib import Path\n\ndef test_version():\n    assert Path('pyproject.toml').read_text()\n" };
    assertFull(await plan(files, "pkg/table.dat"), "pkg/table.dat");
  });

  it("still selects the tests of code that reads the file", async () => {
    const files = {
      ...project, "pkg/table.dat": "x\n",
      "pkg/table.py": "from pathlib import Path\n\ndef load():\n    return (Path(__file__).parent / 'table.dat').read_text()\n",
      "tests/test_table.py": "from pkg.table import load\n\ndef test_load():\n    assert load()\n",
    };
    const result = await plan(files, "pkg/table.dat");
    assert.equal(result.full, false, result.reasons);
    assert.deepEqual(result.tests, ["tests/test_table.py"]);
  });
});

describe("native sources setup.py builds without a traceable import (#569)", { skip: pythonAvailable ? false : "no Python 3 interpreter on PATH" }, () => {
  const setup = (extension: string) => `from glob import glob\nfrom setuptools import setup\nfrom torch.utils.cpp_extension import CUDAExtension, BuildExtension\nsetup(name='pkg', packages=['pkg'],\n      ext_modules=[${extension}],\n      cmdclass={'build_ext': BuildExtension})\n`;
  const project = (extension: string, ops: string): Record<string, string> => ({
    "pyproject.toml": pyproject("pkg"),
    "setup.py": setup(extension),
    "csrc/ops.cu": "x\n",
    "pkg/__init__.py": "",
    "pkg/ops.py": ops,
    "pkg/other.py": "def g():\n    return 1\n",
    "tests/test_ops.py": "from pkg.ops import f\n\ndef test_f():\n    assert f\n",
    "tests/test_other.py": "from pkg.other import g\n\ndef test_g():\n    assert g() == 1\n",
  });
  const globbed = "CUDAExtension('pkg._C', glob('csrc/*.cu'))";
  const literal = "CUDAExtension('pkg._C', ['csrc/ops.cu'])";
  const imports = "from pkg import _C\n\ndef f(x):\n    return _C.f(x)\n";

  it("runs the full suite when the source list is a glob, however the extension is imported", async () => {
    for (const statement of ["from pkg import _C", "from . import _C", "import pkg._C as _C", "from pkg._C import f as g"]) {
      assertFull(await plan(project(globbed, `${statement}\n\ndef f(x):\n    return x\n`), "csrc/ops.cu"), "csrc/ops.cu", statement);
    }
    const cpp = { ...project(globbed.replace(".cu", ".cpp"), imports), "csrc/ops.cpp": "x\n" };
    assertFull(await plan(cpp, "csrc/ops.cpp"), "csrc/ops.cpp");
  });

  it("runs the full suite when the library is loaded by path instead of imported", async () => {
    const ops = "import torch\ntorch.ops.load_library('pkg/_C.so')\n\ndef f(x):\n    return torch.ops.pkg.f(x)\n";
    assertFull(await plan(project(literal, ops), "csrc/ops.cu"), "csrc/ops.cu");
  });

  it("runs the full suite for a header only another header includes", async () => {
    const files = {
      ...project(literal.replace("])", "], include_dirs=['include'])"), imports),
      "csrc/ops.cu": "#include \"outer.h\"\n", "include/outer.h": "#include \"inner.h\"\n", "include/inner.h": "x\n",
    };
    assertFull(await plan(files, "include/inner.h"), "include/inner.h");
  });

  it("runs the full suite even when a test also reads the source as text", async () => {
    const files = { ...project(globbed, imports), "tests/test_license.py": "from pathlib import Path\n\ndef test_license():\n    assert Path('csrc/ops.cu').read_text()\n" };
    assertFull(await plan(files, "csrc/ops.cu"), "csrc/ops.cu");
  });

  it("runs the full suite when a globbed source is deleted", async () => {
    const files: Record<string, string> = { ...project(globbed, imports), "csrc/keep.cu": "x\n" };
    delete files["csrc/ops.cu"];
    assertFull(await plan(files, "csrc/ops.cu", "deleted"), "csrc/ops.cu");
  });

  it("keeps a literal source list and Python-only changes selective", async () => {
    const native = await plan(project(literal, imports), "csrc/ops.cu");
    assert.equal(native.full, false, native.reasons);
    assert.deepEqual(native.tests, ["tests/test_ops.py"]);
    const python = await plan(project(globbed, imports), "pkg/other.py");
    assert.equal(python.full, false, python.reasons);
    assert.deepEqual(python.tests, ["tests/test_other.py"]);
  });
});
