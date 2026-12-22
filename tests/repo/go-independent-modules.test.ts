// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";
import { goAdapter } from "../../src/repo/adapters/go.js";
import { analyzeRepository } from "../../src/repo/analyzer.js";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";

const skip = spawnSync("go", ["version"], { timeout: 10_000, windowsHide: true }).status === 0 ? false : "go is not installed";
const tree: Record<string, string> = {
  "go.mod": "module example.com/project\n\ngo 1.24\n",
  "value.go": "package project\nfunc Value() int { return 1 }\n",
  "value_test.go": 'package project\nimport "testing"\nfunc TestValue(t *testing.T) { if Value() != 1 { t.Fatal("changed root") } }\n',
  "tools/go.mod": "module example.com/tools\n\ngo 1.24\n",
  "tools/value.go": "package tools\nfunc Value() int { return 1 }\n",
  "tools/value_test.go": 'package tools\nimport "testing"\nfunc TestValue(t *testing.T) { if Value() != 1 { t.Fatal("changed tools") } }\n',
  "tools/sub/value.go": 'package sub\nimport "example.com/tools"\nfunc Value() int { return tools.Value() }\n',
  "tools/sub/value_test.go": 'package sub\nimport "testing"\nfunc TestValue(t *testing.T) { if Value() != 1 { t.Fatal("changed sub") } }\n',
  "tools/unrelated/value.go": "package unrelated\nconst Value = 1\n",
  "tools/unrelated/value_test.go": 'package unrelated\nimport "testing"\nfunc TestValue(t *testing.T) {}\n',
};

function write(root: string, path: string, contents: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), contents);
}

async function fixture(extra: Record<string, string>, run: (root: string, files: string[], container: string) => Promise<void> | void) {
  const container = mkdtempSync(join(tmpdir(), "diffci-go-independent-")), root = join(container, "repo");
  const keys = ["GOENV", "GOFLAGS", "GOOS", "GOARCH", "CGO_ENABLED", "GOTOOLCHAIN", "GOWORK", "GO111MODULE", "GOMODCACHE"];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const files = { ...tree, ...extra };
  try {
    for (const [path, contents] of Object.entries(files)) write(root, path, contents);
    Object.assign(process.env, { GOENV: "off", GOFLAGS: "", CGO_ENABLED: "0", GOTOOLCHAIN: "local", GOWORK: "off", GO111MODULE: "on", GOMODCACHE: join(container, "cache") });
    delete process.env.GOOS; delete process.env.GOARCH;
    await run(root, Object.keys(files), container);
  } finally {
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    assert.equal(dirname(container), tmpdir());
    rmSync(container, { recursive: true, force: true });
  }
}

async function plan(root: string, changes: Record<string, string>) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.com"); git("config", "commit.gpgsign", "false");
  git("add", "."); git("commit", "-qm", "base"); const base = git("rev-parse", "HEAD");
  for (const [path, contents] of Object.entries(changes)) write(root, path, contents);
  git("add", "."); git("commit", "-qm", "change");
  // Git maintenance may create/remove lock files after commit. Only checkout files are analysis inputs.
  const inventory = () => readdirSync(root, { recursive: true, encoding: "utf8" }).map(path => path.replace(/\\/g, "/"))
    .filter(path => path !== ".git" && !path.startsWith(".git/")).sort();
  const before = inventory();
  const result = await analyzeCheckout({ repoPath: root, base, head: "HEAD" });
  assert.equal(git("status", "--porcelain"), "");
  assert.deepEqual(inventory(), before);
  return result.plan;
}

for (const changed of ["value.go", "tools/value.go", "tools/sub/value.go"]) {
  test(`independent modules select and execute only owners of ${changed}`, { skip }, async () => {
    await fixture({}, async (root, _files, container) => {
      const modified = tree[changed]!.replace("return 1", "return 2").replace("return tools.Value()", "return tools.Value() + 1");
      const result = await plan(root, { [changed]: modified });
      assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
      const expected = changed === "value.go" ? ["value_test.go"] : changed === "tools/value.go" ? ["tools/sub/value_test.go", "tools/value_test.go"] : ["tools/sub/value_test.go"];
      assert.deepEqual([...result.selectedTests].sort(), expected);
      assert.equal(result.commandSpecs.length, 1);
      const command = JSON.parse(JSON.stringify(result.commandSpecs[0]!)) as typeof result.commandSpecs[number];
      assert.deepEqual(command.args, changed === "value.go" ? ["test", "-mod=readonly", "-json", "-count=1", "."]
        : ["-C", "tools", "test", "-mod=readonly", "-json", "-count=1", ...(changed === "tools/value.go" ? [".", "./sub"] : ["./sub"])]);
      assert.equal(command.env?.GOWORK, "off"); assert.equal(command.env?.GO111MODULE, "on");
      assert.equal(command.env?.GONOPROXY, "none"); assert.equal(command.env?.GOVCS, "*:off");
      const relocated = join(container, "relocated");
      cpSync(root, relocated, { recursive: true, filter: source => source !== join(root, ".git") });
      write(root, changed, tree[changed]!);
      const output = spawnSync(command.executable, command.args, { cwd: relocated, env: { ...process.env, GOWORK: join(root, "missing.work"), GO111MODULE: "off", ...command.env }, encoding: "utf8", windowsHide: true, timeout: 60_000 });
      assert.equal(output.error, undefined); assert.equal(output.status, 1, output.stderr); assert.match(output.stdout, /changed/);
    });
  });
}

test("root and nested module changes produce separate portable command groups", { skip }, async () => {
  await fixture({}, async root => {
    const result = await plan(root, { "value.go": tree["value.go"]!.replace("return 1", "return 2"), "tools/value.go": tree["tools/value.go"]!.replace("return 1", "return 2") });
    assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
    assert.deepEqual([...result.selectedTests].sort(), ["tools/sub/value_test.go", "tools/value_test.go", "value_test.go"]);
    assert.equal(result.commandSpecs.length, 2);
    assert.deepEqual(result.commandSpecs.map(command => command.args.slice(0, 2)), [["test", "-mod=readonly"], ["-C", "tools"]]);
  });
});

test("a deeper independent module owns its files exactly once", { skip }, async () => {
  await fixture({ "tools/extra/go.mod": "module example.com/extra\n\ngo 1.24\n", "tools/extra/value.go": "package extra\nfunc Value() int { return 1 }\n", "tools/extra/value_test.go": 'package extra\nimport "testing"\nfunc TestValue(t *testing.T) {}\n' }, async root => {
    const result = await plan(root, { "tools/extra/value.go": "package extra\nfunc Value() int { return 2 }\n" });
    assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
    assert.deepEqual(result.selectedTests, ["tools/extra/value_test.go"]);
    assert.deepEqual(result.commandSpecs[0]!.args, ["-C", "tools/extra", "test", "-mod=readonly", "-json", "-count=1", "."]);
  });
});

for (const changed of ["value.go", "tools/value.go"]) {
  test(`local replacement selects and executes affected modules for ${changed} (#537)`, { skip }, async () => {
    await fixture({
      "tools/go.mod": tree["tools/go.mod"] + "\nrequire example.com/project v0.0.0\nreplace example.com/project => ../\n",
      "tools/value.go": 'package tools\nimport "example.com/project"\nfunc Value() int { return project.Value() }\n',
      "unrelated/value.go": "package unrelated\nconst Value = 1\n",
      "unrelated/value_test.go": 'package unrelated\nimport "testing"\nfunc TestUnrelated(t *testing.T) {}\n',
    }, async (root, _files, container) => {
      const modified = changed === "value.go" ? tree[changed]!.replace("return 1", "return 2")
        : 'package tools\nimport "example.com/project"\nfunc Value() int { return project.Value() + 1 }\n';
      const result = await plan(root, { [changed]: modified });
      assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
      const expected = ["tools/sub/value_test.go", "tools/value_test.go", ...(changed === "value.go" ? ["value_test.go"] : [])];
      assert.deepEqual([...result.selectedTests].sort(), expected);
      const tools = ["-C", "tools", "test", "-mod=readonly", "-json", "-count=1", ".", "./sub"];
      assert.deepEqual(result.commandSpecs.map(command => command.args), changed === "value.go"
        ? [["test", "-mod=readonly", "-json", "-count=1", "."], tools] : [tools]);
      const relocated = join(container, "relocated");
      cpSync(root, relocated, { recursive: true, filter: source => source !== join(root, ".git") });
      for (const command of result.commandSpecs) {
        const output = spawnSync(command.executable, command.args, { cwd: relocated, env: { ...process.env, ...command.env }, encoding: "utf8", windowsHide: true, timeout: 60_000 });
        assert.equal(output.error, undefined);
        assert.equal(output.status, 1, output.stderr);
        assert.match(output.stdout, command.args[0] === "-C" ? /changed tools/ : /changed root/);
      }
    });
  });
}

for (const changed of ["helper/h.go", "leaf/value.go"]) {
  test(`a recompiled test-only replacement selects the test when ${changed} changes (#537)`, { skip }, async () => {
    const helper = 'package helper\nimport ("example.com/project/leaf"; "example.com/tools/q")\nfunc Value() int { return leaf.Value() + q.Value() }\n';
    const leaf = "package leaf\nfunc Value() int { return 1 }\n";
    await fixture({
      "go.mod": tree["go.mod"] + "\nrequire example.com/tools v0.0.0\nreplace example.com/tools => ./tools\n",
      "tools/go.mod": tree["tools/go.mod"] + "\nrequire example.com/project v0.0.0\nreplace example.com/project => ../\n",
      "helper/h.go": helper,
      "leaf/value.go": leaf,
      "tools/q/q.go": "package q\nfunc Value() int { return 1 }\n",
      "tools/q/internal_test.go": 'package q\nimport "testing"\nfunc TestInternal(t *testing.T) {}\n',
      "tools/q/external_test.go": 'package q_test\nimport ("testing"; "example.com/project/helper")\nfunc TestHelper(t *testing.T) { if helper.Value() != 2 { t.Fatal("changed helper") } }\n',
    }, async root => {
      const modified = changed === "helper/h.go" ? helper.replace("q.Value()", "q.Value() + 1") : leaf.replace("return 1", "return 2");
      const result = await plan(root, { [changed]: modified });
      assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
      assert.deepEqual(result.selectedTests, ["tools/q/external_test.go", "tools/q/internal_test.go"]);
      const command = result.commandSpecs[0]!;
      assert.deepEqual(command.args, ["-C", "tools", "test", "-mod=readonly", "-json", "-count=1", "./q"]);
      const output = spawnSync(command.executable, command.args, { cwd: root, env: { ...process.env, ...command.env }, encoding: "utf8", windowsHide: true, timeout: 60_000 });
      assert.equal(output.error, undefined);
      assert.equal(output.status, 1, output.stderr);
      assert.match(output.stdout, /changed helper/);
    });
  });
}

test("transitive replacements are resolved in the importing module's build (#537)", { skip }, async () => {
  const shared = "package shared\nfunc Value() int { return 1 }\n";
  await fixture({
    "go.mod": tree["go.mod"] + "\nrequire example.com/shared v0.0.0\nreplace example.com/shared => ./one\n",
    "value.go": 'package project\nimport "example.com/shared"\nfunc Value() int { return shared.Value() }\n',
    "tools/go.mod": tree["tools/go.mod"] + "\nrequire example.com/project v0.0.0\nrequire example.com/shared v0.0.0 // indirect\n"
      + "replace example.com/project => ../\nreplace example.com/shared => ../two\n",
    "tools/value.go": 'package tools\nimport "example.com/project"\nfunc Value() int { return project.Value() }\n',
    "one/go.mod": "module example.com/one\n\ngo 1.24\n",
    "one/value.go": shared,
    "two/go.mod": "module example.com/two\n\ngo 1.24\n",
    "two/value.go": shared,
    "two/value_test.go": 'package shared\nimport "testing"\nfunc TestValue(t *testing.T) {}\n',
  }, async root => {
    const result = await plan(root, { "two/value.go": shared.replace("return 1", "return 2") });
    assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
    assert.deepEqual([...result.selectedTests].sort(), ["tools/sub/value_test.go", "tools/value_test.go", "two/value_test.go"]);
    assert.ok(result.skippedTests.includes("value_test.go"));
  });
});

const unsupported: Record<string, { files: Record<string, string>; reason: string }> = {
  "unresolved module": {
    files: { "tools/go.mod": tree["tools/go.mod"] + "require example.invalid/missing v1.0.0\n", "tools/value.go": 'package tools\nimport _ "example.invalid/missing"\n' },
    reason: "every module must resolve offline",
  },
  "replacement outside the repository": {
    files: { "tools/go.mod": tree["tools/go.mod"] + "replace example.com/project => ../../outside\n" },
    reason: "replacement must target another discovered module inside the repository",
  },
  "replacement that is not a module root": {
    files: { "tools/go.mod": tree["tools/go.mod"] + "replace example.com/project => ./sub\n" },
    reason: "replacement must target another discovered module inside the repository",
  },
  "versioned replacement": {
    files: { "tools/go.mod": tree["tools/go.mod"] + "replace example.com/project => example.com/elsewhere v1.0.0\n" },
    reason: "replacements must use relative local paths",
  },
  "duplicate module path": { files: { "tools/go.mod": tree["go.mod"]! }, reason: "require unique module paths and module mode" },
};
for (const [name, { files, reason }] of Object.entries(unsupported)) test(`independent ${name} retains full validation even for a root-only change`, { skip }, async () => {
  await fixture(files, async root => {
    const result = await plan(root, { "value.go": tree["value.go"]!.replace("return 1", "return 2") });
    assert.equal(result.mode, "FULL");
    assert.ok(result.fallbackReasons.some(fallback => fallback.includes(reason)), result.fallbackReasons.join("; "));
  });
});

for (const changed of ["tools/go.mod", "tools/go.sum"]) test(`independent ${changed} edits retain full validation`, { skip }, async () => {
  await fixture(changed.endsWith(".sum") ? { [changed]: "" } : {}, async root => {
    const result = await plan(root, { [changed]: changed.endsWith(".mod") ? tree[changed]! + "// changed\n" : "example.com/unused v1.0.0 h1:AAAA\n" });
    assert.equal(result.mode, "FULL");
  });
});

test("root-module scope keeps nested modules excluded", { skip }, async () => {
  await fixture({ "diffci.json": '{"go":{"scope":"root-module"}}\n' }, async root => {
    const result = await plan(root, { "value.go": tree["value.go"]!.replace("return 1", "return 2") });
    assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
    assert.deepEqual(result.selectedTests, ["value_test.go"]);
    assert.deepEqual(result.commandSpecs[0]!.args, ["test", "-mod=readonly", "-json", "-count=1", "."]);
  });
});

test("nested module directory links cannot escape the repository", { skip }, async () => {
  await fixture({}, (root, files, container) => {
    const outside = join(container, "outside"); write(outside, "go.mod", "module example.com/outside\n\ngo 1.24\n");
    symlinkSync(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    const result = goAdapter.analyze({ repoPath: root, files: [...files, "linked/go.mod"], profile: analyzeRepository({ repoPath: root }) });
    assert.ok(result.blockers.some(reason => reason.includes("outside the repository")), result.blockers.join("; "));
  });
});

test("nested module manifests cannot escape through a file link", { skip }, async t => {
  await fixture({}, (root, files, container) => {
    const outside = join(container, "outside.mod"); writeFileSync(outside, tree["tools/go.mod"]!);
    unlinkSync(join(root, "tools/go.mod"));
    try { symlinkSync(outside, join(root, "tools/go.mod"), "file"); }
    catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        t.skip("Windows requires file-symlink privileges; Linux CI exercises this case");
        return;
      }
      throw error;
    }
    const result = goAdapter.analyze({ repoPath: root, files, profile: analyzeRepository({ repoPath: root }) });
    assert.ok(result.blockers.some(reason => reason.includes("outside the repository")), result.blockers.join("; "));
  });
});

test("disabled module mode retains full validation", { skip }, async () => {
  await fixture({}, async root => {
    process.env.GO111MODULE = "off";
    const result = await plan(root, { "value.go": tree["value.go"]!.replace("return 1", "return 2") });
    assert.equal(result.mode, "FULL");
  });
});

test("module ownership and target mismatches cannot synthesize a command", async () => {
  await fixture({}, root => {
    const base = { ...analyzeRepository({ repoPath: root }), goTestPackages: { "tools/value_test.go": "./tools" }, goTestModules: { "tools/value_test.go": "tools" } };
    for (const module of ["../tools", "/tools", "C:/tools", "tools\\extra", "elsewhere", ""]) {
      const profile = { ...base, goTestModules: { "tools/value_test.go": module } };
      assert.ok(planSelectiveTestCommands(profile, ["tools/value_test.go"]).refusalReason);
    }
    const profile = { ...base, goTestPackages: { "tools/value_test.go": "./wrong" } };
    assert.ok(planSelectiveTestCommands(profile, ["tools/value_test.go"]).refusalReason);
  });
});

test("a published dependency matching another local module does not create a local edge", { skip }, async () => {
  await fixture({ "go.mod": tree["go.mod"] + "require example.com/tools v1.0.0\n", "value.go": 'package project\nimport "example.com/tools"\nfunc Value() int { return tools.Value() }\n' }, async (root, _files, container) => {
    const path = "example.com/tools", version = "v1.0.0", cache = join(container, "cache");
    const files = { "go.mod": tree["tools/go.mod"]!, "value.go": tree["tools/value.go"]! };
    const hash = (contents: Record<string, string>) => `h1:${createHash("sha256").update(Object.keys(contents).sort().map(name => `${createHash("sha256").update(contents[name]!).digest("hex")}  ${name}\n`).join("")).digest("base64")}`;
    for (const [name, content] of Object.entries(files)) write(cache, `${path}@${version}/${name}`, content);
    const zipHash = hash(Object.fromEntries(Object.entries(files).map(([name, content]) => [`${path}@${version}/${name}`, content])));
    write(cache, `cache/download/${path}/@v/${version}.mod`, files["go.mod"]);
    write(cache, `cache/download/${path}/@v/${version}.info`, JSON.stringify({ Version: version, Time: "2020-01-01T00:00:00Z" }));
    write(cache, `cache/download/${path}/@v/${version}.ziphash`, zipHash);
    write(root, "go.sum", `${path} ${version} ${zipHash}\n${path} ${version}/go.mod ${hash({ "go.mod": files["go.mod"] })}\n`);
    const result = await plan(root, { "tools/value.go": tree["tools/value.go"]!.replace("return 1", "return 2") });
    assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
    assert.deepEqual([...result.selectedTests].sort(), ["tools/sub/value_test.go", "tools/value_test.go"]);
    assert.ok(result.skippedTests.includes("value_test.go"));
  });
});
