// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { computeAnalysis } from "../../src/git/git-diff.js";
import type { ChangedFile, GitDelta } from "../../src/git/types.js";
import { pythonInterpreter, pythonNativeExtensions, resolvePythonGraph, type PythonFileImports } from "../../src/repo/adapters/python.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

const pythonAvailable = pythonInterpreter(process.cwd()) !== undefined;
const defaults = { pythonFiles: ["test_*.py", "*_test.py"], testpaths: [], pythonpath: [] };

// The shape of vLLM's build (#455): setup.py declares CMakeExtension names, CMake builds them from csrc/.
const VLLM_SETUP = `from setuptools import Extension, setup

class CMakeExtension(Extension):
    def __init__(self, name: str, cmake_lists_dir: str = ".", **kwa) -> None:
        super().__init__(name, sources=[], **kwa)

def configure(self, ext: CMakeExtension) -> None:
    pass

ext_modules = []
if _is_cuda():
    ext_modules.append(CMakeExtension(name="vllm.cumem_allocator"))
    ext_modules.append(CMakeExtension(name="vllm._flashmla_C", optional=True))
for suffix in SUFFIXES:
    ext_modules.append(CMakeExtension(name=f"vllm._C_{suffix}"))
ext_modules.append(CMakeExtension(name="vllm._C"))
setup(ext_modules=ext_modules)
`;

const vllm: Record<string, string> = {
  "setup.py": VLLM_SETUP,
  "CMakeLists.txt": "include(cmake/utils.cmake)\nset(VLLM_EXT_SRC \"csrc/ops.cu\" \"third_party/kernels\")\ndefine_extension_target(\n  _C\n  DESTINATION vllm\n  SOURCES ${VLLM_EXT_SRC})\n",
  "cmake/utils.cmake": "function(define_extension_target MOD_NAME)\nendfunction()\n",
  "cmake/cpu_extension.cmake": "define_extension_target(_moe_C DESTINATION vllm LANGUAGE CXX SOURCES csrc/moe/topk.cpp)\ndefine_extension_target(_skipped DESTINATION ${PKG_DIR} SOURCES csrc/skip.cpp)\n",
  "csrc/ops.cu": "",
  "csrc/ops.h": "",
  "csrc/moe/topk.cpp": "",
  "csrc/README.md": "# kernels\n",
  "csrc/configs/tuned.json": "{}\n",
  "third_party/kernels/fa.cu": "",
  "tools/standalone.cpp": "",
  "vllm/__init__.py": "",
};

const read = (files: Record<string, string>) => (path: string) => files[path];

describe("compiled extension modules the build declares (#455)", () => {
  it("reads vLLM-style setup.py CMakeExtension names and CMake targets with a literal package destination", () => {
    const builds = pythonNativeExtensions(Object.keys(vllm), read(vllm));
    assert.equal(builds.length, 1);
    const [build] = builds;
    // The f-string name is not recognised; `_skipped` has no literal destination.
    assert.deepEqual(build!.modules, ["vllm._C", "vllm._flashmla_C", "vllm._moe_C", "vllm.cumem_allocator"]);
    // CMake files, native sources under csrc/ and those CMake names. Not the README or the JSON beside
    // them (they keep their reader handling), nor a C++ file nothing in the build names.
    assert.deepEqual(build!.inputs, [
      "CMakeLists.txt", "cmake/cpu_extension.cmake", "cmake/utils.cmake", "csrc/moe/topk.cpp", "csrc/ops.cu", "csrc/ops.h", "third_party/kernels/fa.cu",
    ]);
    assert.equal(build!.node, "CMakeLists.txt");
  });

  it("does not recognise a CMake-driven extension without CMake files to bound its inputs", () => {
    const files = { "setup.py": VLLM_SETUP, "csrc/ops.cu": "", "vllm/__init__.py": "" };
    assert.deepEqual(pythonNativeExtensions(Object.keys(files), read(files)), []);
  });

  it("reads a setuptools Extension with a literal source list, and not one with a computed list", () => {
    const files = {
      "setup.py": "from setuptools import Extension, setup\nsetup(ext_modules=[\n  Extension('fastpkg._speedups', ['src/speedups/core.c', 'src/speedups/util.c']),\n  Extension(name='fastpkg._globbed', sources=glob('src/other/*.c')),\n])\n",
      "src/speedups/core.c": "", "src/speedups/util.c": "", "src/speedups/core.h": "", "src/other/x.c": "",
      "fastpkg/__init__.py": "",
    };
    assert.deepEqual(pythonNativeExtensions(Object.keys(files), read(files)), [{
      setupPy: "setup.py", modules: ["fastpkg._speedups"], node: "src/speedups/core.c",
      inputs: ["src/speedups/core.c", "src/speedups/core.h", "src/speedups/util.c"],
    }]);
  });

  it("maps a pybind11 module only when an install() names its package destination", () => {
    const files = {
      "pkg/setup.py": "setup(ext_modules=[CMakeExtension('fast._native')])\n",
      "pkg/CMakeLists.txt": "pybind11_add_module(_native src/native.cpp)\npybind11_add_module(_loose src/loose.cpp)\ninstall(TARGETS _native LIBRARY DESTINATION fast)\n",
      "pkg/src/native.cpp": "", "pkg/src/loose.cpp": "", "pkg/fast/__init__.py": "",
    };
    const [build] = pythonNativeExtensions(Object.keys(files), read(files));
    assert.deepEqual(build!.modules, ["fast._native"]);
    // A nested project's setup.py is an input: the root config signal only covers the root one.
    assert.deepEqual(build!.inputs, ["pkg/CMakeLists.txt", "pkg/setup.py", "pkg/src/loose.cpp", "pkg/src/native.cpp"]);
    assert.equal(build!.node, "pkg/CMakeLists.txt");
  });

  it("resolves absolute, from- and relative imports of an extension to its node and keeps others unresolved", () => {
    const files = ["vllm/__init__.py", "vllm/platforms/__init__.py", "vllm/platforms/cuda.py", "vllm/ops.py", "vllm/attn.py", "vllm/cpu.py"];
    const parsed: Record<string, PythonFileImports> = {
      "vllm/__init__.py": { imports: [] },
      "vllm/platforms/__init__.py": { imports: [] },
      "vllm/platforms/cuda.py": { imports: [["vllm._C", 0, []], ["vllm", 0, ["_moe_C"]]] },
      "vllm/ops.py": { imports: [["", 1, ["_C"]], ["_moe_C", 1, ["topk"]]] },
      "vllm/attn.py": { imports: [["vllm.vllm_flash_attn.flash_attn_interface", 0, []]] },
      "vllm/cpu.py": { imports: [["vllm._C_AVX2", 0, []]] },
    };
    const nativeModules = new Map([["vllm._C", "CMakeLists.txt"], ["vllm._moe_C", "CMakeLists.txt"]]);
    const graph = resolvePythonGraph(files, parsed, defaults, new Set(), () => false, { nativeModules });
    const from = (file: string) => graph.edges.filter((edge) => edge.from === file).map((edge) => edge.to).sort();
    assert.deepEqual(from("vllm/platforms/cuda.py"), ["CMakeLists.txt", "vllm/__init__.py"]);
    assert.deepEqual(from("vllm/ops.py"), ["CMakeLists.txt", "vllm/__init__.py"]);
    assert.deepEqual(graph.nativeNodes, ["CMakeLists.txt"]);
    // A vendored package and an extension the build list does not name still fall back, named.
    assert.deepEqual(graph.unresolved.map(({ reason }) => reason), [
      "Unresolved first-party Python import in vllm/attn.py: vllm.vllm_flash_attn.flash_attn_interface",
      "Unresolved first-party Python import in vllm/cpu.py: vllm._C_AVX2",
    ]);
  });

  it("without a readable extension list, the import stays an unresolved first-party module", () => {
    const parsed: Record<string, PythonFileImports> = { "vllm/__init__.py": { imports: [] }, "vllm/ops.py": { imports: [["vllm._C", 0, []]] } };
    const graph = resolvePythonGraph(Object.keys(parsed), parsed, defaults, new Set());
    assert.deepEqual(graph.unresolved, [{ importer: "vllm/ops.py", reason: "Unresolved first-party Python import in vllm/ops.py: vllm._C" }]);
  });
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-python-native-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function delta(files: ChangedFile[]): GitDelta {
  return {
    baseSha: "base", headSha: "head", files, directories: [],
    summary: { total: files.length, added: 0, modified: files.length, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: computeAnalysis(files),
  };
}

describe("compiled extension modules end to end (#455)", { skip: pythonAvailable ? false : "no Python 3 interpreter on PATH" }, () => {
  const files = {
    ...vllm,
    "vllm/_custom_ops.py": "import vllm._C\n\ndef add(a, b):\n    return a + b\n",
    "vllm/utils.py": "def double(x):\n    return 2 * x\n",
    "tests/test_ops.py": "from vllm._custom_ops import add\n\ndef test_add():\n    assert add(1, 2) == 3\n",
    "tests/test_utils.py": "from vllm.utils import double\n\ndef test_double():\n    assert double(2) == 4\n",
  };

  const plan = async (root: string, changed: string) => {
    const graph = await buildDependencyGraph({ repoPath: root });
    return new ImpactAnalyzer().analyze(delta([{ path: changed, changeType: "modified" }]), graph, graph.profile, { repositoryFiles: new Set(Object.keys(files)) });
  };

  it("selects the extension's importers for a change to its build inputs, and leaves Python-only changes alone", async () => {
    const root = fixture(files);
    try {
      for (const changed of ["csrc/ops.cu", "csrc/moe/topk.cpp", "cmake/cpu_extension.cmake", "CMakeLists.txt", "third_party/kernels/fa.cu"]) {
        const impact = await plan(root, changed);
        assert.equal(impact.fallbackRequired, false, `${changed}: ${impact.fallbackReasons.join("; ")}`);
        assert.deepEqual(impact.affectedTests.map((test) => test.path), ["tests/test_ops.py"], changed);
      }
      const python = await plan(root, "vllm/utils.py");
      assert.equal(python.fallbackRequired, false, python.fallbackReasons.join("; "));
      assert.deepEqual(python.affectedTests.map((test) => test.path), ["tests/test_utils.py"]);
      // A C++ file the build does not name is still an unknown file.
      const unrelated = await plan(root, "tools/standalone.cpp");
      assert.equal(unrelated.fallbackRequired, true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps the named fallback for an extension the build list does not declare", async () => {
    const root = fixture({ ...files, "vllm/cpu.py": "import vllm._C_AVX2\n", "tests/test_cpu.py": "import vllm.cpu\n\ndef test_cpu():\n    pass\n" });
    try {
      const impact = await plan(root, "vllm/cpu.py");
      assert.equal(impact.fallbackRequired, true);
      assert.ok(impact.fallbackReasons.some((reason) => reason.includes("Unresolved first-party Python import in vllm/cpu.py: vllm._C_AVX2")), impact.fallbackReasons.join("; "));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
