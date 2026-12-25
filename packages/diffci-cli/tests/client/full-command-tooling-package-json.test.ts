import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { bazelFullCommand, inferFullCommand } from "../../src/client/full-command.js";

const hasPython = [["python3"], ["python"], ["py", "-3"]].some((candidate) => spawnSync(candidate[0]!, [...candidate.slice(1), "-c", "print(1)"], { encoding: "utf8" }).status === 0);

/** A package.json kept only for tooling (formatters, git hooks), with no test script. */
const TOOLING_PACKAGE = JSON.stringify({ private: true, devDependencies: { prettier: "3.0.0" } });

function withRepository(files: Record<string, string>, check: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "diffci-full-tooling-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a Go module with a tooling-only package.json runs go test as its full command", () => {
  withRepository({ "go.mod": "module example.com/x\n\ngo 1.22\n", "package.json": TOOLING_PACKAGE }, (dir) => {
    assert.deepEqual(inferFullCommand(dir), { command: "go test ./...", reason: "root Go module" });
  });
});

test("a Python project with a tooling-only package.json runs pytest as its full command", { skip: hasPython ? false : "no Python on PATH" }, () => {
  withRepository({ "pyproject.toml": "[project]\nname = \"x\"\n", "package.json": TOOLING_PACKAGE }, (dir) => {
    const decision = inferFullCommand(dir);
    assert.match(decision.command ?? "", /^(?:python3|python|py -3) -m pytest$/);
    assert.equal(decision.reason, "Python project tested with pytest");
  });
});

test("a package.json without a test script and no other project still has no full command", () => {
  withRepository({ "package.json": TOOLING_PACKAGE }, (dir) => {
    assert.deepEqual(inferFullCommand(dir), { reason: "package.json has no test script" });
  });
});

test("a package.json test script still wins over go.mod", () => {
  withRepository({ "go.mod": "module example.com/x\n", "package.json": JSON.stringify({ scripts: { test: "node --test" } }) }, (dir) => {
    assert.deepEqual(inferFullCommand(dir), { command: "npm test", reason: "package.json test script" });
  });
});

test("independent Go modules require a full command covering all modules", () => {
  withRepository({ "go.mod": "module example.com/root\n", "tools/go.mod": "module example.com/tools\n" }, dir => {
    const result = inferFullCommand(dir);
    assert.equal(result.command, undefined);
    assert.match(result.reason, /explicit full command covering every module/);
  });
});

for (const directory of ["build", "dist", "coverage", "tmp", "temp", "vendor"]) {
  test(`a nested module under ${directory} cannot infer a root-only full command`, () => {
    withRepository({ "go.mod": "module example.com/root\n", [`${directory}/tool/go.mod`]: "module example.com/tool\n" }, dir => {
      const result = inferFullCommand(dir);
      assert.equal(result.command, undefined);
      assert.match(result.reason, /explicit full command covering every module/);
    });
  });
}

test("explicit root-module scope keeps root-only full inference", () => {
  withRepository({ "go.mod": "module example.com/root\n", "tools/go.mod": "module example.com/tools\n", "diffci.json": '{"go":{"scope":"root-module"}}' }, dir => {
    assert.deepEqual(inferFullCommand(dir), { command: "go test ./...", reason: "root Go module" });
  });
});

test("Go fixture modules do not suppress root full-command inference", () => {
  withRepository({ "go.mod": "module example.com/root\n", "testdata/example/go.mod": "module example.com/fixture\n" }, dir => {
    assert.deepEqual(inferFullCommand(dir), { command: "go test ./...", reason: "root Go module" });
  });
});

test("a Go workspace cannot infer a root-only full command", () => {
  withRepository({ "go.mod": "module example.com/root\n", "go.work": "go 1.24\nuse .\n" }, dir => {
    assert.equal(inferFullCommand(dir).command, undefined);
  });
});

test("an unrelated directory link does not suppress a root Go full command", () => {
  withRepository({ "go.mod": "module example.com/root\n" }, dir => {
    mkdirSync(join(dir, "docs"));
    symlinkSync(join(dir, "docs"), join(dir, "docs-link"), process.platform === "win32" ? "junction" : "dir");
    assert.deepEqual(inferFullCommand(dir), { command: "go test ./...", reason: "root Go module" });
  });
});

test("a Turborepo root with no test script runs its orchestrated test:unit script (#485)", () => {
  const scripts = {
    "test:live": "pnpm exec turbo run supabase#test:live --concurrency=1 --",
    "test:unit": "pnpm exec turbo run test:unit:run --continue=always --",
    "test:e2e": "pnpm exec turbo run test:e2e:run --only",
  };
  withRepository({ "package.json": JSON.stringify({ private: true, scripts }), "pnpm-lock.yaml": "" }, (dir) => {
    assert.deepEqual(inferFullCommand(dir), {
      command: "pnpm test:unit",
      reason: "package.json test:unit script (runs tests through the repository's orchestrator) via pnpm",
    });
  });
});

test("a test:unit script that does not call an orchestrator is not taken as the full command", () => {
  withRepository({ "package.json": JSON.stringify({ scripts: { "test:unit": "vitest run src" } }) }, (dir) => {
    assert.deepEqual(inferFullCommand(dir), { reason: "package.json has no test script" });
  });
});

test("where Bazel runs the tests, the full command is CI's bazel test, or none with the reason (#116)", () => {
  const native = { tool: "bazel", evidence: "workflow ci.yml: bazel test //..." };
  assert.deepEqual(bazelFullCommand({ ...native, fullCommand: "bazel test //..." }, undefined), { command: "bazel test //...", reason: "Bazel test command from CI (workflow ci.yml: bazel test //...)" });
  const unknown = bazelFullCommand(native, 'echo "Error: no test specified" && exit 1');
  assert.equal(unknown?.command, undefined);
  assert.match(unknown?.reason ?? "", /Bazel runs the tests .*add a package\.json test script/);
  assert.equal(bazelFullCommand(native, "bazel test //..."), undefined, "the test script is the full command");
  assert.equal(bazelFullCommand({ tool: "turbo", evidence: "x" }, undefined), undefined);
});

test("a Bazel workspace file whose tests plain go test runs keeps go test", () => {
  withRepository({ "MODULE.bazel": "", "go.mod": "module example.com/x\n\ngo 1.22\n" }, (dir) => {
    assert.equal(inferFullCommand(dir).command, "go test ./...");
  });
});
