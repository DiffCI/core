// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";
import type { GitDelta } from "../../src/git/types.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { commandSpecToString } from "../../src/planner/test-command.js";
import { goAdapter } from "../../src/repo/adapters/go.js";
import { parseGoTestOutput } from "../../src/repo/adapters/go-test.js";
import { analyzeRepository } from "../../src/repo/analyzer.js";
import { buildDependencyGraph, classifyRepositoryProject } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

function goInstalled() {
  try { execFileSync("go", ["version"], { stdio: "ignore", timeout: 10_000 }); return true; }
  catch { return false; }
}
const skip = goInstalled() ? false : "go is not installed";
const workspace = "go 1.24\n\nuse (\n  ./a\n  ./b\n)\n";
const tree = {
  "go.work": workspace,
  "a/go.mod": "module example.com/a\n\ngo 1.24\n",
  "a/a.go": "package a\nfunc Value() int { return 1 }\n",
  "a/a_test.go": 'package a\nimport "testing"\nfunc TestA(t *testing.T) { if Value() != 1 { t.Fatal(Value()) } }\n',
  "b/go.mod": "module example.com/b\n\ngo 1.24\n\nrequire example.com/a v0.0.0\n",
  "b/b.go": 'package b\nimport "example.com/a"\nfunc Value() int { return a.Value() }\n',
  "b/b_test.go": 'package b\nimport "testing"\nfunc TestB(t *testing.T) { if Value() != 1 { t.Fatal(Value()) } }\n',
  "b/unrelated/value.go": "package unrelated\nconst Value = 3\n",
  "b/unrelated/value_test.go": 'package unrelated\nimport "testing"\nfunc TestUnrelated(t *testing.T) {}\n',
};

async function fixture(extra: Record<string, string>, run: (root: string, files: string[], container: string) => Promise<void> | void) {
  const container = mkdtempSync(join(tmpdir(), "diffci-go-workspace-"));
  const root = join(container, "repo");
  const keys = ["GOENV", "GOFLAGS", "GOOS", "GOARCH", "CGO_ENABLED", "GOTOOLCHAIN", "GOWORK", "GO111MODULE", "GOMODCACHE"];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const files = { ...tree, ...extra };
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    process.env.GOENV = "off";
    process.env.GOFLAGS = "";
    process.env.CGO_ENABLED = "0";
    process.env.GOTOOLCHAIN = "local";
    process.env.GOWORK = "off";
    process.env.GO111MODULE = "on";
    delete process.env.GOOS;
    delete process.env.GOARCH;
    await run(root, Object.keys(files), container);
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    rmSync(container, { recursive: true, force: true });
  }
}

function delta(path: string): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType: "modified" }], directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

test("a go.work-only repository passes the observe eligibility gate", async () => {
  await fixture({}, root => {
    assert.deepEqual(classifyRepositoryProject(root), { capable: true, reason: "Go module or workspace (package-level analysis)" });
  });
});

for (const changed of ["a/a.go", "b/b.go"]) {
  test(`a Go workspace change in ${changed} selects and executes only the reaching packages`, { skip }, async () => {
    const content = changed === "a/a.go" ? "package a\nfunc Value() int { return 2 }\n"
      : 'package b\nimport "example.com/a"\nfunc Value() int { return a.Value() + 1 }\n';
    await fixture({ [changed]: content }, async (root, files, container) => {
      const before = files.map(file => readFileSync(join(root, file), "utf8"));
      const inventory = readdirSync(root, { recursive: true }).sort();
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers, []);
      assert.deepEqual(files.map(file => readFileSync(join(root, file), "utf8")), before);
      assert.deepEqual(readdirSync(root, { recursive: true }).sort(), inventory, "metadata analysis wrote files into the checkout");
      const change = delta(changed);
      const impact = new ImpactAnalyzer().analyze(change, graph, graph.profile);
      const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: change, impact, profile: graph.profile });
      assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
      const expected = changed === "a/a.go" ? ["a/a_test.go", "b/b_test.go"] : ["b/b_test.go"];
      assert.deepEqual([...plan.selectedTests].sort(), expected);
      assert.ok(plan.skippedTests.includes("b/unrelated/value_test.go"));
      assert.equal(plan.commandSpecs.length, 1);
      const command = plan.commandSpecs[0]!;
      assert.equal(command.env?.GOWORK, "");
      assert.equal(command.env?.GONOPROXY, "none");
      assert.equal(command.env?.GOVCS, "*:off");
      assert.ok(!commandSpecToString(command).includes(root));
      assert.ok(!JSON.stringify(command).includes(JSON.stringify(root).slice(1, -1)));
      assert.equal(command.env?.GO111MODULE, "on");
      assert.deepEqual(command.args, ["test", "-mod=readonly", "-json", "-count=1", ...(changed === "a/a.go" ? ["./a", "./b"] : ["./b"])]);
      // Reuse the serialized plan in a different checkout while the old checkout still exists.
      // Make the old checkout pass: executing against it would miss the new checkout's failures.
      const relocated = join(container, "relocated");
      cpSync(root, relocated, { recursive: true });
      writeFileSync(join(root, changed), tree[changed as keyof typeof tree]);
      const reused = JSON.parse(JSON.stringify(command)) as typeof command;
      const executed = spawnSync(reused.executable, reused.args, {
        cwd: relocated, env: { ...process.env, GOWORK: join(root, "go.work"), GO111MODULE: "off", ...reused.env }, encoding: "utf8", timeout: 60_000, windowsHide: true,
      });
      assert.equal(executed.error, undefined);
      assert.equal(executed.status, 1, executed.stderr);
      const outcome = parseGoTestOutput(executed.stdout);
      assert.deepEqual(outcome?.failedNames, changed === "a/a.go" ? ["example.com/a/TestA", "example.com/b/TestB"] : ["example.com/b/TestB"]);
    });
  });
}

function cachedWorkspaceDependency(source: string) {
  const modulePath = "example.com/shared";
  const version = "v1.0.0";
  const manifest = `module ${modulePath}\n\ngo 1.24\n`;
  const hash = (files: Record<string, string>) => {
    const rows = Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([name, contents]) =>
      `${createHash("sha256").update(contents).digest("hex")}  ${name}\n`);
    return `h1:${createHash("sha256").update(rows.join("")).digest("base64")}`;
  };
  const zipHash = hash({ [`${modulePath}@${version}/go.mod`]: manifest, [`${modulePath}@${version}/shared.go`]: source });
  const sums = `${modulePath} ${version} ${zipHash}\n${modulePath} ${version}/go.mod ${hash({ "go.mod": manifest })}\n`;
  const seed = (cache: string) => {
    const files = {
      [`${modulePath}@${version}/go.mod`]: manifest,
      [`${modulePath}@${version}/shared.go`]: source,
      [`cache/download/${modulePath}/@v/${version}.mod`]: manifest,
      [`cache/download/${modulePath}/@v/${version}.info`]: JSON.stringify({ Version: version, Time: "2020-01-01T00:00:00Z" }),
      [`cache/download/${modulePath}/@v/${version}.ziphash`]: zipHash,
    };
    for (const [path, contents] of Object.entries(files)) {
      const file = join(cache, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
    }
    process.env.GOMODCACHE = cache;
  };
  return { modulePath, require: `require ${modulePath} ${version}\n`, sums, seed };
}

test("a Go workspace with cached external dependencies selects and executes without changing manifests", { skip }, async () => {
  const { modulePath, require, sums, seed } = cachedWorkspaceDependency("package shared\nconst Value = 1\n");
  await fixture({
    "go.work.sum": sums,
    "a/go.mod": tree["a/go.mod"] + `\n${require}`,
    "b/go.mod": tree["b/go.mod"].replace("require example.com/a v0.0.0\n", require),
    "a/a.go": `package a\nimport "${modulePath}"\nfunc Value() int { return shared.Value + 1 }\n`,
    "b/b.go": `package b\nimport ("example.com/a"; "${modulePath}")\nfunc Value() int { return a.Value() + shared.Value - 1 }\n`,
  }, async (root, files, container) => {
    seed(join(container, "module-cache"));
    const inventory = readdirSync(root, { recursive: true }).sort();
    const contents = () => files.map(file => readFileSync(join(root, file), "utf8"));
    const before = contents();
    const change = delta("a/a.go");
    const plan = async () => {
      const graph = await buildDependencyGraph({ repoPath: root });
      const impact = new ImpactAnalyzer().analyze(change, graph, graph.profile);
      return new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: change, impact, profile: graph.profile });
    };
    const warm = await plan();
    assert.equal(warm.mode, "SELECTIVE", warm.fallbackReasons.join("; "));
    assert.deepEqual(warm.selectedTests, ["a/a_test.go", "b/b_test.go"]);
    assert.deepEqual(contents(), before);
    assert.deepEqual(readdirSync(root, { recursive: true }).sort(), inventory);
    assert.equal(warm.commandSpecs.length, 1);
    const command = warm.commandSpecs[0]!;
    assert.equal(command.env?.GOPROXY, "off");
    assert.equal(command.env?.GOWORK, "");
    const executed = spawnSync(command.executable, command.args, {
      cwd: root, env: { ...process.env, ...command.env }, encoding: "utf8", timeout: 60_000, windowsHide: true,
    });
    assert.equal(executed.error, undefined);
    assert.equal(executed.status, 1, executed.stderr);
    assert.deepEqual(parseGoTestOutput(executed.stdout)?.failedNames, ["example.com/a/TestA", "example.com/b/TestB"]);
    assert.deepEqual(contents(), before);
    assert.deepEqual(readdirSync(root, { recursive: true }).sort(), inventory);

    writeFileSync(join(root, "go.work.sum"), "");
    const incomplete = await plan();
    assert.equal(incomplete.mode, "FULL");
    assert.match(incomplete.fallbackReasons.join("; "), /workspace checksums/);
    assert.equal(readFileSync(join(root, "go.work.sum"), "utf8"), "");
    assert.deepEqual(readdirSync(root, { recursive: true }).sort(), inventory);

    writeFileSync(join(root, "go.work.sum"), sums);
    process.env.GOMODCACHE = join(container, "empty-cache");
    const cold = await plan();
    assert.equal(cold.mode, "FULL");
    assert.match(cold.fallbackReasons.join("; "), /metadata unavailable.*offline/);
    assert.deepEqual(contents(), before);
    assert.deepEqual(readdirSync(root, { recursive: true }).sort(), inventory);
  });
});

for (const recompiled of [false, true]) test(`a cached external dependency that imports a workspace package requires full validation${recompiled ? " when recompiled for a test" : ""}`, { skip }, async () => {
  const { modulePath, require, sums, seed } = cachedWorkspaceDependency(
    'package shared\nimport "example.com/a"\nfunc Value() int { return a.Value() }\n',
  );
  await fixture({
    "go.work.sum": sums,
    "b/go.mod": tree["b/go.mod"].replace("require example.com/a v0.0.0\n", require),
    "b/b.go": `package b\nimport "${modulePath}"\nfunc Value() int { return shared.Value() }\n`,
    // b's own test makes Go list shared only as "shared [b.test]", importing "a [b.test]".
    ...(recompiled ? {
      "a/a.go": 'package a\nimport "example.com/b"\nfunc Value() int { return b.Value() }\n',
      "b/b.go": "package b\nfunc Value() int { return 1 }\n",
      "b/external_test.go": `package b_test\nimport "${modulePath}"\nvar _ = shared.Value\n`,
    } : {}),
  }, (root, files, container) => {
    seed(join(container, "module-cache"));
    const result = goAdapter.analyze({ repoPath: root, files, profile: analyzeRepository({ repoPath: root }) });
    assert.deepEqual(result.blockers, ["Go external dependency imports a workspace package; full validation required"]);
  });
});

const unsupported: Array<{ name: string; files: Record<string, string>; reason: string }> = [
  { name: "empty workspace", files: { "go.work": "go 1.24\n" }, reason: "no declared modules" },
  { name: "duplicate module paths", files: { "b/go.mod": "module example.com/a\n\ngo 1.24\n" }, reason: "duplicate modules" },
  { name: "external use directory", files: { "go.work": workspace.replace("./b", "../outside") }, reason: "outside the repository" },
  { name: "workspace replacement", files: { "go.work": workspace + "replace example.com/a => ../outside\n" }, reason: "workspace replacements" },
  { name: "module replacement", files: { "b/go.mod": tree["b/go.mod"] + "replace example.com/a => ../a\n" }, reason: "module replacements" },
  { name: "undeclared module", files: { "c/go.mod": "module example.com/c\n\ngo 1.24\n", "c/c.go": "package c\n" }, reason: "undeclared modules" },
  { name: "missing workspace module", files: { "go.work": workspace.replace("./b", "./missing") }, reason: "Go metadata unavailable" },
  { name: "root-module scope", files: { "diffci.json": '{"go":{"scope":"root-module"}}\n' }, reason: "root-module scope" },
  { name: "unresolved import", files: { "b/b.go": 'package b\nimport _ "example.invalid/missing"\n' }, reason: "Go metadata unavailable" },
];
for (const item of unsupported) {
  test(`Go workspace ${item.name} retains full-validation fallback`, { skip }, async () => {
    await fixture(item.files, (root, files) => {
      const result = goAdapter.analyze({ repoPath: root, files, profile: analyzeRepository({ repoPath: root }) });
      assert.ok(result.blockers.some(reason => reason.includes(item.reason)), result.blockers.join("; "));
    });
  });
}

test("Go workspace use paths cannot escape through a directory link", { skip }, async () => {
  await fixture({ "go.work": workspace.replace("./b", "./linked") }, (root, files, container) => {
    const outside = join(container, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "go.mod"), "module example.com/outside\n\ngo 1.24\n");
    symlinkSync(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    const result = goAdapter.analyze({ repoPath: root, files, profile: analyzeRepository({ repoPath: root }) });
    assert.ok(result.blockers.some(reason => reason.includes("outside the repository")), result.blockers.join("; "));
  });
});

for (const file of ["go.work", "go.work.sum"]) {
  test(`Go workspace ${file} changes still produce a full plan`, { skip }, async () => {
    await fixture({ "go.work.sum": "" }, async root => {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
      git("init"); git("config", "user.name", "Core Test"); git("config", "user.email", "test@example.invalid");
      git("config", "commit.gpgsign", "false"); git("add", "."); git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(root, file), file === "go.work" ? workspace + "// updated\n" : "\n");
      git("add", "."); git("commit", "-m", "change workspace configuration");
      const { plan } = await analyzeCheckout({ repoPath: root, base, head: git("rev-parse", "HEAD") });
      assert.equal(plan.mode, "FULL");
      assert.equal(plan.safety.fallbackRequired, true);
      assert.deepEqual(plan.skippedTests, []);
    });
  });
}
