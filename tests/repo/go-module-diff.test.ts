// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { analyzeCheckout } from "../../src/analyze.js";
import { goModuleChange } from "../../src/repo/go-module-diff.js";
import { goAdapter } from "../../src/repo/adapters/go.js";
import { analyzeGitDelta } from "../../src/git/git-diff.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { repositoryFileReader } from "../../src/repo/file-references.js";

const skip = spawnSync("go", ["version"], { windowsHide: true, timeout: 10_000 }).status === 0 ? false : "go is not installed";
const modulePath = "github.com/fixture/value";
const transitive = "github.com/fixture/transitive";
const independent = "github.com/fixture/independent";
const manifest = (version: string) => `module example.com/project\n\ngo 1.16\n\nrequire ${modulePath} ${version}\n`;
function write(root: string, path: string, contents: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), contents);
}
function hash(files: Record<string, string>): string {
  const rows = Object.keys(files).sort().map(path => `${createHash("sha256").update(files[path]!).digest("hex")}  ${path}\n`).join("");
  return `h1:${createHash("sha256").update(rows).digest("base64")}`;
}

async function fixture(run: (f: { root: string; cache: string; proxy: string; baseSum: string; headSum: string; git: (...args: string[]) => string }) => Promise<void> | void,
  options: { transitive?: boolean; reader?: string; testOnly?: boolean; embed?: boolean; baseMetadataOnProxy?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "diffci-go-version-test-"));
  const root = join(directory, "repo"), cache = join(directory, "cache"), proxy = join(directory, "proxy");
  const keys = ["GOMODCACHE", "GOENV", "GOFLAGS", "GO111MODULE", "GOTOOLCHAIN", "CGO_ENABLED", "GONOPROXY", "GOPROXY", "GOSUMDB", "GOWORK"];
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const checksums: Record<string, string> = {};
  try {
    for (const path of options.transitive ? [modulePath, transitive, independent] : [modulePath]) {
      for (const version of path === independent ? ["v1.0.0"] : ["v1.0.0", "v1.1.0"]) {
        const usesTransitive = options.transitive && path !== transitive;
        const mod = `module ${path}\n\ngo 1.16\n${usesTransitive ? `\nrequire ${transitive} ${version}\n` : ""}`;
        const source = `package value\n${usesTransitive ? `import dep "${transitive}"\nfunc Value() int { return dep.Value() }\n` : `func Value() int { return ${version === "v1.0.0" ? 1 : 2} }\n`}`;
        const files = { "go.mod": mod, "value.go": source };
        const proxyOnly = options.baseMetadataOnProxy && version === "v1.0.0";
        const metadata = proxyOnly ? proxy : join(cache, "cache/download");
        const zipHash = hash(Object.fromEntries(Object.entries(files).map(([name, content]) => [`${path}@${version}/${name}`, content])));
        write(metadata, `${path}/@v/${version}.mod`, mod);
        write(metadata, `${path}/@v/${version}.info`, JSON.stringify({ Version: version, Time: "2020-01-01T00:00:00Z" }));
        if (!proxyOnly) {
          for (const [name, content] of Object.entries(files)) write(cache, `${path}@${version}/${name}`, content);
          write(metadata, `${path}/@v/${version}.ziphash`, zipHash);
        }
        checksums[`${path} ${version}`] = `${path} ${version} ${zipHash}\n${path} ${version}/go.mod ${hash({ "go.mod": mod })}\n`;
      }
    }
    Object.assign(process.env, { GOMODCACHE: cache, GOENV: "off", GOFLAGS: "", GO111MODULE: "on", GOTOOLCHAIN: "local", CGO_ENABLED: "0", GOPROXY: "off", GOSUMDB: "off", GOWORK: "off", GONOPROXY: "none" });
    write(root, "go.mod", manifest("v1.0.0"));
    const baseSum = Object.entries(checksums).filter(([key]) => key.endsWith("v1.0.0")).map(([, value]) => value).join("");
    const headSum = Object.entries(checksums).filter(([key]) => key.endsWith("v1.1.0")).map(([, value]) => value).join("");
    write(root, "go.sum", baseSum);
    write(root, "a/value.go", options.testOnly ? "package a\n" : `package a\nimport dep "${modulePath}"\nfunc Value() int { return dep.Value() }\n`);
    write(root, "a/value_test.go", options.testOnly
      ? `package a\nimport ("testing"; dep "${modulePath}")\nfunc TestValue(t *testing.T) { if dep.Value() != 1 { t.Fatal("changed") } }\n`
      : 'package a\nimport "testing"\nfunc TestValue(t *testing.T) { if Value() != 1 { t.Fatal("changed") } }\n');
    write(root, "b/value.go", options.transitive ? `package b\nimport dep "${independent}"\nfunc Value() int { return dep.Value() }\n` : "package b\nconst Value = 1\n");
    write(root, "b/value_test.go", options.reader ? `package b\nimport ("testing"; "os")\nfunc TestValue(t *testing.T) { _, err := os.ReadFile("../${options.reader}"); if err != nil { t.Fatal(err) } }\n` : 'package b\nimport "testing"\nfunc TestValue(t *testing.T) {}\n');
    write(root, "c/value.go", "package c\nconst Value = 1\n");
    write(root, "c/value_test.go", 'package c\nimport "testing"\nfunc TestValue(t *testing.T) {}\n');
    if (options.embed) write(root, "root_test.go", 'package project\nimport (_ "embed"; "testing")\n//go:embed go.mod\nvar contents string\nfunc TestManifest(t *testing.T) { if contents == "" { t.Fatal("empty") } }\n');
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.com");
    await run({ root, cache, proxy, baseSum, headSum, git });
  } finally {
    for (const key of keys) { if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key]; }
    assert.equal(dirname(directory), tmpdir());
    rmSync(directory, { recursive: true, force: true });
  }
}

async function bump(f: { root: string; baseSum: string; headSum: string; git: (...args: string[]) => string }, keepSums = false) {
  if (keepSums) {
    write(f.root, "go.sum", f.baseSum + f.headSum);
    write(f.root, "go.mod", manifest("v1.0.0") + `\nrequire ${independent} v1.0.0\n`);
  }
  f.git("add", "."); f.git("commit", "-qm", "base");
  const base = f.git("rev-parse", "HEAD");
  write(f.root, "go.mod", manifest("v1.1.0") + (keepSums ? `\nrequire ${independent} v1.0.0\n` : ""));
  if (!keepSums) write(f.root, "go.sum", f.headSum);
  f.git("add", "."); f.git("commit", "-qm", "bump");
  const before = [readFileSync(join(f.root, "go.mod"), "utf8"), readFileSync(join(f.root, "go.sum"), "utf8")];
  const result = await analyzeCheckout({ repoPath: f.root, base, head: "HEAD" });
  assert.equal(f.git("status", "--porcelain"), "");
  assert.deepEqual([readFileSync(join(f.root, "go.mod"), "utf8"), readFileSync(join(f.root, "go.sum"), "utf8")], before);
  return result;
}

test("Go version bump selects its importer and executes the newly failing test offline", { skip }, async () => {
  await fixture(async f => {
    const { plan } = await bump(f);
    assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
    assert.deepEqual(plan.selectedTests, ["a/value_test.go"]);
    const command = plan.commandSpecs[0]!;
    assert.equal(command.env?.GOWORK, "off");
    assert.equal(command.env?.GONOPROXY, "none");
    assert.equal(command.env?.GOVCS, "*:off");
    const output = spawnSync(command.executable, command.args, { cwd: f.root, env: { ...process.env, ...command.env }, encoding: "utf8", windowsHide: true, timeout: 60_000 });
    assert.equal(output.error, undefined);
    assert.equal(output.status, 1, output.stderr);
    assert.match(output.stdout, /changed/);
  });
});

test("Go transitive build-list changes reach independent importers even with unchanged go.sum", { skip }, async () => {
  await fixture(async f => {
    const { plan } = await bump(f, true);
    assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
    assert.deepEqual([...plan.selectedTests].sort(), ["a/value_test.go", "b/value_test.go"]);
  }, { transitive: true });
});

for (const reader of ["go.mod", "go.sum"]) test(`Go ${reader} readers remain selected`, { skip }, async () => {
  await fixture(async f => {
    const { plan } = await bump(f);
    assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
    assert.deepEqual([...plan.selectedTests].sort(), ["a/value_test.go", "b/value_test.go"]);
  }, { reader });
});

test("Go test-only imports are included in dependency attribution", { skip }, async () => {
  await fixture(async f => {
    const { plan } = await bump(f);
    assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
    assert.deepEqual(plan.selectedTests, ["a/value_test.go"]);
  }, { testOnly: true });
});

test("Go embedded manifests retain their metadata owners", { skip }, async () => {
  await fixture(async f => {
    const { plan } = await bump(f);
    assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
    assert.deepEqual([...plan.selectedTests].sort(), ["a/value_test.go", "root_test.go"]);
  }, { embed: true });
});

for (const edit of ["\ngo 1.17\n", "\ntoolchain go1.26.0\n", `\nreplace ${modulePath} => ../replacement\n`, `\nexclude ${modulePath} v1.0.0\n`, "\nretract v1.0.0\n", "\ngodebug default=go1.24\n", "\nrequire example.com/another v1.0.0\n"]) {
  test(`Go non-version manifest edit retains fallback: ${edit.trim()}`, { skip }, async () => {
    await fixture(f => {
      const head = edit.trim() === "go 1.17" ? manifest("v1.1.0").replace("go 1.16", "go 1.17") : manifest("v1.1.0") + edit;
      assert.equal(goModuleChange(f.root, manifest("v1.0.0"), head, f.baseSum, f.headSum), undefined);
    });
  });
}

test("Go checksum-only changes, unrelated checksums and immutable checksum rewrites retain fallback", { skip }, async () => {
  await fixture(f => {
    assert.equal(goModuleChange(f.root, manifest("v1.0.0"), manifest("v1.0.0"), f.baseSum, f.headSum), undefined);
    assert.equal(goModuleChange(f.root, manifest("v1.0.0"), manifest("v1.1.0"), f.baseSum, f.headSum + `example.com/unknown v1.0.0 h1:AAAA\n`), undefined);
    assert.equal(goModuleChange(f.root, manifest("v1.0.0"), manifest("v1.1.0"), f.baseSum + f.headSum, f.baseSum.replace(/h1:[^\n]+/, "h1:AAAA") + f.headSum), undefined);
  });
});

test("Go missing offline module metadata retains the full run", { skip }, async () => {
  await fixture(async f => {
    process.env.GOMODCACHE = join(f.cache, "missing");
    const { plan } = await bump(f);
    assert.equal(plan.mode, "FULL");
  });
});

test("Go base metadata preparation restores selection from a head-only cache without source archives (#539)", { skip }, async () => {
  await fixture(async f => {
    const baseCacheEntry = join(f.cache, `cache/download/${modulePath}/@v/v1.0.0`);
    // A configured proxy can serve the base metadata, but analysis must still stay offline.
    process.env.GOPROXY = pathToFileURL(f.proxy).href;
    const { base, head, plan: cold } = await bump(f);
    assert.equal(cold.mode, "FULL");
    assert.equal(existsSync(`${baseCacheEntry}.mod`), false);

    const preparation = join(dirname(f.root), "prepare-base");
    for (const file of ["go.mod", "go.sum"]) write(preparation, file, `${f.git("show", `${base}:${file}`)}\n`);
    execFileSync("go", ["list", "-m", "-mod=readonly", "-json", "all"], {
      cwd: preparation, windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(existsSync(`${baseCacheEntry}.mod`), true);
    assert.equal(existsSync(`${baseCacheEntry}.zip`), false);
    assert.equal(existsSync(join(f.cache, `${modulePath}@v1.0.0`)), false);

    const { plan: warm } = await analyzeCheckout({ repoPath: f.root, base, head });
    assert.equal(warm.mode, "SELECTIVE", warm.fallbackReasons.join("; "));
    assert.deepEqual(warm.selectedTests, ["a/value_test.go"]);
    assert.equal(f.git("status", "--porcelain"), "");
    assert.equal(readFileSync(join(f.root, "go.mod"), "utf8"), manifest("v1.1.0"));
    assert.equal(readFileSync(join(f.root, "go.sum"), "utf8"), f.headSum);
    const reason = cold.fallbackReasons.find(item => item.startsWith("Missing offline Go base module metadata"));
    assert.match(reason ?? "", /go list -m -mod=readonly -json all/, cold.fallbackReasons.join("; "));
  }, { baseMetadataOnProxy: true });
});

for (const evidence of ["missing", "mismatched"]) test(`Go ${evidence} package dependency evidence retains full validation`, { skip }, async () => {
  const original = goAdapter.analyze;
  try {
    goAdapter.analyze = context => {
      const result = original.call(goAdapter, context);
      if (evidence === "missing") delete result.goModuleDependencies;
      else if (result.goModuleDependencies) result.goModuleDependencies.versions[modulePath] = "v0.0.0";
      return result;
    };
    await fixture(async f => assert.equal((await bump(f)).plan.mode, "FULL"));
  } finally { goAdapter.analyze = original; }
});

test("Go unresolved shell manifest readers retain the full run", { skip }, async () => {
  await fixture(async f => {
    write(f.root, "check.sh", "#!/bin/sh\ncat go.mod\n");
    const { plan } = await bump(f);
    assert.equal(plan.mode, "FULL");
  });
});

for (const extra of ["replace", "workspace", "nested", "checksum-only"]) test(`Go ${extra} change keeps executable planning conservative`, { skip }, async () => {
  await fixture(async f => {
    f.git("add", "."); f.git("commit", "-qm", "base");
    const base = f.git("rev-parse", "HEAD");
    write(f.root, "go.mod", manifest(extra === "checksum-only" ? "v1.0.0" : "v1.1.0") + (extra === "replace" ? `\nreplace ${modulePath} => ../replacement\n` : ""));
    write(f.root, "go.sum", f.baseSum + f.headSum);
    if (extra === "workspace") write(f.root, "go.work", "go 1.24\nuse .\n");
    if (extra === "nested") write(f.root, "tools/go.mod", "module example.com/tools\ngo 1.24\n");
    f.git("add", "."); f.git("commit", "-qm", "unsupported");
    const { plan } = await analyzeCheckout({ repoPath: f.root, base, head: "HEAD" });
    assert.equal(plan.mode, "FULL");
  });
});

test("Go module attribution preserves an independent workflow risk signal", { skip }, async () => {
  await fixture(async f => {
    const result = await bump(f);
    const delta = await analyzeGitDelta({ repoPath: f.root, baseSha: result.base, headSha: result.head });
    assert.ok(delta.success);
    assert.ok(delta.delta.analysis.goModuleChange);
    delta.delta.analysis.workflowChanged = true;
    delta.delta.analysis.signalPaths = { ...delta.delta.analysis.signalPaths, workflow: ["go.mod"] };
    const graph = await buildDependencyGraph({ repoPath: f.root });
    const impact = new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(f.root) });
    assert.ok(impact.fallbackReasons.some(reason => reason.startsWith("CI workflow definition(s) changed")));
  });
});
