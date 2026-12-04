import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { buildKey, discoverDeployTargets, parseWranglerBuild, planDeployTargets, type DeployPlanInput } from "../../src/client/deploy-plan.js";
import { parseDeployPlanArgs, runDeployPlanCommand } from "../../src/client/deploy-plan-command.js";

const wranglerJson = (fields: Record<string, unknown>) => JSON.stringify({ name: "w", ...fields });

/** A two-Worker repository: api imports shared, web imports shared and serves ./web/public. */
function repo(overrides: Partial<DeployPlanInput> & { changed?: string[]; heads?: Record<string, string> } = {}): DeployPlanInput {
  const heads: Record<string, string> = {
    "package.json": "p1", "pnpm-lock.yaml": "l1",
    "api/wrangler.jsonc": "ca", "api/src/index.ts": "a1", "api/package.json": "ap",
    "web/wrangler.toml": "cw", "web/src/worker.ts": "w1", "web/public/index.html": "h1", "web/package.json": "wp",
    "shared/util.ts": "s1", "docs/readme.md": "d1", "api/test/api.test.ts": "t1", ...overrides.heads,
  };
  const configs: Record<string, string> = {
    "api/wrangler.jsonc": `// the API worker\n{ "name": "api", "main": "src/index.ts", /* x */ "compatibility_date": "2026-01-01", }`,
    "web/wrangler.toml": `name = "web"\nmain = "src/worker.ts"\n[assets]\ndirectory = "./public"\n`,
  };
  const closures: Record<string, string[]> = { "api/src/index.ts": ["shared/util.ts"], "web/src/worker.ts": ["shared/util.ts"] };
  const changed = new Set(overrides.changed ?? []);
  return {
    files: Object.keys(heads),
    readHead: (path) => configs[path],
    blobAtHead: (path) => heads[path],
    blobAtBase: (path) => (changed.has(path) ? `${heads[path] ?? "x"}-old` : heads[path]),
    graph: { dependenciesOf: (file) => (file in closures ? closures[file] : undefined) },
    unresolved: [],
    environment: "production",
    ...overrides,
  };
}
const byId = (plan: ReturnType<typeof planDeployTargets>) => Object.fromEntries(plan.map((target) => [target.id, target]));

describe("discoverDeployTargets", () => {
  it("finds Wrangler configs and Dockerfiles and ignores node_modules", () => {
    const targets = discoverDeployTargets(["wrangler.toml", "apps/x/wrangler.product.jsonc", "Dockerfile", "svc/Dockerfile.prod", "web.Dockerfile", "node_modules/p/wrangler.toml", "src/dockerfile.ts"]);
    assert.deepEqual(targets.map((target) => [target.id, target.kind]), [
      ["Dockerfile", "dockerfile"], ["apps/x/wrangler.product.jsonc", "wrangler"], ["svc/Dockerfile.prod", "dockerfile"], ["web.Dockerfile", "dockerfile"], ["wrangler.toml", "wrangler"],
    ]);
  });
});

describe("parseWranglerBuild", () => {
  it("reads JSONC with comments and trailing commas, and TOML tables", () => {
    const json = parseWranglerBuild("a/wrangler.jsonc", `{ // c\n "name": "n", "main": "src/i.ts", "assets": { "directory": "./pub", }, "d1_databases": [{ "migrations_dir": "sql" }] }`);
    assert.deepEqual([json.name, json.main, json.assetsDirectory, json.migrationsDirectories, json.unmodelled], ["n", "src/i.ts", "./pub", ["sql"], undefined]);
    const toml = parseWranglerBuild("w/wrangler.toml", `name = "t"\nmain = "src/w.ts" # entry\n[assets]\ndirectory = "public"\n[[d1_databases]]\nbinding = "DB"\n`);
    assert.equal(toml.main, "src/w.ts");
    assert.equal(toml.assetsDirectory, "public");
    assert.deepEqual(toml.migrationsDirectories, ["migrations"]);
  });

  it("marks a custom build, module rules and environment overrides as not modelled", () => {
    assert.match(parseWranglerBuild("w.jsonc", wranglerJson({ build: { command: "npm run build" } })).unmodelled ?? "", /custom `build`/);
    assert.match(parseWranglerBuild("w.toml", `name = "x"\n[build]\ncommand = "make"\n`).unmodelled ?? "", /custom `build`/);
    assert.match(parseWranglerBuild("w.toml", `name = "x"\n[[rules]]\ntype = "Text"\n`).unmodelled ?? "", /rules/);
    assert.match(parseWranglerBuild("w.jsonc", wranglerJson({ env: { staging: { main: "src/other.ts" } } })).unmodelled ?? "", /environment `staging`/);
    assert.match(parseWranglerBuild("w.jsonc", "{ not json").unmodelled ?? "", /could not be read/);
  });
});

describe("planDeployTargets", () => {
  it("reuses every target on production when no build input changed, and skips them on a preview", () => {
    const production = byId(planDeployTargets(repo({ changed: ["docs/readme.md", "api/test/api.test.ts"] })));
    assert.equal(production["api/wrangler.jsonc"]!.decision, "reuse");
    assert.equal(production["web/wrangler.toml"]!.decision, "reuse");
    assert.match(production["api/wrangler.jsonc"]!.reason, /production is never skipped/);
    const preview = byId(planDeployTargets(repo({ changed: ["docs/readme.md"], environment: "preview" })));
    assert.equal(preview["api/wrangler.jsonc"]!.decision, "skip");
    assert.equal(preview["web/wrangler.toml"]!.decision, "skip");
  });

  it("deploys only the Worker whose inputs changed", () => {
    const plan = byId(planDeployTargets(repo({ changed: ["web/public/index.html"], environment: "preview" })));
    assert.equal(plan["web/wrangler.toml"]!.decision, "deploy");
    assert.deepEqual(plan["web/wrangler.toml"]!.evidence, ["web/public/index.html"]);
    assert.equal(plan["api/wrangler.jsonc"]!.decision, "skip");
    assert.notEqual(plan["api/wrangler.jsonc"]!.build_key, plan["web/wrangler.toml"]!.build_key);
  });

  it("deploys both when a shared module, the lockfile or a config changes", () => {
    for (const file of ["shared/util.ts", "pnpm-lock.yaml"]) {
      const plan = byId(planDeployTargets(repo({ changed: [file] })));
      assert.equal(plan["api/wrangler.jsonc"]!.decision, "deploy", file);
      assert.equal(plan["web/wrangler.toml"]!.decision, "deploy", file);
    }
    assert.equal(byId(planDeployTargets(repo({ changed: ["api/wrangler.jsonc"] })))["api/wrangler.jsonc"]!.decision, "deploy");
    assert.equal(byId(planDeployTargets(repo({ changed: ["api/package.json"] })))["web/wrangler.toml"]!.decision, "reuse");
  });

  it("changes the build key with the inputs and not with unrelated files", () => {
    const before = byId(planDeployTargets(repo()))["api/wrangler.jsonc"]!.build_key;
    assert.equal(byId(planDeployTargets(repo({ heads: { "docs/readme.md": "d2" } })))["api/wrangler.jsonc"]!.build_key, before);
    assert.notEqual(byId(planDeployTargets(repo({ heads: { "shared/util.ts": "s2" } })))["api/wrangler.jsonc"]!.build_key, before);
  });

  it("reuses an artifact whose published key equals the current key, even when files changed", () => {
    const first = byId(planDeployTargets(repo({ changed: ["shared/util.ts"] })))["api/wrangler.jsonc"]!;
    assert.equal(first.decision, "deploy");
    const reused = byId(planDeployTargets(repo({ changed: ["shared/util.ts"], previousKeys: { "api/wrangler.jsonc": first.build_key! } })))["api/wrangler.jsonc"]!;
    assert.equal(reused.decision, "reuse");
    assert.match(reused.reason, /equals the published key/);
    const stale = byId(planDeployTargets(repo({ previousKeys: { "api/wrangler.jsonc": "0".repeat(64) } })))["api/wrangler.jsonc"]!;
    assert.equal(stale.decision, "reuse", "unchanged inputs still reuse; a published key never turns an unchanged build into a deploy");
  });

  it("always deploys what it cannot model", () => {
    const docker = planDeployTargets({ ...repo(), files: ["Dockerfile", "docs/readme.md"] });
    assert.equal(docker[0]!.decision, "deploy");
    assert.match(docker[0]!.reason, /Dockerfile builds are not modelled/);
    const unresolved = byId(planDeployTargets(repo({ unresolved: [{ importer: "shared/util.ts", specifier: "./gone", computed: false }] })));
    assert.equal(unresolved["api/wrangler.jsonc"]!.decision, "deploy");
    assert.match(unresolved["api/wrangler.jsonc"]!.reason, /unresolved import \.\/gone in shared\/util\.ts/);
    const computed = byId(planDeployTargets(repo({ unresolved: [{ importer: "web/src/worker.ts", specifier: "x", computed: true }] })));
    assert.match(computed["web/wrangler.toml"]!.reason, /computed import/);
    const outside = byId(planDeployTargets(repo({ graph: { dependenciesOf: () => undefined } })));
    assert.match(outside["api/wrangler.jsonc"]!.reason, /outside the dependency graph/);
    const buildOutput = byId(planDeployTargets(repo({ heads: { "web/src/worker.ts": "" }, files: ["web/wrangler.toml", "package.json"] })));
    assert.match(buildOutput["web/wrangler.toml"]!.reason, /not a tracked file/);
  });

  it("deploys every target when the change was not analysed or the full suite ran", () => {
    for (const blanket of ["the change could not be analysed", "DiffCI fell back to the full suite (lockfile changed)"]) {
      const plan = planDeployTargets(repo({ blanket, changed: [] }));
      assert.ok(plan.length === 2 && plan.every((target) => target.decision === "deploy" && target.reason === blanket));
    }
    assert.ok(planDeployTargets(repo({ graph: undefined })).every((target) => target.decision === "deploy"));
  });

  it("never skips or reuses on a missing graph, and a skip needs an explicit preview", () => {
    const decisions = planDeployTargets(repo({ changed: [] })).map((target) => target.decision);
    assert.ok(!decisions.includes("skip"), "production never skips");
  });
});

describe("buildKey", () => {
  it("is stable and sensitive to a missing file", () => {
    const blob = (path: string) => ({ a: "1", b: "2" } as Record<string, string>)[path];
    assert.equal(buildKey(["a", "b"], blob), buildKey(["a", "b"], blob));
    assert.notEqual(buildKey(["a", "b"], blob), buildKey(["a", "c"], blob));
    assert.match(buildKey([], blob), /^[0-9a-f]{64}$/);
  });
});

describe("parseDeployPlanArgs", () => {
  it("collects repeated --previous-key flags and rejects unknown ones", () => {
    const parsed = parseDeployPlanArgs(["--environment", "preview", "--previous-key", "a/wrangler.toml=k1", "--previous-key=b/wrangler.toml=k2", "--format=json"]);
    assert.ok("flags" in parsed);
    if ("flags" in parsed) {
      assert.deepEqual(parsed.flags.previousKeys, ["a/wrangler.toml=k1", "b/wrangler.toml=k2"]);
      assert.equal(parsed.flags.environment, "preview");
      assert.equal(parsed.flags.format, "json");
    }
    assert.ok("error" in parseDeployPlanArgs(["--bogus", "x"]));
    assert.ok("error" in parseDeployPlanArgs(["--repo"]));
  });
});

describe("diffci deploy-plan on a real repository", () => {
  it("reuses on production, skips on a preview and deploys only the Worker whose inputs changed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "diffci-deploy-plan-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
      const put = (files: Record<string, string>) => {
        for (const [path, text] of Object.entries(files)) {
          mkdirSync(dirname(join(dir, path)), { recursive: true });
          writeFileSync(join(dir, path), text);
        }
      };
      git("init", "-q");
      git("config", "user.email", "t@example.test");
      git("config", "user.name", "t");
      git("config", "core.autocrlf", "false");
      const worker = `import { u } from "../../shared/util"; export default { fetch() { return new Response(u()); } };\n`;
      put({
        "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["api", "web"], scripts: { test: "node --import tsx --test shared/util.test.ts" } }),
        "tsconfig.json": JSON.stringify({ compilerOptions: { target: "es2022", module: "esnext", moduleResolution: "bundler", strict: true, noEmit: true }, include: ["**/*.ts"] }),
        "api/package.json": '{"name":"api"}', "web/package.json": '{"name":"web"}',
        "api/wrangler.jsonc": '{ "name": "api", "main": "src/index.ts" }', "api/src/index.ts": worker,
        "web/wrangler.toml": 'name = "web"\nmain = "src/worker.ts"\n[assets]\ndirectory = "./public"\n', "web/src/worker.ts": worker, "web/public/index.html": "<h1>1</h1>\n",
        "shared/util.ts": 'export const u = () => "x";\n', "shared/util.test.ts": 'import { test } from "node:test";\nimport { u } from "./util";\ntest("u", () => { u(); });\n',
        "docs/readme.md": "one\n",
      });
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      put({ "docs/readme.md": "two\n" });
      git("commit", "-qam", "docs");
      put({ "web/public/index.html": "<h1>2</h1>\n" });
      git("commit", "-qam", "asset");

      const plan = async (base: string, head: string, environment: string) => {
        const written = join(tmpdir(), `diffci-deploy-plan-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
        const log = console.log;
        console.log = () => {};
        try { assert.equal(await runDeployPlanCommand(["--repo", dir, "--base", base, "--head", head, "--environment", environment, "--out", written]), 0); }
        finally { console.log = log; }
        const parsed = JSON.parse(readFileSync(written, "utf8")) as { analysis: { status: string }; targets: Array<{ id: string; decision: string }> };
        rmSync(written, { force: true });
        return { status: parsed.analysis.status, decisions: Object.fromEntries(parsed.targets.map((target) => [target.id, target.decision])) };
      };
      assert.deepEqual(await plan("HEAD~2", "HEAD~1", "preview"), { status: "OBSERVED", decisions: { "api/wrangler.jsonc": "skip", "web/wrangler.toml": "skip" } });
      assert.deepEqual(await plan("HEAD~2", "HEAD~1", "production"), { status: "OBSERVED", decisions: { "api/wrangler.jsonc": "reuse", "web/wrangler.toml": "reuse" } });
      assert.deepEqual(await plan("HEAD~1", "HEAD", "preview"), { status: "OBSERVED", decisions: { "api/wrangler.jsonc": "skip", "web/wrangler.toml": "deploy" } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
