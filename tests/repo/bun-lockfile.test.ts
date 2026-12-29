// SPDX-License-Identifier: MIT
/** Synthetic text lockfiles shaped like oven-sh/bun's bun-v1.2.22 bun.lock. No install or scripts. */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";
import { bunLockImpact } from "../../src/repo/bun-lockfile.js";

type Files = Record<string, string>;
const scripts = { test: "node --test" };
const app = { name: "fixture", dependencies: { alpha: "^1.0.0", beta: "^1.0.0" } };
const manifest = JSON.stringify({ ...app, private: true, scripts });
const tuple = (name: string, version: string, metadata = {}) => [
  name + "@" + version, "", metadata, "sha512-" + createHash("sha512").update(name + version).digest("base64"),
];
const packages = (leaf = "1.0.0", beta = "1.0.0", leafRange = "~1.0.0") => ({
  alpha: tuple("alpha", "1.0.0", { dependencies: { leaf: leafRange } }),
  beta: tuple("beta", beta),
  leaf: tuple("leaf", leaf),
});
const lock = (entries = packages(), extra = {}) => JSON.stringify({
  lockfileVersion: 1, workspaces: { "": app }, packages: entries, ...extra,
});
const base = { "package.json": manifest, "bun.lock": lock() };
const revision = (files: Files) => ({ files: Object.keys(files), read: (path: string) => files[path] });
const impact = (after: Files, before: Files = base) => bunLockImpact(revision(before), revision(after));
const test = (body: string) => 'import test from "node:test";\n' + body + '\ntest("fixture", () => {});\n';

async function checkout(before: Files, changes: Files) {
  const repoPath = mkdtempSync(join(tmpdir(), "diffci-bun-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoPath, encoding: "utf8" }).trim();
  function commit(files: Files) {
    for (const [path, value] of Object.entries(files)) {
      mkdirSync(dirname(join(repoPath, path)), { recursive: true });
      writeFileSync(join(repoPath, path), value);
    }
    git("add", ".");
    git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  }
  try {
    git("init", "-q");
    const start = commit({ ...base, "src/alpha.js": 'import "alpha";', "src/alpha.test.js": test('import "./alpha.js";'),
      "src/beta.test.js": test('import "beta";'), "src/other.test.js": test(""), ...before });
    const head = commit(changes);
    return await analyzeCheckout({ repoPath, base: start, head });
  } finally { rmSync(repoPath, { recursive: true, force: true }); }
}

it("Bun follows a transitive bump to its direct importer and separately selects raw readers", async () => {
  const changed = { "bun.lock": lock(packages("1.0.1")).replace(/}$/, ", // updated\n}") };
  assert.deepEqual(impact({ ...base, ...changed })?.trees, ["alpha", "leaf"]);
  const result = await checkout({ "src/lock.test.js": test('import {readFileSync} from "node:fs"; readFileSync("bun.lock");') }, changed);
  assert.deepEqual(result.impact.fallbackReasons, []);
  assert.deepEqual(result.plan.selectedTests, ["src/alpha.test.js", "src/lock.test.js"]);
});

for (const request of [">=1.0.0", "^0.9.0 || ^1.0.0"]) {
  it(`Bun narrows a beta bump with an unchanged alpha request of ${request}`, async () => {
    const root = { ...app, dependencies: { ...app.dependencies, alpha: request } };
    const files = (beta: string) => ({
      "package.json": JSON.stringify({ ...root, private: true, scripts }),
      "bun.lock": lock(packages("1.0.0", beta), { workspaces: { "": root } }),
    });
    const result = await checkout(files("1.0.0"), files("1.1.0"));
    assert.deepEqual(result.impact.fallbackReasons, []);
    assert.deepEqual(result.plan.selectedTests, ["src/beta.test.js"]);
  });
}

it("Bun checks every alternative on transitive edges in both revisions", () => {
  const files = (leaf: string, range: string) => ({ ...base, "bun.lock": lock(packages(leaf, "1.0.0", range)) });
  const range = "^0.0.9||~1.0.0";
  const before = files("0.0.9", range);
  assert.deepEqual(impact(files("1.0.2", range), before)?.dependencies, ["alpha"]);
  for (const invalid of [
    files("0.0.10", range), files("1.1.0", range), files("1.0.0", ">= 1.0.1"),
    ...["1.0.0 ||", "|| 1.0.0", "1.0.0 || || 2.0.0", "latest || *", "* || >=01.0.0", "* || ^9007199254740991.0.0",
      "* || >=1.0.0-rc.1", ">=1.0.0 <2.0.0", "^1.0 || 1.0.0"].map((request) => files("1.0.0", request)),
  ]) {
    assert.equal(impact(invalid, before), undefined, invalid["bun.lock"]);
    assert.equal(impact(before, invalid), undefined, invalid["bun.lock"]);
  }
});

it("Bun attributes format 2 registry entries but keeps format migrations global", async () => {
  const v2 = (leaf: string) => ({ "bun.lock": lock(packages(leaf), { lockfileVersion: 2, configVersion: 1 }) });
  const result = await checkout(v2("1.0.0"), v2("1.0.1"));
  assert.deepEqual(result.impact.fallbackReasons, []);
  assert.deepEqual(result.plan.selectedTests, ["src/alpha.test.js"]);
  const v1 = { "bun.lock": lock(packages(), { configVersion: 1 }) };
  assert.equal((await checkout(v1, v2("1.0.1"))).plan.mode, "FULL");
  assert.equal((await checkout(v2("1.0.1"), v1)).plan.mode, "FULL");
});

it("Bun comment-only edits still reach tests that read bun.lock", async () => {
  const result = await checkout({ "src/lock.test.js": test('import {readFileSync} from "node:fs"; readFileSync("bun.lock");') },
    { "bun.lock": "/* generated */\n" + lock() });
  assert.deepEqual(result.plan.selectedTests, ["src/lock.test.js"]);
});

// Bun 1.4.5 writes bin as a string or a command map, optionalPeers alongside peerDependencies,
// and single or multiple platforms. The only change here is in alpha's independent tree.
function withMetadata(metadata: object, leaf = "1.0.0", extra = {}) {
  return { ...base, "bun.lock": lock({
    ...packages(leaf), beta: tuple("beta", "1.0.0", metadata), ...extra,
  }, { lockfileVersion: 2, configVersion: 1 }) };
}

const peer = { peerDependencies: { host: "^1.0.0" }, optionalPeers: ["host"] };
const host = { host: tuple("host", "1.0.0") };
const command = { bin: { "beta-run": "./bin/run.js" } };
const platform = { os: ["linux", "win32"], cpu: "x64" };

for (const [feature, metadata, extra] of [
  ["single bin", { bin: "cli.js" }, {}],
  ["command map", { bin: { "beta-run": "./bin/run.js", other: "other.js" } }, {}],
  ["optional peer", peer, host],
  ["platform", platform, {}],
] as const) {
  it("Bun narrows a separate tree beside an unchanged " + feature, async () => {
    const before = withMetadata(metadata, "1.0.0", extra);
    const after = withMetadata(metadata, "1.0.1", extra);
    const result = await checkout(before, after);
    assert.deepEqual(result.plan.selectedTests, ["src/alpha.test.js"]);
    assert.deepEqual(result.plan.fallbackReasons, []);
  });
}

it("Bun keeps both copies of a nested leaf separate, including scoped names", async () => {
  for (const [parent, child] of [["owner", "shared"], ["@fx/owner", "@fx/shared"]] as const) {
    const key = parent + "/" + child;
    const fixture = (leaf: string, outer = "1.0.0", inner = "2.0.0") => withMetadata(
      { dependencies: { [parent]: "^1.0.0", [child]: "^1.0.0" } }, leaf, {
        [parent]: tuple(parent, "1.0.0", { dependencies: { [child]: "^2.0.0" } }),
        [child]: tuple(child, outer), [key]: tuple(child, inner),
      });
    const before = fixture("1.0.0");
    const result = await checkout(before, fixture("1.0.1"));
    assert.deepEqual(result.plan.selectedTests, ["src/alpha.test.js"]);
    assert.equal(impact(fixture("1.0.0", "1.0.1"), before), undefined);
    assert.equal(impact(fixture("1.0.0", "1.0.0", "2.0.1"), before), undefined);
  }
});

it("Bun keeps changed commands, their dependencies, peer providers and platform choices global", async () => {
  const before = withMetadata(command);
  const removed = await checkout({ ...before, "src/tool.test.js": test('import {execFileSync} from "node:child_process"; execFileSync("beta-run");') },
    withMetadata({}));
  assert.equal(removed.plan.mode, "FULL");
  for (const [a, b] of [
    [before, withMetadata({ bin: { "beta-run": "new.js" } })],
    [withMetadata({ bin: { one: "a.js", two: "b.js" } }), withMetadata({ bin: { two: "b.js", one: "a.js" } }, "1.0.1")],
    [withMetadata(peer, "1.0.0", host), withMetadata(peer, "1.0.0", { host: tuple("host", "1.0.1") })],
    [withMetadata(platform), withMetadata({ ...platform, os: "linux" })],
    ...[command, platform].map((fields) => {
      const metadata = { ...fields, dependencies: { leaf: "^1.0.0" } };
      return [withMetadata(metadata), withMetadata(metadata, "1.0.1")];
    }),
  ]) {
    assert.equal(impact(a, b), undefined);
    assert.equal(impact(b, a), undefined);
  }
});

it("Bun rejects malformed or ambiguous metadata even when unchanged", () => {
  for (const [metadata, extra] of [
    [{ bin: "../cli" }, {}], [{ bin: {} }, {}], [{ bin: { "bad/name": "cli" } }, {}],
    [{ bin: { run: "cli", "run.cmd": "other" } }, {}], [{ bin: { "run.": "cli" } }, {}],
    [{ ...command, dependencies: { tool: "*" } }, { tool: tuple("tool", "1.0.0", { bin: { "BETA-RUN": "bin" } }) }],
    [peer, {}], [{ ...peer, optionalPeers: ["unknown"] }, host], [{ ...peer, optionalPeers: ["host", "host"] }, host],
    [{ ...peer, optionalPeers: "host" }, host], [{ ...peer, peerDependencies: { host: "^2.0.0" } }, host],
    [{ os: "mystery" }, {}], [{ cpu: [] }, {}], [{ os: ["linux", 1] }, {}], [{ cpu: true }, {}],
    ...["missing/leaf", "beta/leaf", "beta/child/leaf", "beta/alias"].map((key) =>
      [{ dependencies: { leaf: "*" } }, { [key]: tuple("leaf", "2.0.0") }]),
    [{ dependencies: { leaf: "^2.0.0" } }, { "beta/leaf": tuple("leaf", "3.0.0") }],
  ]) {
    const files = withMetadata(metadata, "1.0.0", extra);
    assert.equal(impact(files, files), undefined, files["bun.lock"]);
  }
});

it("Bun follows shared and peer edges through both trees, including cycles and removals", () => {
  const shared = (leaf: string) => ({ ...base, "bun.lock": lock({
    ...packages(leaf),
    beta: tuple("beta", "1.0.0", { peerDependencies: { leaf: "^1.0.0" } }),
    leaf: tuple("leaf", leaf, { dependencies: { alpha: "*" } }),
  }) });
  assert.deepEqual(impact(shared("1.0.1"), shared("1.0.0"))?.dependencies, ["alpha", "beta"]);
  const removed = { ...base, "bun.lock": lock(packages(), { packages: { alpha: tuple("alpha", "1.0.1"), beta: packages().beta } }) };
  assert.deepEqual(impact(removed)?.trees, ["alpha", "leaf"]);
});

it("Bun falls back for an undeclared hoisted import only when its tree moved", async () => {
  const files = { "src/other.test.js": test('import "leaf/subpath"; import "never-installed";') };
  const bumped = await checkout(files, { "bun.lock": lock(packages("1.0.1")) });
  assert.equal(bumped.plan.mode, "FULL");
  assert.match(bumped.impact.fallbackReasons.join("\n"), /undeclared dependencies \(leaf\)/);
  const steady = await checkout(files, { "bun.lock": lock(packages(undefined, "1.1.0")) });
  assert.deepEqual(steady.plan.selectedTests, ["src/beta.test.js"]);
});

it("Bun retains full validation for root edits, unimported tools, configuration and binary lockfiles", async () => {
  const changed = { "bun.lock": lock(packages(undefined, "1.1.0")) };
  const bumped = { ...app, dependencies: { ...app.dependencies, beta: "^1.1.0" } };
  assert.equal((await checkout({}, { "package.json": JSON.stringify({ ...bumped, private: true, scripts }),
    "bun.lock": lock(packages(undefined, "1.1.0"), { workspaces: { "": bumped } }) })).plan.mode, "FULL");
  assert.equal((await checkout({ "src/beta.test.js": test("") }, changed)).plan.mode, "FULL");
  const tooling = { "vitest.config.js": 'export default { plugins: ["leaf"] };' };
  assert.equal((await checkout(tooling, { "bun.lock": lock(packages("1.0.1")) })).plan.mode, "FULL");
  assert.equal((await checkout({}, { ...changed, "bunfig.toml": "[install]\n" })).plan.mode, "FULL");
  assert.equal((await checkout({ "bun.lockb": "\0old" }, { "bun.lockb": "\0new" })).plan.mode, "FULL");
});

function workspace(beta: string): Files {
  const root = { name: "fixture" };
  const web = { name: "web", dependencies: { alpha: "^1.0.0", "@fx/lib": "workspace:*" } };
  const lib = { name: "@fx/lib", dependencies: { beta: "^" + beta } };
  return {
    "package.json": JSON.stringify({ ...root, scripts, workspaces: ["packages/*"] }),
    "packages/web/package.json": JSON.stringify(web),
    "packages/lib/package.json": JSON.stringify({ ...lib, main: "index.js" }),
    "bun.lock": JSON.stringify({
      lockfileVersion: 1, configVersion: 1, workspaces: { "": root, "packages/web": web, "packages/lib": lib },
      packages: { ...packages(undefined, beta), web: ["web@workspace:packages/web"], "@fx/lib": ["@fx/lib@workspace:packages/lib"] },
    }),
  };
}

it("Bun attributes matched workspace requests through stable links, with per-directory declarations", async () => {
  const before = workspace("1.0.0"), after = workspace("1.1.0");
  assert.deepEqual(impact(after, before)?.dependencies, ["beta"]);
  const files = { ...before, "src/alpha.js": "", "src/beta.test.js": test(""),
    "packages/lib/index.js": 'import "beta";', "packages/web/main.test.js": test('import "@fx/lib"; import "alpha";') };
  const result = await checkout(files, after);
  assert.deepEqual(result.impact.fallbackReasons, []);
  assert.deepEqual(result.plan.selectedTests, ["packages/web/main.test.js"]);
  const implicit = (input: Files) => ({ ...input, "packages/lib/package.json": input["packages/lib/package.json"].replace(',"main":"index.js"', "") });
  const unresolved = await checkout(implicit(files), implicit(after));
  assert.equal(unresolved.plan.mode, "FULL");
  assert.match(unresolved.impact.fallbackReasons.join("\n"), /unresolved import/);
  const sibling = await checkout({ ...files, "packages/web/sibling.test.js": test('import "beta";') }, after);
  assert.equal(sibling.plan.mode, "FULL");
  assert.match(sibling.impact.fallbackReasons.join("\n"), /undeclared dependencies \(beta\)/);
  assert.equal(impact({ ...before, "bun.lock": after["bun.lock"] }, before), undefined);
  assert.equal(impact({ ...after, "bun.lock": after["bun.lock"].replace("@workspace:packages/lib", "@workspace:packages/web") }, before), undefined);
  assert.equal(impact({ ...after, "packages/lib/package.json": JSON.stringify({ ...JSON.parse(after["packages/lib/package.json"]), scripts }) }, before), undefined);
});

it("Bun keeps full validation for malformed workspace scripts", async () => {
  const member = (v: string) => {
    const files = workspace(v);
    const path = "packages/web/package.json";
    files[path] = JSON.stringify({ ...JSON.parse(files[path]), scripts: { test: false } });
    return files;
  };
  const result = await checkout(member("1.0.0"), member("1.1.0"));
  assert.equal(result.plan.mode, "FULL");
  assert.match(result.impact.fallbackReasons.join("\n"), /Lockfile changed; full validation required: bun\.lock/);
});

it("Bun keeps workspace requests connected to an executable fixed even when its tuple stays the same", () => {
  const member = (version: string): Files => {
    const files = workspace(version);
    const data = JSON.parse(files["bun.lock"]);
    data.packages.beta = tuple("beta", "1.1.0", command);
    return { ...files, "bun.lock": JSON.stringify(data) };
  };
  const before = member("1.0.0");
  assert.deepEqual(impact(before, before)?.dependencies, []);
  assert.equal(impact(member("1.1.0"), before), undefined);
  const path = "packages/lib/package.json";
  const collision = { ...before, [path]: JSON.stringify({ ...JSON.parse(before[path]), ...command }) };
  assert.equal(impact(collision, collision), undefined);
});

it("Bun rejects ambiguous workspace membership and malformed manifests even when unchanged", () => {
  const malformed = [
    { workspaces: ["packages/*", "packages/lib"] }, { workspaces: ["packages/web"] },
    { workspaces: ["packages/*", "missing"] }, { workspaces: ["../*"] }, { workspaces: ["packages/**"] },
    { scripts: { test: false } }, { private: "false" }, { version: {} }, { type: 1 }, { main: [] }, { packageManager: "npm@10.0.0" },
  ];
  for (const invalid of malformed) {
    const input = (v: string) => {
      const files = workspace(v);
      files["package.json"] = JSON.stringify({ ...JSON.parse(files["package.json"]), ...invalid });
      return files;
    };
    assert.equal(impact(input("1.1.0"), input("1.0.0")), undefined, JSON.stringify(invalid));
  }
  const before = workspace("1.0.0"), after = workspace("1.1.0");
  for (const bad of [
    after["bun.lock"].replace('"":{"name"', '"unknown":{"name"'),
    after["bun.lock"].replace('"packages/web":', '"../web":'),
    after["bun.lock"].replace('"name":"web"', '"name":"@fx/lib"'),
    after["bun.lock"].replace('"workspace:*"', '"workspace:other"'),
  ]) assert.equal(impact({ ...after, "bun.lock": bad }, before), undefined, bad);
});

it("Bun rejects malformed JSONC, ambiguous layouts and unmatched edges on either side", () => {
  const text = lock(packages("1.0.1"));
  for (const bad of [
    text.slice(0, -1), text + "/*", text + ",", text.replace("1,", "1,,"), text.replace("1,", '1,"lockfileVersi\\u006fn":1,'),
    text.replace('"leaf":', '"missing":'), text.replace("alpha@1", "alias@1"), text.replace("leaf@1", "leaf@2"),
    text.replace('"alpha":', '"alpha":"^2.0.0","alpha":'), text.replace('"^1.0.0"', '"^1.1.0"'),
    lock(packages(), { lockfileVersion: 9 }), lock(packages(), { configVersion: 1 }),
    lock({ ...packages(), alpha: ["alpha@1.0.0", "", {}] }),
    lock({ ...packages(), leaf: tuple("leaf", "1.0.0", { unknown: true }) }),
    ...["unused", "alpha/leaf"].map((name) => lock({ ...packages(), [name]: tuple("unused", "1.0.0") })),
    ...["trustedDependencies", "patchedDependencies", "resolutions", "overrides"].map((key) => lock(packages("1.0.1"), { [key]: {} })),
  ]) {
    const files = { ...base, "bun.lock": bad };
    assert.equal(impact(files), undefined, bad);
    assert.equal(impact(base, files), undefined, bad);
  }
  for (const path of ["bun.lockb", "yarn.lock", "packages/lib/package.json", ".npmrc", "bunfig.toml"]) {
    const files = { ...base, [path]: "" };
    assert.equal(impact({ ...files, "bun.lock": text }, files), undefined, path);
  }
});
