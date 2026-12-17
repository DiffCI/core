// SPDX-License-Identifier: MIT
/** pnpm-lock.yaml attribution: snapshot closures, peer contexts, workspace importers and fail-closed cases. */
import { strict as assert } from "node:assert";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { parse, stringify } from "yaml";
import { analyzeGitDelta } from "../../src/git/git-diff.js";
import { repositoryFileReader } from "../../src/repo/file-references.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { pnpmChangedTrees, pnpmLockAffectedDependencies, pnpmLockImporters, pnpmDroppedWithoutBin, pnpmWorkspaceLockImpact } from "../../src/repo/pnpm-lockfile.js";

type Versions = Record<string, string>;
const integrity = (key: string) => ({ resolution: { integrity: `sha512-${key}` } });

/** A format 9.0 lockfile: `a -> shared`, `b`, and `c` with a resolved peer on `b`. */
function lock(versions: Versions = {}, extra: Record<string, unknown> = {}): string {
  const v = { a: "1.0.0", b: "1.0.0", c: "1.0.0", shared: "1.0.0", ...versions };
  const c = `c@${v.c}(b@${v.b})`;
  return stringify({
    lockfileVersion: "9.0",
    settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
    importers: { ".": { dependencies: {
      a: { specifier: "^1.0.0", version: v.a },
      b: { specifier: "^1.0.0", version: v.b },
      c: { specifier: "^1.0.0", version: `${v.c}(b@${v.b})` },
    } } },
    packages: {
      [`a@${v.a}`]: integrity(`a${v.a}`),
      [`b@${v.b}`]: integrity(`b${v.b}`),
      [`c@${v.c}`]: { ...integrity(`c${v.c}`), peerDependencies: { b: "^1" } },
      [`shared@${v.shared}`]: integrity(`shared${v.shared}`),
    },
    snapshots: {
      [`a@${v.a}`]: { dependencies: { shared: v.shared } },
      [`b@${v.b}`]: {},
      [c]: { dependencies: { b: v.b } },
      [`shared@${v.shared}`]: {},
    },
    ...extra,
  });
}

describe("pnpmLockAffectedDependencies", () => {
  const direct = ["a", "b", "c"];
  it("attributes a direct bump, and a peer bump to the package resolved against it", () => {
    assert.deepEqual(pnpmLockAffectedDependencies(lock(), lock({ b: "1.1.0" }), direct), ["b", "c"]);
  });
  it("attributes a transitive bump to every direct dependency that reaches it", () => {
    assert.deepEqual(pnpmLockAffectedDependencies(lock(), lock({ shared: "1.0.1" }), direct), ["a"]);
  });
  it("attributes a changed resolution with the same version", () => {
    const after = lock().replace("sha512-shared1.0.0", "sha512-republished");
    assert.deepEqual(pnpmLockAffectedDependencies(lock(), after, direct), ["a"]);
  });
  it("follows alias edges to the real package", () => {
    const aliased = lock().replace("shared: 1.0.0\n", "shared: shared@1.0.0\n");
    assert.deepEqual(pnpmLockAffectedDependencies(aliased, aliased.replaceAll("shared@1.0.0", "shared@1.0.1").replace("sha512-shared1.0.0", "sha512-shared1.0.1"), direct), ["a"]);
  });
  it("reports nothing for a semantic no-op", () => {
    assert.deepEqual(pnpmLockAffectedDependencies(lock(), lock() + "\n", direct), []);
  });
  it("returns undefined for what it does not model", () => {
    const cases: [string, string][] = [
      ["settings change", lock({}, { settings: { autoInstallPeers: false, excludeLinksFromLockfile: false } })],
      ["overrides", lock({}, { overrides: { shared: "1.0.0" } })],
      ["patched dependency", lock({}, { patchedDependencies: { shared: { hash: "x", path: "patches/shared.patch" } } })],
    ];
    for (const [name, after] of cases) assert.equal(pnpmLockAffectedDependencies(lock(), after, direct), undefined, name);
    const orphan = lock().replace("snapshots:\n", "snapshots:\n  orphan@1.0.0: {}\n").replace("packages:\n", "packages:\n  orphan@1.0.0:\n    resolution:\n      integrity: sha512-orphan\n");
    assert.equal(pnpmLockAffectedDependencies(lock(), orphan, direct), undefined, "orphan package");
    const workspace = lock().replace('importers:\n  ".":', 'importers:\n  packages/web: {}\n  ".":').replace("importers:\n  .:", "importers:\n  packages/web: {}\n  .:");
    assert.equal(pnpmLockAffectedDependencies(lock(), workspace, direct), undefined, "workspace importer");
    const linked = lock().replace("version: 1.0.0\n", "version: link:../a\n");
    assert.equal(pnpmLockAffectedDependencies(lock(), linked, direct), undefined, "link: dependency");
    const dangling = lock().replace("shared: 1.0.0\n", "shared: 9.9.9\n");
    assert.equal(pnpmLockAffectedDependencies(lock(), dangling, direct), undefined, "dangling edge");
    assert.equal(pnpmLockAffectedDependencies(lock().replace("lockfileVersion: \"9.0\"", "lockfileVersion: \"6.0\""), lock(), direct), undefined, "format 6.0");
    assert.equal(pnpmLockAffectedDependencies("importers: [", lock(), direct), undefined, "unparseable");
    assert.equal(pnpmLockAffectedDependencies(undefined, lock(), direct), undefined, "missing");
  });
});

describe("pnpmChangedTrees (#439)", () => {
  it("lists a bumped package and every package that reaches it, and nothing else", () => {
    assert.deepEqual(pnpmChangedTrees(lock(), lock({ shared: "1.0.1" })), ["a", "shared"]);
    assert.deepEqual(pnpmChangedTrees(lock(), lock({ b: "1.1.0" })), ["b", "c"]);
    assert.deepEqual(pnpmChangedTrees(lock(), lock() + "\n"), []);
  });
  it("counts an alias edge's installed name", () => {
    const aliased = lock().replace("shared: 1.0.0\n", "shared-alias: shared@1.0.0\n");
    const bumped = aliased.replaceAll("shared@1.0.0", "shared@1.0.1").replaceAll("shared@1.0.0:", "shared@1.0.1:").replace("sha512-shared1.0.0", "sha512-shared1.0.1");
    assert.ok(pnpmChangedTrees(aliased, bumped)?.includes("shared-alias"));
  });
  it("counts a name with more than one snapshot as changed, since pnpm picks which one it hoists", () => {
    const twoShared = (b: string) => stringify({
      lockfileVersion: "9.0",
      importers: { ".": { dependencies: { a: { specifier: "^1.0.0", version: "1.0.0" }, b: { specifier: "^1.0.0", version: b } } } },
      packages: { "a@1.0.0": integrity("a"), [`b@${b}`]: integrity(`b${b}`), "shared@1.0.0": integrity("s1"), "shared@2.0.0": integrity("s2") },
      snapshots: { "a@1.0.0": { dependencies: { shared: "1.0.0" } }, [`b@${b}`]: { dependencies: { shared: "2.0.0" } }, "shared@1.0.0": {}, "shared@2.0.0": {} },
    });
    // Only b moved, but which shared version a hoisting install exposes may follow it.
    assert.deepEqual(pnpmChangedTrees(twoShared("1.0.0"), twoShared("1.1.0")), ["b", "shared"]);
  });
  it("treats a workspace link name as changed and returns undefined for an unreadable lockfile", () => {
    assert.ok(pnpmChangedTrees(workspaceLock(), workspaceLock({ b: "1.1.0" }))?.includes("@fx/lib"));
    assert.equal(pnpmChangedTrees("importers: [", lock()), undefined);
  });
});

describe("pnpmDroppedWithoutBin (#504)", () => {
  // The root stops requesting b, which c still installs as its resolved peer.
  const requestDropped = (hasBin = false) => {
    const before = parse(lock()) as { importers: Record<string, { dependencies: Record<string, unknown> }>; packages: Record<string, Record<string, unknown>> };
    if (hasBin) before.packages["b@1.0.0"]!.hasBin = true;
    const after = structuredClone(before);
    delete after.importers["."]!.dependencies.b;
    return [stringify(before), stringify(after)] as const;
  };
  const withoutShared = (hasBin = false) => {
    const before = parse(lock()) as { packages: Record<string, Record<string, unknown>>; snapshots: Record<string, Record<string, unknown>> };
    if (hasBin) before.packages["shared@1.0.0"]!.hasBin = true;
    const after = structuredClone(before);
    delete after.packages["shared@1.0.0"]; delete after.snapshots["shared@1.0.0"]; after.snapshots["a@1.0.0"] = {};
    return [stringify(before), stringify(after)] as const;
  };
  it("lists a request no importer makes after the change, still installed or not, that had no executable", () => {
    assert.deepEqual(pnpmDroppedWithoutBin(...requestDropped()), ["b"], "b is still installed for c's peer");
    assert.deepEqual(pnpmDroppedWithoutBin(...withoutShared()), [], "shared was never requested");
    assert.deepEqual(pnpmDroppedWithoutBin(lock(), lock({ shared: "1.0.1" })), []);
  });
  it("leaves out a dropped request that had an executable, and an unreadable lockfile", () => {
    assert.deepEqual(pnpmDroppedWithoutBin(...requestDropped(true)), []);
    assert.equal(pnpmDroppedWithoutBin("importers: [", lock()), undefined);
  });
});

describe("pnpm dependency bumps end to end", () => {
  function write(dir: string, files: Record<string, string>) {
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
  }
  const manifest = (a = "^1.0.0", fields: Record<string, unknown> = {}) => JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" },
    dependencies: { a, b: "^1.0.0", c: "^1.0.0" }, ...fields }, null, 2);
  const files = {
    "package.json": manifest(),
    "pnpm-lock.yaml": lock(),
    "src/uses-a.js": `import a from "a";\nexport const value = a;\n`,
    "src/uses-a.test.js": `import { value } from "./uses-a.js";\nimport test from "node:test";\ntest("a", () => value);\n`,
    "src/uses-b.test.js": `import b from "b";\nimport test from "node:test";\ntest("b", () => b);\n`,
    "src/uses-c.test.js": `import c from "c";\nimport test from "node:test";\ntest("c", () => c);\n`,
    // package.json is still resolved by reference, as for npm: whoever reads it is selected too.
    "tests/manifest.test.js": `import { readFileSync } from "node:fs";\nimport test from "node:test";\ntest("m", () => readFileSync("package.json", "utf8"));\n`,
  };
  async function analyze(dir: string, change: Record<string, string>) {
    const baseSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    write(dir, change);
    execSync("git add -A && git commit --quiet -m head", { cwd: dir });
    const headSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    const delta = await analyzeGitDelta({ repoPath: dir, baseSha, headSha });
    assert.ok(delta.success);
    const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
    return { delta: delta.delta, impact: new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) }) };
  }
  async function inRepo(extra: Record<string, string>, body: (dir: string) => Promise<void>) {
    const dir = join(tmpdir(), `diffci-pnpm-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    try {
      execSync("git init --quiet && git config user.email t@diffci.local && git config user.name t && git config core.autocrlf false", { cwd: dir });
      write(dir, { ...files, ...extra });
      execSync("git add -A && git commit --quiet -m base", { cwd: dir });
      await body(dir);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it("selects the tests that import the bumped package and its peer dependents", async () => {
    await inRepo({}, async (dir) => {
      const peer = await analyze(dir, { "pnpm-lock.yaml": lock({ b: "1.1.0" }) });
      assert.deepEqual(peer.delta.analysis.changedDependencies, ["b", "c"]);
      assert.equal(peer.delta.analysis.dependencyLockfile, "pnpm-lock.yaml");
      assert.deepEqual(peer.impact.fallbackReasons, []);
      assert.deepEqual(peer.impact.affectedTests.map((t) => t.path), ["src/uses-b.test.js", "src/uses-c.test.js"]);
      const bump = await analyze(dir, { "package.json": manifest("^1.1.0"), "pnpm-lock.yaml": lock({ b: "1.1.0", a: "1.1.0" }).replace("specifier: ^1.0.0\n      version: 1.1.0", "specifier: ^1.1.0\n      version: 1.1.0") });
      assert.deepEqual(bump.delta.analysis.changedDependencies, ["a"]);
      assert.deepEqual(bump.impact.fallbackReasons, []);
      assert.deepEqual(bump.impact.affectedTests.map((t) => t.path), ["src/uses-a.test.js", "tests/manifest.test.js"]);
    });
  });

  it("needs no package.json reader for a request-only bump, but still does for a moved dependency", async () => {
    const bumpA = { "package.json": manifest("^1.1.0"), "pnpm-lock.yaml": lock({ a: "1.1.0" }).replace("specifier: ^1.0.0\n      version: 1.1.0", "specifier: ^1.1.0\n      version: 1.1.0") };
    await inRepo({ "tests/manifest.test.js": `import test from "node:test";\ntest("m", () => {});\n` }, async (dir) => {
      const bump = await analyze(dir, bumpA);
      assert.equal(bump.delta.analysis.packageJsonSpecifiersOnly, true);
      assert.deepEqual(bump.impact.fallbackReasons, []);
      assert.deepEqual(bump.impact.affectedTests.map((t) => t.path), ["src/uses-a.test.js"]);
      const moved = parse(lock({ a: "1.1.0" })) as { importers: Record<string, Record<string, Record<string, unknown>>> };
      const root = moved.importers["."]!;
      root.devDependencies = { c: root.dependencies!.c };
      delete root.dependencies!.c;
      const { c, ...rest } = JSON.parse(manifest("^1.1.0")).dependencies;
      const move = await analyze(dir, { "package.json": manifest("^1.1.0", { dependencies: rest, devDependencies: { c } }), "pnpm-lock.yaml": stringify(moved) });
      assert.equal(move.delta.analysis.packageJsonSpecifiersOnly, undefined);
      assert.deepEqual(move.impact.fallbackReasons, ["Unknown changed file: package.json"]);
    });
    await inRepo({
      "tests/manifest.test.js": `import test from "node:test";\ntest("m", () => {});\n`,
      "vitest.config.js": 'import { readFileSync } from "node:fs";\nexport default { value: readFileSync("package.json", "utf8") };\n',
    }, async (dir) => {
      const tooling = await analyze(dir, bumpA);
      assert.equal(tooling.delta.analysis.packageJsonSpecifiersOnly, true);
      assert.deepEqual(tooling.impact.fallbackReasons, ["Unknown changed file: package.json"]);
    });
  });

  it("keeps the full suite for an unmatched manifest edit, pnpm configuration and undeclared imports", async () => {
    await inRepo({}, async (dir) => {
      const unlocked = await analyze(dir, { "package.json": manifest("^1.2.0") });
      assert.ok(unlocked.impact.fallbackReasons.some((reason) => reason.startsWith("Dependency manifest changed")));
      const npmrc = await analyze(dir, { ".npmrc": "node-linker=hoisted\n", "pnpm-lock.yaml": lock({ shared: "1.0.1" }) });
      assert.equal(npmrc.delta.analysis.changedDependencies, undefined);
      assert.ok(npmrc.impact.fallbackReasons.length > 0);
    });
    await inRepo({ "src/uses-shared.test.js": `import shared from "shared";\nimport test from "node:test";\ntest("s", () => shared);\n` }, async (dir) => {
      const hoisted = await analyze(dir, { "pnpm-lock.yaml": lock({ shared: "1.0.1" }) });
      assert.deepEqual(hoisted.delta.analysis.changedDependencies, ["a"]);
      assert.deepEqual(hoisted.impact.fallbackReasons, ["pnpm lockfile changed and repository imports undeclared dependencies (shared); full validation required"]);
    });
  });

  it("does not count Astro's astro:* virtual modules as undeclared imports (#439)", async () => {
    await inRepo({ "src/uses-astro.test.js": `import { getCollection } from "astro:content";\nimport test from "node:test";\ntest("c", () => getCollection);\n` }, async (dir) => {
      const bump = await analyze(dir, { "pnpm-lock.yaml": lock({ shared: "1.0.1" }) });
      assert.deepEqual(bump.impact.fallbackReasons, []);
    });
  });

  it("narrows past an undeclared import the lockfile change did not move, or that is not installed (#439)", async () => {
    const extra = {
      "src/uses-shared.test.js": `import shared from "shared";\nimport test from "node:test";\ntest("s", () => shared);\n`,
      "src/instrumentation.ts": `import type { Integration } from "@sentry/types";\nexport const list: Integration[] = [];\n`,
    };
    await inRepo(extra, async (dir) => {
      const bump = await analyze(dir, { "pnpm-lock.yaml": lock({ b: "1.1.0" }) });
      assert.deepEqual(bump.delta.analysis.changedDependencies, ["b", "c"]);
      assert.deepEqual(bump.delta.analysis.pnpmChangedTrees, ["b", "c"]);
      assert.deepEqual(bump.impact.fallbackReasons, []);
      assert.deepEqual(bump.impact.affectedTests.map((t) => t.path), ["src/uses-b.test.js", "src/uses-c.test.js"]);
    });
  });

  it("does not let a workflow that names the lockfile only in a cache key hold a bump at the full suite (#350)", async () => {
    const workflow = (key: string) => ({ ".github/workflows/build.yml": `on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v6\n      - uses: actions/cache@v4\n        with:\n          path: ~/.pnpm-store\n          key: ${key}\n      - run: pnpm install\n      - run: pnpm test\n` });
    await inRepo(workflow("${{ runner.os }}-pnpm-store-${{ hashFiles('**/pnpm-lock.yaml') }}"), async (dir) => {
      const bump = await analyze(dir, { "pnpm-lock.yaml": lock({ b: "1.1.0" }) });
      assert.deepEqual(bump.impact.fallbackReasons, []);
      assert.deepEqual(bump.impact.affectedTests.map((t) => t.path), ["src/uses-b.test.js", "src/uses-c.test.js"]);
    });
  });

  it("resolves tests that read the lockfile itself", async () => {
    await inRepo({ "tests/lock.test.js": `import { readFileSync } from "node:fs";\nimport test from "node:test";\ntest("l", () => readFileSync("pnpm-lock.yaml", "utf8"));\n` }, async (dir) => {
      const noop = await analyze(dir, { "pnpm-lock.yaml": lock() + "\n# regenerated\n" });
      assert.deepEqual(noop.delta.analysis.changedDependencies, []);
      assert.deepEqual(noop.impact.fallbackReasons, []);
      assert.deepEqual(noop.impact.affectedTests.map((t) => t.path), ["tests/lock.test.js"]);
    });
  });
});

/**
 * A workspace lockfile: the root requests `tool`, `packages/web` requests `a` (which reaches
 * `shared`) and links `@fx/lib`, and `packages/lib` requests `b`.
 */
function workspaceLock(versions: Versions = {}, edit: (importers: Record<string, Record<string, Record<string, unknown>>>) => void = () => {}): string {
  const v = { a: "1.0.0", b: "1.0.0", shared: "1.0.0", tool: "1.0.0", ...versions };
  const importers: Record<string, Record<string, Record<string, unknown>>> = {
    ".": { devDependencies: { tool: { specifier: "^1.0.0", version: v.tool } } },
    "packages/lib": { dependencies: { b: { specifier: "^1.0.0", version: v.b } } },
    "packages/web": { dependencies: {
      "@fx/lib": { specifier: "workspace:*", version: "link:../lib" },
      a: { specifier: "^1.0.0", version: v.a },
    } },
  };
  edit(importers);
  return stringify({
    lockfileVersion: "9.0",
    settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
    importers,
    packages: {
      [`a@${v.a}`]: integrity(`a${v.a}`),
      [`b@${v.b}`]: integrity(`b${v.b}`),
      [`shared@${v.shared}`]: integrity(`shared${v.shared}`),
      [`tool@${v.tool}`]: integrity(`tool${v.tool}`),
    },
    snapshots: {
      [`a@${v.a}`]: { dependencies: { shared: v.shared } },
      [`b@${v.b}`]: {},
      [`shared@${v.shared}`]: {},
      [`tool@${v.tool}`]: {},
    },
  });
}

describe("pnpm workspace lockfiles", () => {
  const direct = { ".": ["tool"], "packages/lib": ["b"], "packages/web": ["@fx/lib", "a"] };
  it("lists the importers, and the single-project entry point still rejects them", () => {
    assert.deepEqual(pnpmLockImporters(workspaceLock()), [".", "packages/lib", "packages/web"]);
    assert.equal(pnpmLockAffectedDependencies(workspaceLock(), workspaceLock({ b: "1.1.0" }), ["tool"]), undefined);
  });
  it("attributes each importer's bumps, direct and transitive, and reports what each importer declares", () => {
    const lib = pnpmWorkspaceLockImpact(workspaceLock(), workspaceLock({ b: "1.1.0" }), direct);
    assert.deepEqual(lib?.dependencies, ["b"]);
    assert.deepEqual(lib?.declared, { ".": ["tool"], "packages/lib": ["b"], "packages/web": ["@fx/lib", "a"] });
    assert.deepEqual(pnpmWorkspaceLockImpact(workspaceLock(), workspaceLock({ shared: "1.0.1" }), direct)?.dependencies, ["a"]);
    assert.deepEqual(pnpmWorkspaceLockImpact(workspaceLock(), workspaceLock(), direct)?.dependencies, []);
  });
  it("returns undefined for what it does not model", () => {
    const cases: [string, string][] = [
      ["importer added", workspaceLock({}, (importers) => { importers["packages/new"] = {}; })],
      ["link retargeted", workspaceLock({}, (importers) => { importers["packages/web"]!.dependencies!["@fx/lib"] = { specifier: "workspace:*", version: "link:../web" }; })],
      ["link removed", workspaceLock({}, (importers) => { delete importers["packages/web"]!.dependencies!["@fx/lib"]; })],
      ["link outside the importers", workspaceLock({}, (importers) => { importers["packages/web"]!.dependencies!["@fx/lib"] = { specifier: "link:../../vendor", version: "link:../../vendor" }; })],
      ["file: reference", workspaceLock({}, (importers) => { importers["packages/lib"]!.dependencies!.b = { specifier: "file:../b", version: "file:../b" }; })],
      ["importer metadata", workspaceLock({}, (importers) => { importers["packages/lib"]!.dependenciesMeta = { b: { injected: true } }; })],
    ];
    for (const [name, after] of cases) assert.equal(pnpmWorkspaceLockImpact(workspaceLock(), after, direct), undefined, name);
    const escaping = workspaceLock().replace("packages/lib:", "../lib:");
    assert.equal(pnpmLockImporters(escaping), undefined, "importer outside the repository");
  });
});

describe("pnpm workspace dependency bumps end to end", () => {
  function write(dir: string, files: Record<string, string>) {
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
  }
  const json = (value: unknown) => JSON.stringify(value, null, 2);
  const libManifest = (b = "^1.0.0", fields: Record<string, unknown> = {}) => json({ name: "@fx/lib", type: "module", dependencies: { b }, ...fields });
  const files = {
    "package.json": json({ name: "fixture", private: true, type: "module", scripts: { test: "node --test" }, devDependencies: { tool: "^1.0.0" } }),
    "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
    "pnpm-lock.yaml": workspaceLock(),
    "packages/lib/package.json": libManifest(),
    "packages/lib/src/uses-b.js": `import b from "b";\nexport const value = b;\n`,
    "packages/lib/src/uses-b.test.js": `import { value } from "./uses-b.js";\nimport test from "node:test";\ntest("b", () => value);\n`,
    "packages/web/package.json": json({ name: "@fx/web", type: "module", dependencies: { "@fx/lib": "workspace:*", a: "^1.0.0" } }),
    "packages/web/src/uses-a.test.js": `import a from "a";\nimport test from "node:test";\ntest("a", () => a);\n`,
    "packages/web/src/plain.test.js": `import test from "node:test";\ntest("plain", () => {});\n`,
  };
  const bumpB = {
    "packages/lib/package.json": libManifest("^1.1.0"),
    "pnpm-lock.yaml": workspaceLock({ b: "1.1.0" }, (importers) => { importers["packages/lib"]!.dependencies!.b = { specifier: "^1.1.0", version: "1.1.0" }; }),
  };
  async function analyze(dir: string, change: Record<string, string>) {
    const baseSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    write(dir, change);
    execSync("git add -A && git commit --quiet -m head", { cwd: dir });
    const headSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    const delta = await analyzeGitDelta({ repoPath: dir, baseSha, headSha });
    assert.ok(delta.success);
    const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
    return { delta: delta.delta, impact: new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) }) };
  }
  async function inRepo(extra: Record<string, string>, body: (dir: string) => Promise<void>) {
    const dir = join(tmpdir(), `diffci-pnpm-ws-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    try {
      execSync("git init --quiet && git config user.email t@diffci.local && git config user.name t && git config core.autocrlf false", { cwd: dir });
      write(dir, { ...files, ...extra });
      execSync("git add -A && git commit --quiet -m base", { cwd: dir });
      await body(dir);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it("selects only the tests that import a package one workspace package bumped", async () => {
    await inRepo({}, async (dir) => {
      const bump = await analyze(dir, bumpB);
      assert.deepEqual(bump.delta.analysis.changedDependencies, ["b"]);
      assert.equal(bump.delta.analysis.dependencyLockfile, "pnpm-lock.yaml");
      assert.deepEqual(bump.impact.fallbackReasons, []);
      assert.deepEqual(bump.impact.affectedTests.map((t) => t.path), ["packages/lib/src/uses-b.test.js"]);
      const transitive = await analyze(dir, { "pnpm-lock.yaml": workspaceLock({ b: "1.1.0", shared: "1.0.1" }, (importers) => { importers["packages/lib"]!.dependencies!.b = { specifier: "^1.1.0", version: "1.1.0" }; }) });
      assert.deepEqual(transitive.delta.analysis.changedDependencies, ["a"]);
      assert.deepEqual(transitive.impact.fallbackReasons, []);
      assert.deepEqual(transitive.impact.affectedTests.map((t) => t.path), ["packages/web/src/uses-a.test.js"]);
    });
  });

  it("does not let a Dockerfile that only copies from the package's directory hold its bump at the full suite (#439)", async () => {
    // spotlight's shape: the COPY source carries a build argument, so it counts as naming the package directory.
    await inRepo({ Dockerfile: "FROM debian:bookworm-slim\nARG TARGETARCH\nCOPY --chmod=555 packages/lib/dist-bin/lib-linux-$TARGETARCH /app/lib\nENTRYPOINT [\"/app/lib\"]\n" }, async (dir) => {
      const bump = await analyze(dir, bumpB);
      assert.deepEqual(bump.impact.fallbackReasons, []);
      assert.deepEqual(bump.impact.affectedTests.map((t) => t.path), ["packages/lib/src/uses-b.test.js"]);
    });
    await inRepo({ Dockerfile: "FROM node:22\nARG TARGETARCH\nCOPY packages/lib/dist-bin/lib-$TARGETARCH /app/lib\nRUN jq .version packages/lib/package.json\n" }, async (dir) => {
      const runs = await analyze(dir, bumpB);
      assert.deepEqual(runs.impact.fallbackReasons, ["Unknown changed file: packages/lib/package.json"]);
    });
  });

  it("treats a package that only code outside the graph imports as imported, not as tooling (#504)", async () => {
    // spotlight's shape: a build script outside the test-reachable graph requires the bumped package
    // (electron-builder.cjs), and only a package script that no test runs names that file.
    const outside = {
      "packages/web/tsconfig.json": json({ compilerOptions: { allowJs: true }, include: ["src"] }),
      "packages/web/builder.cjs": `const tool = require("tool");\nmodule.exports = tool;\n`,
      "packages/web/package.json": json({ name: "@fx/web", type: "module", scripts: { "build:mac": "./builder.cjs" }, dependencies: { "@fx/lib": "workspace:*", a: "^1.0.0" } }),
    };
    const bumpTool = { "pnpm-lock.yaml": workspaceLock({ tool: "1.1.0" }) };
    await inRepo(outside, async (dir) => {
      const orphan = await analyze(dir, bumpTool);
      assert.deepEqual(orphan.delta.analysis.changedDependencies, ["tool"]);
      assert.deepEqual(orphan.impact.fallbackReasons, ["Dependency tool changed and packages/web/builder.cjs, which loads it, is outside the dependency graph; full validation required"]);
    });
    // Declaring the importer as selecting no tests now narrows the bump; before, a pnpm repository could
    // not get past "its executables are unknown without package-lock.json".
    const declared = { ...outside, "diffci.json": json({ selectsNoTests: [{ files: ["packages/web/builder.cjs"], because: "run only to package the desktop app" }] }) };
    await inRepo(declared, async (dir) => {
      const bump = await analyze(dir, bumpTool);
      assert.deepEqual(bump.impact.fallbackReasons, []);
      assert.deepEqual(bump.impact.affectedTests, []);
      assert.ok(bump.impact.evidence.some((e) => e.message.startsWith("packages/web/builder.cjs names tool but selects no tests")));
    });
    // Nothing imports it at all: unchanged.
    await inRepo({}, async (dir) => {
      const unimported = await analyze(dir, bumpTool);
      assert.deepEqual(unimported.impact.fallbackReasons, ["Dependency tool changed and no repository source imports it; full validation required"]);
    });
  });

  it("narrows a dropped request nothing in the repository can load, unless a file still names it or it had an executable (#504)", async () => {
    const rootWith = (tool: boolean, scripts: Record<string, string> = { test: "node --test" }) => json({ name: "fixture", private: true, type: "module", scripts, ...(tool ? { devDependencies: { tool: "^1.0.0" } } : {}) });
    const lockWithout = (hasBin = false) => {
      const before = parse(workspaceLock()) as { importers: Record<string, Record<string, unknown>>; packages: Record<string, Record<string, unknown>>; snapshots: Record<string, unknown> };
      if (hasBin) before.packages["tool@1.0.0"]!.hasBin = true;
      const after = structuredClone(before);
      after.importers["."] = {}; delete after.packages["tool@1.0.0"]; delete after.snapshots["tool@1.0.0"];
      return { base: stringify(before), head: stringify(after) };
    };
    const { base, head } = lockWithout();
    // Removing a request is not a request-only edit, so whoever reads the manifest is still selected.
    const reader = { "tests/manifest.test.js": `import { readFileSync } from "node:fs";\nimport test from "node:test";\ntest("m", () => readFileSync("package.json", "utf8"));\n` };
    await inRepo({ ...reader, "pnpm-lock.yaml": base }, async (dir) => {
      const removal = await analyze(dir, { "package.json": rootWith(false), "pnpm-lock.yaml": head });
      assert.deepEqual(removal.delta.analysis.pnpmDroppedWithoutBin, ["tool"]);
      assert.deepEqual(removal.impact.fallbackReasons, []);
      assert.deepEqual(removal.impact.affectedTests.map((t) => t.path), ["tests/manifest.test.js"]);
      assert.ok(removal.impact.evidence.some((e) => e.message === "tool is no longer requested, had no executable, and no file names it, so no repository code can load it"));
    });
    await inRepo({ ...reader, "pnpm-lock.yaml": base, "package.json": rootWith(true, { test: "node --test", lint: "tool --check" }) }, async (dir) => {
      const named = await analyze(dir, { "package.json": rootWith(false, { test: "node --test", lint: "tool --check" }), "pnpm-lock.yaml": head });
      assert.deepEqual(named.impact.fallbackReasons, ["Dependency tool changed and no repository source imports it; full validation required"]);
      assert.ok(named.impact.evidence.some((e) => e.message === "tool: it is no longer requested, and package.json still names it"));
    });
    const binned = lockWithout(true);
    await inRepo({ ...reader, "pnpm-lock.yaml": binned.base }, async (dir) => {
      const executable = await analyze(dir, { "package.json": rootWith(false), "pnpm-lock.yaml": binned.head });
      assert.equal(executable.delta.analysis.pnpmDroppedWithoutBin, undefined);
      assert.deepEqual(executable.impact.fallbackReasons, ["Dependency tool changed and no repository source imports it; full validation required"]);
    });
  });

  it("reads a bumped package's executables from its installed manifest when it holds the locked version (#504)", async () => {
    const binLock = (() => {
      const lockfile = parse(workspaceLock({ tool: "1.1.0" })) as { packages: Record<string, Record<string, unknown>> };
      lockfile.packages["tool@1.1.0"]!.hasBin = true;
      return stringify(lockfile);
    })();
    const installed = (version: string) => ({ ".gitignore": "node_modules/\n", "node_modules/tool/package.json": json({ name: "tool", version, bin: { "tool-cli": "cli.js" } }) });
    const root = (test: string) => json({ name: "fixture", private: true, type: "module", scripts: { test }, devDependencies: { tool: "^1.0.0" } });
    await inRepo(installed("1.1.0"), async (dir) => {
      const unused = await analyze(dir, { "pnpm-lock.yaml": binLock });
      assert.deepEqual(unused.impact.fallbackReasons, []);
      assert.ok(unused.impact.evidence.some((e) => e.message === "tool's executables, from its installed manifest: tool-cli"));
    });
    await inRepo({ ...installed("1.1.0"), "package.json": root("node --test && tool-cli --check") }, async (dir) => {
      const run = await analyze(dir, { "pnpm-lock.yaml": binLock });
      assert.deepEqual(run.impact.fallbackReasons, ["Dependency tool changed and no repository source imports it; full validation required"]);
      assert.ok(run.impact.evidence.some((e) => e.message === "tool: the test script runs it"));
    });
    await inRepo(installed("1.0.0"), async (dir) => {
      const stale = await analyze(dir, { "pnpm-lock.yaml": binLock });
      assert.deepEqual(stale.impact.fallbackReasons, ["Dependency tool changed and no repository source imports it; full validation required"]);
      assert.ok(stale.impact.evidence.some((e) => e.message === "tool: its executables are unknown: node_modules/tool/package.json is not installed at tool@1.1.0"));
    });
  });

  it("does not let a tooling config the repository declares selects no tests hold a bump at the full suite (#504)", async () => {
    const site = { "packages/web/tsconfig.json": json({ include: ["src"] }), "packages/web/astro.config.mjs": `import tool from "tool";\nexport default { integrations: [tool()] };\n` };
    const bumpTool = { "pnpm-lock.yaml": workspaceLock({ tool: "1.1.0" }) };
    await inRepo(site, async (dir) => {
      const loaded = await analyze(dir, bumpTool);
      assert.deepEqual(loaded.impact.fallbackReasons, ["Dependency tool changed and packages/web/astro.config.mjs loads it; full validation required"]);
    });
    await inRepo({ ...site, "diffci.json": json({ selectsNoTests: [{ files: ["packages/web/astro.config.mjs"], because: "only astro build loads it; the site has no tests" }] }) }, async (dir) => {
      const declared = await analyze(dir, bumpTool);
      assert.deepEqual(declared.impact.fallbackReasons, []);
      assert.ok(declared.impact.evidence.some((e) => e.message.startsWith("packages/web/astro.config.mjs names tool but selects no tests")));
    });
  });

  it("attributes a root pnpm.overrides pin through the workspace lockfile (#350)", async () => {
    const overrides = { shared: ">=1.0.1" };
    const pinned = stringify({ ...(parse(workspaceLock({ shared: "1.0.1" })) as Record<string, unknown>), overrides });
    const rootManifest = (withOverrides: boolean) => json({ name: "fixture", private: true, type: "module", scripts: { test: "node --test" }, devDependencies: { tool: "^1.0.0" }, ...(withOverrides ? { pnpm: { overrides } } : {}) });
    await inRepo({}, async (dir) => {
      const pin = await analyze(dir, { "package.json": rootManifest(true), "pnpm-lock.yaml": pinned });
      assert.deepEqual(pin.delta.analysis.changedDependencies, ["a"]);
      assert.deepEqual(pin.impact.fallbackReasons, []);
      assert.deepEqual(pin.impact.affectedTests.map((t) => t.path), ["packages/web/src/uses-a.test.js"]);
    });
    await inRepo({}, async (dir) => {
      const unrecorded = await analyze(dir, { "package.json": rootManifest(true), "pnpm-lock.yaml": workspaceLock({ shared: "1.0.1" }) });
      assert.ok(unrecorded.impact.fallbackReasons.length > 0);
    });
  });

  it("keeps the full suite for script edits, workspace scripts, undeclared imports and workspace configuration", async () => {
    await inRepo({}, async (dir) => {
      const scripted = await analyze(dir, { ...bumpB, "packages/lib/package.json": libManifest("^1.1.0", { scripts: { build: "tsc" } }) });
      assert.equal(scripted.delta.analysis.dependencyLockfile, undefined);
      assert.ok(scripted.impact.fallbackReasons.length > 0);
    });
    await inRepo({}, async (dir) => {
      const workspace = await analyze(dir, { ...bumpB, "pnpm-workspace.yaml": "packages:\n  - packages/*\n  - tools/*\n" });
      assert.equal(workspace.delta.analysis.dependencyLockfile, undefined);
      assert.ok(workspace.impact.fallbackReasons.length > 0);
    });
    // A workspace script counts only when a test command can run it (#504).
    const scriptCase = async (lib: Record<string, string>, extra: Record<string, string> = {}) => {
      let reasons: string[] = [];
      await inRepo({ ...extra, "packages/lib/package.json": libManifest("^1.0.0", { scripts: lib }) }, async (dir) => {
        const runs = await analyze(dir, { ...bumpB, "packages/lib/package.json": libManifest("^1.1.0", { scripts: lib }) });
        assert.deepEqual(runs.delta.analysis.changedDependencies, ["b"]);
        reasons = runs.impact.fallbackReasons;
      });
      return reasons;
    };
    const runsIt = ["Dependency b changed and a workspace package script runs it; full validation required"];
    assert.deepEqual(await scriptCase({ lint: "b --check" }), [], "no test command runs lint");
    assert.deepEqual(await scriptCase({ test: "node --test", pretest: "b --check" }), runsIt, "the package's test lifecycle");
    const rootRunsLint = { "package.json": json({ name: "fixture", private: true, type: "module", scripts: { test: "node --test && turbo run lint" }, devDependencies: { tool: "^1.0.0" } }) };
    assert.deepEqual(await scriptCase({ lint: "b --check" }, rootRunsLint), runsIt, "the root's test closure names the task");
    assert.deepEqual(await scriptCase({ lint: "b --check" }, { "nx.json": "{}" }), runsIt, "Nx: every script counts");
    // `shared` is declared by no importer, but the bump of `b` leaves its installed tree alone (#439).
    await inRepo({ "packages/web/src/uses-shared.test.js": `import shared from "shared";\nimport test from "node:test";\ntest("s", () => shared);\n` }, async (dir) => {
      const unmoved = await analyze(dir, bumpB);
      assert.deepEqual(unmoved.impact.fallbackReasons, []);
      assert.deepEqual(unmoved.impact.affectedTests.map((t) => t.path), ["packages/lib/src/uses-b.test.js"]);
    });
    // `b` is declared by packages/lib only; packages/web resolving it relies on hoisting.
    await inRepo({ "packages/web/src/uses-b.test.js": `import b from "b";\nimport test from "node:test";\ntest("b", () => b);\n` }, async (dir) => {
      const hoisted = await analyze(dir, bumpB);
      assert.deepEqual(hoisted.impact.fallbackReasons, ["pnpm lockfile changed and repository imports undeclared dependencies (b); full validation required"]);
    });
  });
});

describe("pnpm.overrides edits (#350)", () => {
  const direct = ["a", "b", "c"];
  const edit = (before: Record<string, string>, after: Record<string, string>) => ({ before, after });

  it("accepts a lockfile overrides change that the manifest edit accounts for", () => {
    const after = lock({ shared: "1.0.1" }, { overrides: { shared: ">=1.0.1" } });
    assert.deepEqual(pnpmLockAffectedDependencies(lock(), after, direct, edit({}, { shared: ">=1.0.1" })), ["a"]);
    const before = lock({ shared: "1.0.1" }, { overrides: { shared: ">=1.0.1" } });
    assert.deepEqual(pnpmLockAffectedDependencies(before, lock({ shared: "1.0.2" }, { overrides: { shared: ">=1.0.2" } }), direct, edit({ shared: ">=1.0.1" }, { shared: ">=1.0.2" })), ["a"]);
  });

  it("returns undefined when the manifest and the lockfile disagree about the overrides", () => {
    const after = lock({ shared: "1.0.1" }, { overrides: { shared: ">=1.0.1" } });
    assert.equal(pnpmLockAffectedDependencies(lock(), after, direct, edit({}, { shared: ">=1.0.5" })), undefined, "wrong value");
    assert.equal(pnpmLockAffectedDependencies(lock(), after, direct, edit({}, {})), undefined, "manifest declares none");
    assert.equal(pnpmLockAffectedDependencies(lock(), after, direct), undefined, "no manifest edit at all");
    assert.equal(pnpmLockAffectedDependencies(lock(), lock({ shared: "1.0.1" }), direct, edit({}, { shared: ">=1.0.1" })), undefined, "lockfile records none");
  });

  describe("end to end", () => {
    function write(dir: string, files: Record<string, string>) {
      for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
    }
    const manifest = (fields: Record<string, unknown> = {}) => JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" },
      dependencies: { a: "^1.0.0", b: "^1.0.0", c: "^1.0.0" }, ...fields }, null, 2);
    const files = {
      "package.json": manifest(),
      "pnpm-lock.yaml": lock(),
      "src/uses-a.test.js": `import a from "a";\nimport test from "node:test";\ntest("a", () => a);\n`,
      "src/uses-b.test.js": `import b from "b";\nimport test from "node:test";\ntest("b", () => b);\n`,
    };
    async function analyze(change: Record<string, string>) {
      const dir = join(tmpdir(), `diffci-pnpm-overrides-${randomUUID()}`);
      mkdirSync(dir, { recursive: true });
      try {
        execSync("git init --quiet && git config user.email t@diffci.local && git config user.name t && git config core.autocrlf false", { cwd: dir });
        write(dir, files);
        execSync("git add -A && git commit --quiet -m base", { cwd: dir });
        const baseSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
        write(dir, change);
        execSync("git add -A && git commit --quiet -m head", { cwd: dir });
        const headSha = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
        const delta = await analyzeGitDelta({ repoPath: dir, baseSha, headSha });
        assert.ok(delta.success);
        const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
        return { delta: delta.delta, impact: new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) }) };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    const overridden = { shared: ">=1.0.1" };

    it("attributes a security pin to the dependencies whose installed tree it moved", async () => {
      const result = await analyze({ "package.json": manifest({ pnpm: { overrides: overridden } }), "pnpm-lock.yaml": lock({ shared: "1.0.1" }, { overrides: overridden }) });
      assert.deepEqual(result.delta.analysis.changedDependencies, ["a"]);
      assert.deepEqual(result.impact.fallbackReasons, []);
      assert.deepEqual(result.impact.affectedTests.map((t) => t.path), ["src/uses-a.test.js"]);
    });

    it("keeps the full suite when the lockfile does not record the edit, or the edit is not only overrides", async () => {
      const unrecorded = await analyze({ "package.json": manifest({ pnpm: { overrides: overridden } }), "pnpm-lock.yaml": lock({ shared: "1.0.1" }) });
      assert.ok(unrecorded.impact.fallbackReasons.length > 0, "lockfile without overrides");
      const lockUntouched = await analyze({ "package.json": manifest({ pnpm: { overrides: overridden } }) });
      assert.ok(lockUntouched.impact.fallbackReasons.some((reason) => reason.startsWith("Dependency manifest changed")), "lockfile unchanged");
      const withScript = await analyze({ "package.json": manifest({ pnpm: { overrides: overridden }, scripts: { test: "node --test --watch" } }), "pnpm-lock.yaml": lock({ shared: "1.0.1" }, { overrides: overridden }) });
      assert.ok(withScript.impact.fallbackReasons.length > 0, "test script edited too");
      const withPatch = await analyze({ "package.json": manifest({ pnpm: { overrides: overridden, patchedDependencies: { shared: "patches/shared.patch" } } }), "pnpm-lock.yaml": lock({ shared: "1.0.1" }, { overrides: overridden }) });
      assert.ok(withPatch.impact.fallbackReasons.length > 0, "other pnpm field changed");
    });
  });
});
