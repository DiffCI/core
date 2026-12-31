// SPDX-License-Identifier: MIT
/** Synthetic Yarn workspace layouts, including Berry 4 grouped workspace descriptors. */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";
import { createRepository } from "../git-fixture.js";

type Files = Record<string, string>;
type Yarn = "Classic" | "Berry";
interface Versions {
  alpha?: string; beta?: string; leaf?: string; request?: string; orphan?: string;
  local?: string; entry?: "implicit" | "explicit";
}

const alphaTest = "packages/a/src/alpha.test.js";
const betaTest = "packages/b/src/beta.test.js";
const manifestA = "packages/a/package.json";
const indirect = (name: string) => ({ "packages/b/src/indirect.test.js": `require("${name}");\n` });

// a -> alpha -> leaf, b -> beta. A local link can also route a -> c -> beta.
function files(yarn: Yarn, versions: Versions = {}): Files {
  const { alpha = "1.0.0", beta = "1.0.0", leaf = "1.0.0", request = "^1.0.0", local, orphan, entry: main } = versions;
  const manifest = (name: string, fields: object = {}) => JSON.stringify({ name, private: true, version: "1.0.0", ...fields });
  const root = manifest("fixture", {
    packageManager: yarn === "Classic" ? "yarn@1.22.19" : "yarn@4.9.2",
    workspaces: ["packages/*"], scripts: { test: "node --test" },
  });
  const tree: Files = {
    "package.json": root,
    [manifestA]: manifest("a", { dependencies: { alpha: request, c: local } }),
    "packages/b/package.json": manifest("b", { dependencies: { beta: "^1.0.0" } }),
  };
  if (local) {
    tree["packages/c/package.json"] = manifest("c", {
      dependencies: main && { beta: "^1.0.0" }, main: main === "explicit" ? "./index.js" : undefined,
    });
    if (main) {
      tree["packages/c/index.js"] = 'module.exports = require("beta");\n';
      tree[alphaTest] = 'require("c");\n';
    }
  }
  if (yarn === "Classic") {
    const entry = (name: string, version: string, range = "^1.0.0") => {
      const pin = (version === "1.0.0" ? "a" : "b").repeat(40);
      const key = `${name}@${range}`;
      return `${/[ >|]/.test(range) ? JSON.stringify(key) : key}:\n  version "${version}"\n  resolved "https://registry.example.invalid/${name}/-/${name}-${version}.tgz#${pin}"\n`;
    };
    tree["yarn.lock"] = "# yarn lockfile v1\n\n" + entry("alpha", alpha, request) + '  dependencies:\n    leaf "^1.0.0"\n\n'
      + entry("beta", beta) + "\n" + entry("leaf", leaf) + (orphan ? "\n" + entry("orphan", orphan) : "");
    return tree;
  }

  const workspace = (locator: string, deps = "", key = locator) =>
    `"${key}":\n  version: 0.0.0-use.local\n  resolution: "${locator}"\n${deps}  languageName: unknown\n  linkType: soft\n`;
  const entry = (name: string, version: string, range = "^1.0.0", deps = "") =>
    `"${name}@npm:${range}":\n  version: ${version}\n  resolution: "${name}@npm:${version}"\n${deps}  languageName: node\n  linkType: hard\n`;
  tree[".yarnrc.yml"] = "nodeLinker: node-modules\n";
  tree["yarn.lock"] = "__metadata:\n  version: 8\n  cacheKey: 10c0\n"
    + workspace("fixture@workspace:.")
    + workspace("a@workspace:packages/a", `  dependencies:\n    alpha: "npm:${request}"\n` + (local ? `    c: "${local}"\n` : ""))
    + workspace("b@workspace:packages/b", '  dependencies:\n    beta: "npm:^1.0.0"\n')
    + entry("alpha", alpha, request, '  dependencies:\n    leaf: "npm:^1.0.0"\n')
    + entry("beta", beta) + entry("leaf", leaf) + (orphan ? entry("orphan", orphan) : "");
  if (local) {
    const deps = main ? '  dependencies:\n    beta: "npm:^1.0.0"\n' : "";
    tree["yarn.lock"] += workspace("c@workspace:packages/c", deps, `c@${local}, c@workspace:packages/c`);
  }
  return tree;
}

async function analyze(before: Files, after: Files, extra: Files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "diffci-yarn-workspaces-"));
  try {
    const [base, head] = createRepository(dir, {
      ".github/workflows/checks.yml": "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node --test\n",
      "packages/a/src/use.js": 'module.exports = require("alpha");\n',
      [alphaTest]: 'require("./use.js");\n',
      [betaTest]: 'require("beta");\n',
      "src/plain.test.js": 'require("node:test")("independent", () => {});\n',
      ...before, ...extra,
    }, after);
    return await analyzeCheckout({ repoPath: dir, base: base!, head: head! });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function selected({ plan, impact }: Awaited<ReturnType<typeof analyze>>, expected: string[]) {
  assert.deepEqual(impact.fallbackReasons, []);
  assert.equal(plan.mode, "SELECTIVE");
  assert.deepEqual([...plan.selectedTests].sort(), [...expected].sort());
  assert.ok(plan.skippedTests.includes("src/plain.test.js"));
}

for (const yarn of ["Classic", "Berry"] as const) {
  const before = files(yarn);
  const bump = files(yarn, { alpha: "1.1.0" });
  const transitive = files(yarn, { leaf: "1.0.1" });
  // Classic omits peer dependencies, so even a beta importer can see an alpha bump.
  const expected = yarn === "Classic" ? [alphaTest, betaTest] : [alphaTest];

  for (const path of ["package.json", manifestA]) {
    it(`${yarn} distinguishes root and member peerDependencies in ${path}`, async () => {
      const pkg = { ...JSON.parse(before[path]), peerDependencies: { canvas: "^2.0.0" } };
      const fields = { [path]: JSON.stringify(pkg) };
      const { plan } = await analyze({ ...before, ...fields }, { ...bump, ...fields });
      assert.equal(plan.mode, "FULL");
      assert.deepEqual([...plan.selectedTests].sort(), [alphaTest, betaTest, "src/plain.test.js"]);
      const detail = path === "package.json" ? " (unsupported root manifest field: peerDependencies)" : "";
      assert.ok(plan.fallbackReasons.includes(`Lockfile changed; full validation required: yarn.lock${detail}`));
    });
  }

  it(`${yarn} attributes a direct bump and keeps raw lockfile readers`, async () => {
    const reader = "src/lock.test.js";
    selected(await analyze(before, bump, { [reader]: 'require("node:fs").readFileSync("yarn.lock");\n' }), [...expected, reader]);
  });

  for (const request of [">=1.0.0", "^0.9.0 || ^1.0.0"]) {
    it(`${yarn} narrows a beta bump with an unchanged alpha request of ${request}`, async () => {
      const result = await analyze(files(yarn, { request }), files(yarn, { request, beta: "1.1.0" }));
      selected(result, yarn === "Classic" ? [alphaTest, betaTest] : [betaTest]);
    });
  }

  it(`${yarn} follows an upgrade from one matching alternative to another`, async () => {
    const request = "^0.9.0 || >=1.0.0";
    selected(await analyze(files(yarn, { request, alpha: "0.9.4" }), files(yarn, { request, alpha: "2.0.0" })), expected);
  });

  it(`${yarn} follows a transitive bump through the declaring workspace`, async () => {
    selected(await analyze(before, transitive), expected);
  });

  it(`${yarn} pairs a request edit with its lock entry and keeps manifest readers`, async () => {
    const after = files(yarn, { alpha: "1.1.0", request: "^1.1.0" });
    const reader = "src/manifest.test.js";
    selected(await analyze(before, after, { [reader]: `require("node:fs").readFileSync("${manifestA}");\n` }), [...expected, reader]);
  });

  for (const [name, after] of [["leaf", transitive], ["alpha", bump]] as const) {
    it(`${yarn} blocks b's undeclared import of moved ${name} in a's tree`, async () => {
      const result = await analyze(before, after, indirect(name));
      assert.equal(result.plan.mode, "FULL");
      assert.ok(result.impact.fallbackReasons.some((reason) => reason.includes(`undeclared dependencies (${name})`)));
    });
  }

  it(`${yarn} narrows with an unchanged leaf and retains possible Classic peer consumers`, async () => {
    const after = files(yarn, { beta: "1.0.1" });
    // The test imports leaf directly. Classic omits leaf's potential peer on beta, so even
    // selecting all declared dependency importers could miss this test.
    selected(await analyze(before, after, indirect("leaf")),
      yarn === "Classic" ? [...expected, "packages/b/src/indirect.test.js"] : [betaTest]);
  });

  it(`${yarn} ignores an undeclared package absent from both lockfiles`, async () => {
    selected(await analyze(before, bump, indirect("never-installed")), expected);
  });

  const duplicate = { "packages/c/package.json": before[manifestA] };
  const pnp = { ".yarnrc.yml": "nodeLinker: pnp\n" };
  for (const [reason, base, head] of [
    ["base below the minimum", files(yarn, { request: ">=1.1.0" }), files(yarn, { request: ">=1.1.0", alpha: "1.1.0" })],
    ["prerelease under a stable range", before, files(yarn, { request: ">=1.0.0", alpha: "1.1.0-rc.1" })],
    ["unsupported alternative after a match", before, files(yarn, { request: "^1.0.0 || <0.9.0" })],
    ["resolution outside the requested range", before, files(yarn, { alpha: "2.0.0" })],
    ...['"scripts":{"test":false}', '"name":"other"'].map((invalid) => {
      const member = { [manifestA]: before[manifestA].replace('{"name"', `{${invalid},"name"`) };
      return [`invalid member field ${invalid}`, { ...before, ...member }, { ...bump, ...member }] as const;
    }),
    ["malformed lock", before, { "yarn.lock": bump["yarn.lock"] + "bad: [\n" }],
    ["unmapped resolution alongside a direct bump", before, files(yarn, { alpha: "1.1.0", orphan: "1.0.0" })],
    ["stale workspace request", before, { ...bump, [manifestA]: files(yarn, { request: "^1.1.0" })[manifestA] }],
    ["duplicate workspace name", { ...before, ...duplicate }, { ...bump, ...duplicate }],
    ["root package edit", before, { ...bump, "package.json": JSON.stringify({ ...JSON.parse(before["package.json"]), version: "1.0.1" }) }],
    ["unsupported linker", { ...before, ...pnp }, { ...bump, ...pnp }],
  ] as const) {
    it(`${yarn} keeps full validation on ${reason}`, async () => {
      const result = await analyze(base, head);
      assert.equal(result.plan.mode, "FULL");
      assert.match(result.impact.fallbackReasons.join("\n"), /Lockfile changed; full validation required: yarn\.lock/);
    });
  }
}

it("Berry rejects conflicting checksums for one resolution reached by two requests", async () => {
  const before = files("Berry");
  const lock = before["yarn.lock"].replace('resolution: "beta@npm:1.0.0"',
    'resolution: "beta@npm:1.0.0"\n  dependencies:\n    leaf: "npm:~1.0.0"');
  const grouped = lock.replace('"leaf@npm:^1.0.0"', '"leaf@npm:^1.0.0, leaf@npm:~1.0.0"');
  const conflict = lock + lock.slice(lock.indexOf('"leaf@npm:^1.0.0"')).replace("^1.0.0", "~1.0.0")
    + `  checksum: ${"a".repeat(128)}\n`;
  const result = await analyze({ ...before, "yarn.lock": grouped }, { "yarn.lock": conflict });
  assert.equal(result.plan.mode, "FULL");
});

// Berry 4.9.2 serializes peer requests separately, keeps both the npm and
// built-in patch record, and may omit the checksum on optional platform builds.
function berryMetadata(kind: "peer" | "patch" | "conditions", versions: Versions = {}): Files {
  const tree = files("Berry", versions);
  let lock = tree["yarn.lock"];
  const connect = (deps: string) => {
    lock = lock.replace('resolution: "beta@npm:1.0.0"\n', 'resolution: "beta@npm:1.0.0"\n  dependencies:\n' + deps);
  };
  const npm = (name: string, fields = "") =>
    '"' + name + '@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "' + name + '@npm:1.0.0"\n' + fields + '  languageName: node\n  linkType: hard\n';
  if (kind === "peer") {
    connect('    plugin: "npm:^1.0.0"\n    host: "npm:^1.0.0"\n');
    lock += npm("plugin", "  peerDependencies:\n    host: ^1.0.0\n") + npm("host");
  } else if (kind === "patch") {
    connect('    typescript: "npm:^1.0.0"\n');
    const fields = "  bin:\n    tsc: ./bin/tsc\n  checksum: 10c0/";
    lock += npm("typescript", fields + "a".repeat(128) + "\n");
    lock += npm("typescript", fields + "b".repeat(128) + "\n")
      .replace("typescript@npm:^1.0.0", "typescript@patch:typescript@npm%3A^1.0.0#optional!builtin<compat/typescript>")
      .replace("typescript@npm:1.0.0", "typescript@patch:typescript@npm%3A1.0.0#optional!builtin<compat/typescript>::version=1.0.0&hash=5786d5");
  } else {
    connect('    native: "npm:^1.0.0"\n  dependenciesMeta:\n    native:\n      optional: true\n');
    lock += npm("native", "  conditions: os=linux & (cpu=arm64 | cpu=x64) & libc=musl\n");
  }
  return { ...tree, "yarn.lock": lock };
}

for (const kind of ["peer", "patch", "conditions"] as const) {
  it(`Berry narrows an unrelated bump beside unchanged ${kind} metadata`, async () => {
    selected(await analyze(berryMetadata(kind), berryMetadata(kind, { alpha: "1.1.0" })), [alphaTest]);
  });
}

it("Berry allows an optional platform patch with a checksum only on its npm source", async () => {
  const fixture = (alpha: string, optional = true) => {
    const tree = berryMetadata("conditions", { alpha });
    tree["yarn.lock"] = tree["yarn.lock"].replaceAll("native", "fsevents")
      .replace("os=linux & (cpu=arm64 | cpu=x64) & libc=musl", "os=darwin")
      .replace("  conditions:", "  checksum: 10c0/" + "a".repeat(128) + "\n  conditions:")
      + '"fsevents@patch:fsevents@npm%3A^1.0.0#optional!builtin<compat/fsevents>":\n'
      + '  version: 1.0.0\n  resolution: "fsevents@patch:fsevents@npm%3A1.0.0#optional!builtin<compat/fsevents>::version=1.0.0&hash=df0bf1"\n'
      + "  conditions: os=darwin\n  languageName: node\n  linkType: hard\n";
    if (!optional) tree["yarn.lock"] = tree["yarn.lock"].replace("  dependenciesMeta:\n    fsevents:\n      optional: true\n", "");
    return tree;
  };
  selected(await analyze(fixture("1.0.0"), fixture("1.1.0")), [alphaTest]);
  assert.equal((await analyze(fixture("1.0.0", false), fixture("1.1.0", false))).plan.mode, "FULL");
});

it("Berry keeps the peer consumer when only its provider moves", async () => {
  const before = berryMetadata("peer");
  const lock = before["yarn.lock"].replace('version: 1.0.0\n  resolution: "host@npm:1.0.0"', 'version: 1.1.0\n  resolution: "host@npm:1.1.0"');
  const result = await analyze(before, { "yarn.lock": lock });
  assert.equal(result.plan.mode, "FULL");
  assert.ok(result.plan.selectedTests.includes(betaTest));
});

it("Berry rejects conflicting peer declarations for one npm resolution", async () => {
  const fixture = (alpha: string) => {
    const tree = berryMetadata("peer", { alpha });
    // The workspace requests the same plugin as beta, this time without its peer.
    tree["packages/b/package.json"] = JSON.stringify({ name: "b", dependencies: { beta: "^1.0.0", plugin: "1.0.0" } });
    tree["yarn.lock"] = tree["yarn.lock"].replace('    beta: "npm:^1.0.0"', '    beta: "npm:^1.0.0"\n    plugin: "npm:1.0.0"')
      + '"plugin@npm:1.0.0":\n  version: 1.0.0\n  resolution: "plugin@npm:1.0.0"\n  languageName: node\n  linkType: hard\n';
    return tree;
  };
  assert.equal((await analyze(fixture("1.0.0"), fixture("1.1.0"))).plan.mode, "FULL");
});

it("Berry rejects a wildcard peer with a prerelease provider", async () => {
  const fixture = (alpha: string) => {
    const tree = berryMetadata("peer", { alpha });
    tree["yarn.lock"] = tree["yarn.lock"].replace("host: ^1.0.0", 'host: "*"')
      .replace('host: "npm:^1.0.0"', 'host: "npm:1.0.0-rc.1"')
      .replace('host@npm:^1.0.0', 'host@npm:1.0.0-rc.1')
      .replace('version: 1.0.0\n  resolution: "host@npm:1.0.0"', 'version: 1.0.0-rc.1\n  resolution: "host@npm:1.0.0-rc.1"');
    return tree;
  };
  assert.equal((await analyze(fixture("1.0.0"), fixture("1.1.0"))).plan.mode, "FULL");
});

it("Berry keeps full validation when a dependency below the peer provider changes", async () => {
  const fixture = (leaf: string) => {
    const tree = berryMetadata("peer", { leaf });
    tree["yarn.lock"] = tree["yarn.lock"].replace('resolution: "host@npm:1.0.0"',
      'resolution: "host@npm:1.0.0"\n  dependencies:\n    leaf: "npm:^1.0.0"');
    return tree;
  };
  assert.equal((await analyze(fixture("1.0.0"), fixture("1.1.0"))).plan.mode, "FULL");
});

for (const [kind, label, oldField, newField] of [
  ["peer", "missing sibling", '    host: "npm:^1.0.0"\n', ""],
  ["peer", "incompatible peer", "host: ^1.0.0", "host: ^2.0.0"],
  ["peer", "optional peer", "peerDependencies:", "peerDependenciesMeta:\n    host:\n      optional: true\n  peerDependencies:"],
  ["patch", "custom patch", "optional!builtin<compat/typescript>", "./local.patch"],
  ["patch", "unpaired descriptor", "npm%3A^1.0.0", "npm%3A~1.0.0"],
  ["patch", "malformed bin", "bin:\n    tsc: ./bin/tsc\n  checksum: 10c0/b", "bin: [[tsc, ./bin/tsc]]\n  checksum: 10c0/b"],
  ["conditions", "unknown platform syntax", "os=linux", "target=linux"],
  ["conditions", "mixed alternatives", "cpu=x64", "os=win32"],
  ["conditions", "invalid optional flag", "optional: true", 'optional: "true"'],
] as const) {
  it(`Berry rejects ${label} even when unchanged`, async () => {
    const fixture = (alpha: string) => {
      const tree = berryMetadata(kind, { alpha });
      assert.ok(tree["yarn.lock"].includes(oldField));
      tree["yarn.lock"] = tree["yarn.lock"].replaceAll(oldField, newField);
      return tree;
    };
    assert.equal((await analyze(fixture("1.0.0"), fixture("1.1.0"))).plan.mode, "FULL");
  });
}

for (const [kind, label, field, replacement] of [
  ["peer", "peer request", "host: ^1.0.0", 'host: "*"'],
  ["patch", "built-in patch locator", "hash=5786d5", "hash=123abc"],
  ["patch", "patched checksum", "b".repeat(128), "c".repeat(128)],
  ["conditions", "platform condition", "os=linux", "os=darwin"],
] as const) {
  it(`Berry rejects a changed ${label} alongside a normal bump`, async () => {
    const after = berryMetadata(kind, { alpha: "1.1.0" });
    assert.ok(after["yarn.lock"].includes(field));
    after["yarn.lock"] = after["yarn.lock"].replace(field, replacement);
    assert.equal((await analyze(berryMetadata(kind), after)).plan.mode, "FULL");
  });
}

it("Berry accepts a stable grouped workspace link", async () => {
  const before = files("Berry", { local: "workspace:*" });
  selected(await analyze(before, files("Berry", { local: "workspace:*", alpha: "1.1.0" })), [alphaTest]);
});

for (const entry of ["implicit", "explicit"] as const) {
  it(`Berry retains the consumer of a linked package with an ${entry} index.js entry`, async () => {
    const link = { local: "workspace:*", entry };
    const result = await analyze(files("Berry", link), files("Berry", { ...link, beta: "1.1.0" }));
    // Even when the graph cannot map the implicit entry, dropping a's test is unsafe.
    assert.ok(result.plan.selectedTests.includes(alphaTest));
    assert.ok(result.plan.selectedTests.includes(betaTest));
    if (entry === "explicit") selected(result, [alphaTest, betaTest]);
  });
}

it("Classic keeps full validation for a local workspace linked by a semver request", async () => {
  const link = { local: "^1.0.0", entry: "implicit" } as const;
  const result = await analyze(files("Classic", link), files("Classic", { ...link, beta: "1.1.0" }));
  assert.equal(result.plan.mode, "FULL");
  assert.ok(result.plan.selectedTests.includes(alphaTest));
});

it("Berry rejects a changed workspace request even when its resolution stays local", async () => {
  const before = files("Berry", { local: "workspace:*" });
  const changed = await analyze(before, files("Berry", { local: "workspace:^", alpha: "1.1.0" }));
  assert.equal(changed.plan.mode, "FULL");
  assert.match(changed.impact.fallbackReasons.join("\n"), /Lockfile changed; full validation required: yarn\.lock/);
});

// Before an install the root has no link in node_modules, so its import is not an edge to its source.
it("Berry keeps full validation when a member depends on the root workspace without an install", async () => {
  const layout = (beta: string): Files => {
    const tree = files("Berry", { beta });
    const root = JSON.parse(tree["package.json"]);
    const member = JSON.parse(tree[manifestA]);
    tree["package.json"] = JSON.stringify({ ...root, main: "./index.js", dependencies: { beta: "^1.0.0" } });
    tree[manifestA] = JSON.stringify({ ...member, dependencies: { ...member.dependencies, fixture: "workspace:*" } });
    tree["index.js"] = 'module.exports = require("beta");\n';
    tree[alphaTest] = 'require("fixture");\n';
    tree["yarn.lock"] = tree["yarn.lock"]
      .replace('"fixture@workspace:."', '"fixture@workspace:*, fixture@workspace:."')
      .replace('resolution: "fixture@workspace:."\n', 'resolution: "fixture@workspace:."\n  dependencies:\n    beta: "npm:^1.0.0"\n')
      .replace('    alpha: "npm:^1.0.0"\n', '    alpha: "npm:^1.0.0"\n    fixture: "workspace:*"\n');
    return tree;
  };
  const result = await analyze(layout("1.0.0"), layout("1.1.0"));
  assert.equal(result.plan.mode, "FULL");
  assert.match(result.impact.fallbackReasons.join("\n"), /alpha\.test\.js has an unresolved import/);
});

for (const yarn of ["Classic", "Berry"] as const) {
  it(`${yarn} selects a workspace test that runs a moved transitive package's executable`, async () => {
    const withBin = (leaf: string) => {
      const tree = files(yarn, { leaf });
      if (yarn === "Berry") tree["yarn.lock"] = tree["yarn.lock"].replace(`resolution: "leaf@npm:${leaf}"\n`, `resolution: "leaf@npm:${leaf}"\n  bin:\n    leaf-runner: cli.js\n`);
      return tree;
    };
    const runner = "packages/b/src/runner.test.js";
    const expected = yarn === "Classic" ? [alphaTest, betaTest] : [alphaTest];
    selected(await analyze(withBin("1.0.0"), withBin("1.0.1"), {
      [runner]: 'const { execFileSync } = require("node:child_process");\nexecFileSync("leaf-runner");\n',
    }), [...expected, runner]);
  });
}

it("Classic keeps a nested version's executable when the root version has none", async () => {
  const layout = (alpha: string) => {
    const tree = files("Classic", { alpha });
    const root = JSON.parse(tree["package.json"]);
    tree["package.json"] = JSON.stringify({ ...root, dependencies: { alpha: "^2.0.0" } });
    tree["yarn.lock"] += '\nalpha@^2.0.0:\n  version "2.0.0"\n  resolved "https://registry.example.invalid/alpha/-/alpha-2.0.0.tgz#' + "c".repeat(40) + '"\n';
    return tree;
  };
  const runner = "src/runner.test.js";
  const rootTest = "src/root.test.js";
  selected(await analyze(layout("1.0.0"), layout("1.0.1"), {
    ".gitignore": "node_modules/\n",
    "node_modules/alpha/package.json": JSON.stringify({ name: "alpha", version: "2.0.0" }),
    "node_modules/beta/package.json": JSON.stringify({ name: "beta", version: "1.0.0" }),
    "node_modules/leaf/package.json": JSON.stringify({ name: "leaf", version: "1.0.0" }),
    "packages/a/node_modules/alpha/package.json": JSON.stringify({ name: "alpha", version: "1.0.1", bin: { "alpha-runner": "cli.js" } }),
    [rootTest]: 'require("alpha");\n',
    [runner]: 'const { execFileSync } = require("node:child_process");\nexecFileSync("packages/a/node_modules/.bin/alpha-runner");\n',
  }), [alphaTest, betaTest, rootTest, runner]);
});

it("Berry keeps a test that runs an installed executable omitted from the lock entry", async () => {
  const runner = "src/runner.test.js";
  const other = "src/other.test.js";
  const before = files("Berry");
  const after = files("Berry", { leaf: "1.0.1" });
  selected(await analyze(before, after, {
    ".gitignore": "node_modules/\n",
    "node_modules/alpha/package.json": JSON.stringify({ name: "alpha", version: "1.0.0" }),
    "node_modules/leaf/package.json": JSON.stringify({ name: "leaf", version: "1.0.1", bin: { "leaf-runner": "cli.js" } }),
    [runner]: 'const { execFileSync } = require("node:child_process");\nexecFileSync("leaf-runner");\n',
    // The replaced leaf may have provided this one: nothing installed can rule it out.
    [other]: 'const { execFileSync } = require("node:child_process");\nexecFileSync("other-tool");\n',
  }), [alphaTest, other, runner]);
});

it("Berry keeps full validation when only one version records its executables", async () => {
  const before = files("Berry");
  before["yarn.lock"] = before["yarn.lock"].replace('resolution: "leaf@npm:1.0.0"\n',
    'resolution: "leaf@npm:1.0.0"\n  bin:\n    legacy-runner: cli.js\n');
  const result = await analyze(before, files("Berry", { leaf: "1.0.1" }), {
    "src/runner.test.js": 'const { execFileSync } = require("node:child_process");\nexecFileSync("leaf-runner");\n',
  });
  assert.equal(result.plan.mode, "FULL");
});

for (const yarn of ["Classic", "Berry"] as const) {
  it(`${yarn} keeps a workspace test that runs a command the new version no longer has`, async () => {
    const runner = "packages/b/src/runner.test.js";
    selected(await analyze(files(yarn), files(yarn, { leaf: "1.0.1" }), {
      ".gitignore": "node_modules/\n",
      "node_modules/alpha/package.json": JSON.stringify({ name: "alpha", version: "1.0.0" }),
      "node_modules/beta/package.json": JSON.stringify({ name: "beta", version: "1.0.0" }),
      "node_modules/leaf/package.json": JSON.stringify({ name: "leaf", version: "1.0.1", bin: { "new-runner": "cli.js" } }),
      [runner]: 'const { execFileSync } = require("node:child_process");\nexecFileSync("old-runner");\n',
    }), yarn === "Classic" ? [alphaTest, betaTest, runner] : [alphaTest, runner]);
  });
}
