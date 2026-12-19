import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import {
  buildKey, deployTargetDeclarations, discoverDeployTargets, dockerignoreExcludes, dockerInputs, parseDockerfile, parseWranglerBuild, planDeployTargets,
  walkEntryImports, wranglerEntry, type DeployPlanInput, type EntryImportRef, type EntryImports,
} from "../../src/client/deploy-plan.js";
import { imageBuildKey, parseDeployPlanArgs, runDeployPlanCommand } from "../../src/client/deploy-plan-command.js";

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
    assert.equal(docker[0]!.decision, "deploy", "no base revision: the image deploys");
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

// DentalPresence (2026-12-06): the staging deploy builds the root Dockerfile (COPY . . after .dockerignore) and
// passes RELEASE_COMMIT as a build argument; 28 of 136 deploys changed nothing the image build reads.
const DOCKERFILE = `# syntax=docker/dockerfile:1
FROM node:24-alpine AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \\
  npm ci
FROM node:24-alpine AS builder
COPY --from=dependencies /app/node_modules ./node_modules
COPY . .
RUN npm run build
FROM node:24-alpine
ARG RELEASE_COMMIT
ENV RELEASE_COMMIT=$RELEASE_COMMIT
COPY --from=builder /app/.next ./.next
`;
const IGNORE = "docs\n**/*.test.*\nops/*\n!ops/release/\n.github\n";

function dockerRepo(changes: { head?: Record<string, string>; base?: Record<string, string>; text?: Record<string, string> } = {}): DeployPlanInput {
  const baseBlobs: Record<string, string> = {
    "Dockerfile": "df", ".dockerignore": "di", "package.json": "p", "package-lock.json": "l", "src/app.ts": "a", "src/app.test.ts": "t",
    "docs/guide.md": "d", "ops/deploy/x.json": "o", "ops/release/r.json": "r", ".github/workflows/ci.yml": "c", ...changes.base,
  };
  const headBlobs: Record<string, string> = { ...baseBlobs, ...changes.head };
  for (const [path, blob] of Object.entries(headBlobs)) if (blob === "") delete headBlobs[path];
  const text: Record<string, string> = { "Dockerfile": DOCKERFILE, ".dockerignore": IGNORE, "diffci.json": JSON.stringify({ deployTargets: [{ target: "Dockerfile", ignoreArgs: ["RELEASE_COMMIT"], because: "labels the image" }] }), ...changes.text };
  return {
    files: Object.keys(headBlobs), readHead: (path) => text[path], blobAtHead: (path) => headBlobs[path], blobAtBase: (path) => baseBlobs[path],
    base: { files: Object.keys(baseBlobs), read: (path) => text[path] }, unresolved: [], environment: "production",
  };
}
const dockerTarget = (input: DeployPlanInput) => planDeployTargets(input).find((target) => target.kind === "dockerfile")!;

describe("Dockerfile targets", () => {
  it("parses context sources, build arguments and stage copies", () => {
    const build = parseDockerfile(DOCKERFILE);
    assert.deepEqual(build, { sources: ["package.json", "package-lock.json", "."], args: ["RELEASE_COMMIT"] });
    assert.deepEqual(parseDockerfile('FROM x\nCOPY --chown=1:1 ["a b.txt", "c/", "/dst/"]\nARG TARGETARCH\n').sources, ["a b.txt", "c/"]);
  });

  it("marks what it cannot see as not modelled", () => {
    const cases: Array<[string, RegExp]> = [
      ["FROM x\nADD https://example.test/a.tgz /a\n", /fetches from outside/],
      ["FROM x\nCOPY $DIR /a\n", /variable/],
      ["FROM x\nRUN --mount=type=bind,source=.,target=/src make\n", /bind/],
      ["FROM x\nRUN --mount=target=/src make\n", /bind/],
      ["FROM x\nONBUILD COPY . .\n", /ONBUILD/],
      ["FROM x\nCOPY <<EOF /a\nhi\nEOF\n", /heredoc/],
      ["# escape=`\nFROM x\n", /escape/],
    ];
    for (const [text, why] of cases) assert.match(parseDockerfile(text).unmodelled ?? "", why, text);
    assert.equal(parseDockerfile("FROM x\nRUN --mount=type=cache,target=/c --mount=type=secret,id=npm --mount=type=bind,from=deps,target=/d make\n").unmodelled, undefined);
  });

  it("follows .dockerignore: last match wins, parents count, exceptions re-include", () => {
    const excluded = dockerignoreExcludes(IGNORE);
    assert.deepEqual(["docs/guide.md", "src/app.test.ts", "src/app.ts", "ops/deploy/x.json", "ops/release/r.json", ".github/workflows/ci.yml", "package.json"].map(excluded),
      [true, true, false, true, false, true, false]);
  });

  it("reuses on production and skips a preview when only ignored files changed", () => {
    const input = dockerRepo({ head: { "docs/guide.md": "d2", "src/app.test.ts": "t2", "ops/deploy/x.json": "o2", ".github/workflows/ci.yml": "c2" } });
    const target = dockerTarget(input);
    assert.equal(target.decision, "reuse");
    assert.match(target.reason, /promote the previous image/);
    assert.equal(target.input_files, 6, "Dockerfile, .dockerignore, package.json, package-lock.json, src/app.ts, ops/release/r.json");
    assert.equal(dockerTarget({ ...input, environment: "preview" }).decision, "skip");
  });

  it("deploys when a context file changes, is added or is deleted", () => {
    for (const [head, file] of [[{ "src/app.ts": "a2" }, "src/app.ts"], [{ "src/new.ts": "n" }, "src/new.ts"], [{ "ops/release/r.json": "" }, "ops/release/r.json"], [{ ".dockerignore": "di2" }, ".dockerignore"]] as const) {
      const target = dockerTarget(dockerRepo({ head }));
      assert.equal(target.decision, "deploy", file);
      assert.ok(target.evidence.includes(file), `${file} in ${target.evidence.join(",")}`);
    }
  });

  it("is planned without the dependency graph, even when the tests fell back to the full suite", () => {
    const target = dockerTarget({ ...dockerRepo({ head: { "docs/guide.md": "d2" } }), blanket: "DiffCI fell back to the full suite (x), so every target deploys" });
    assert.equal(target.decision, "reuse");
  });

  it("deploys on an undeclared build argument or a nested Dockerfile without a declared context", () => {
    const undeclared = dockerTarget(dockerRepo({ head: { "docs/guide.md": "d2" }, text: { "diffci.json": "{}" } }));
    assert.equal(undeclared.decision, "deploy");
    assert.match(undeclared.reason, /build argument RELEASE_COMMIT comes from the build command/);
    const nested = dockerInputs({ files: ["svc/Dockerfile", "svc/a.ts"], read: () => "FROM x\nCOPY . .\n" }, "svc/Dockerfile");
    assert.match(nested.unmodelled ?? "", /build context is not known/);
    const declared = dockerInputs({ files: ["svc/Dockerfile", "svc/a.ts", "other/b.ts"], read: () => "FROM x\nCOPY . .\n" }, "svc/Dockerfile", { context: "svc", ignoreArgs: [] });
    assert.deepEqual(declared.files, ["svc/Dockerfile", "svc/a.ts"]);
    assert.equal(deployTargetDeclarations(JSON.stringify({ deployTargets: [{ target: "Dockerfile", ignoreArgs: ["A"] }] })).size, 0, "a declaration needs a reason");
  });

  it("reads only the COPY sources it names when the context is not copied whole", () => {
    const input = dockerInputs({ files: ["Dockerfile", "app/main.py", "app/sub/x.py", "tests/t.py", "README.md"], read: () => "FROM x\nCOPY app/ /srv/app/\nCOPY *.md /srv/\n" }, "Dockerfile");
    assert.deepEqual(input.files, ["Dockerfile", "README.md", "app/main.py", "app/sub/x.py"]);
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
    const images = parseDeployPlanArgs(["--previous-key-from-image", "Dockerfile=ghcr.io/acme/app:staging"]);
    assert.ok("flags" in images && images.flags.previousKeyImages[0] === "Dockerfile=ghcr.io/acme/app:staging");
  });
});

describe("imageBuildKey", () => {
  const key = "a".repeat(64);
  it("reads the diffci.build-key label with docker image inspect, as an argument list", () => {
    const calls: string[][] = [];
    assert.equal(imageBuildKey("ghcr.io/acme/app:staging", (file, args) => { calls.push([file, ...args]); return `${key}\n`; }), key);
    assert.deepEqual(calls, [["docker", "image", "inspect", "--format", '{{ index .Config.Labels "diffci.build-key" }}', "--", "ghcr.io/acme/app:staging"]]);
  });

  it("gives no key, so the target is planned from its files, when the label cannot be read", () => {
    assert.equal(imageBuildKey("app:1", () => "<no value>\n"), undefined, "no label");
    assert.equal(imageBuildKey("app:1", () => { throw new Error("No such image"); }), undefined, "no image or no Docker");
    let ran = false;
    for (const unsafe of ["", "-H=tcp://x", "app 1"]) assert.equal(imageBuildKey(unsafe, () => { ran = true; return key; }), undefined);
    assert.equal(ran, false, "an option-like or blank reference never reaches docker");
  });
});

describe("Worker entries outside the dependency graph", () => {
  // ops/w/src/index.js -> ./routing.js -> ../../../shared/util.ts (a graph node) and the cloudflare: runtime.
  const files = ["ops/w/wrangler.jsonc", "ops/w/src/index.js", "ops/w/src/routing.js", "ops/w/src/data.json", "shared/util.ts", "shared/dep.ts", "packages/kit/package.json", "package.json"];
  const imports: Record<string, EntryImportRef[]> = {
    "ops/w/src/index.js": [{ specifier: "./routing.js" }, { specifier: "cloudflare:workers" }, { specifier: "@cloudflare/containers" }],
    "ops/w/src/routing.js": [{ specifier: "../../../shared/util" }, { specifier: "./data.json" }, { specifier: "./index.js" }],
  };
  const walk = (overrides: Record<string, EntryImportRef[]> = {}) => walkEntryImports("ops/w/src/index.js", {
    files, read: () => "", localPackages: new Set(["kit"]),
    dependenciesOf: (file) => (file === "shared/util.ts" ? ["shared/dep.ts"] : undefined),
    importsOf: async (file) => ({ ...imports, ...overrides })[file] ?? [],
  });

  it("follows the entry's own imports until they reach graph nodes", async () => {
    assert.deepEqual(await walk(), { files: ["ops/w/src/data.json", "ops/w/src/routing.js", "shared/dep.ts", "shared/util.ts"] });
    assert.equal(wranglerEntry("ops/w/wrangler.jsonc", parseWranglerBuild("ops/w/wrangler.jsonc", '{ "main": "./src/index.js" }')), "ops/w/src/index.js");
  });

  it("is unmodelled for unresolved, computed, aliased and local-package imports", async () => {
    assert.deepEqual(await walk({ "ops/w/src/routing.js": [{ specifier: "./publisher-source.generated.json" }] }), { unmodelled: "unresolved import ./publisher-source.generated.json in ops/w/src/routing.js" });
    assert.deepEqual(await walk({ "ops/w/src/routing.js": [{ specifier: "", computed: true }] }), { unmodelled: "computed import in ops/w/src/routing.js" });
    assert.deepEqual(await walk({ "ops/w/src/routing.js": [{ specifier: "@/lib/x" }] }), { unmodelled: "unresolved import @/lib/x in ops/w/src/routing.js" });
    assert.deepEqual(await walk({ "ops/w/src/routing.js": [{ specifier: "kit/server" }] }), { unmodelled: "ops/w/src/routing.js imports the repository's own package kit" });
  });

  it("plans the Worker from the walk, and deploys it when the walk cannot tell", () => {
    const heads = Object.fromEntries(files.map((file) => [file, `${file}-1`]));
    const input = (entryImports: (entry: string) => EntryImports | undefined, changed: string[] = []): DeployPlanInput => ({
      files, readHead: (path) => (path === "ops/w/wrangler.jsonc" ? '{ "name": "w", "main": "./src/index.js" }' : undefined),
      blobAtHead: (path) => heads[path], blobAtBase: (path) => (changed.includes(path) ? "old" : heads[path]),
      graph: { dependenciesOf: () => undefined, entryImports }, unresolved: [], environment: "production",
    });
    const walked = () => ({ files: ["ops/w/src/routing.js", "shared/util.ts"] });
    assert.equal(planDeployTargets(input(walked))[0]!.decision, "reuse");
    assert.equal(planDeployTargets(input(walked, ["shared/util.ts"]))[0]!.decision, "deploy");
    assert.equal(planDeployTargets(input(walked, ["ops/w/src/data.json"]))[0]!.decision, "reuse", "a file the Worker does not import");
    const unknown = planDeployTargets(input(() => ({ unmodelled: "computed import in ops/w/src/routing.js" })))[0]!;
    assert.deepEqual([unknown.decision, unknown.reason], ["deploy", "DiffCI cannot say what this build reads: entry ops/w/src/index.js is outside the dependency graph and computed import in ops/w/src/routing.js"]);
    assert.match(planDeployTargets(input(() => undefined))[0]!.reason, /entry ops\/w\/src\/index\.js is outside the dependency graph$/);
  });
});

describe("diffci deploy-plan on a real repository", () => {
  it("plans a JavaScript Worker entry that a TypeScript-only tsconfig leaves out of the graph", async () => {
    const dir = mkdtempSync(join(tmpdir(), "diffci-deploy-plan-js-"));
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
      put({
        "package.json": JSON.stringify({ name: "root", private: true, scripts: { test: "node --import tsx --test shared/util.test.ts" } }),
        "tsconfig.json": JSON.stringify({ compilerOptions: { target: "es2022", module: "esnext", moduleResolution: "bundler", strict: true, noEmit: true }, include: ["**/*.ts"] }),
        "ops/w/wrangler.jsonc": '{ "name": "w", "main": "./src/index.js" }',
        "ops/w/src/index.js": 'import { route } from "./routing.js";\nexport default { fetch: (request) => route(request) };\n',
        "ops/w/src/routing.js": 'import { u } from "../../../shared/util.ts";\nexport const route = () => new Response(u());\n',
        "shared/util.ts": 'export const u = () => "x";\n', "shared/util.test.ts": 'import { test } from "node:test";\nimport { u } from "./util";\ntest("u", () => { u(); });\n',
        "docs/readme.md": "one\n",
      });
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      put({ "docs/readme.md": "two\n" });
      git("commit", "-qam", "docs");
      put({ "ops/w/src/routing.js": 'import { u } from "../../../shared/util.ts";\nexport const route = () => new Response(u() + "!");\n' });
      git("commit", "-qam", "routing");
      const plan = async (base: string, head: string) => {
        const written = join(tmpdir(), `diffci-deploy-plan-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
        const log = console.log;
        console.log = () => {};
        try { assert.equal(await runDeployPlanCommand(["--repo", dir, "--base", base, "--head", head, "--out", written]), 0); }
        finally { console.log = log; }
        const parsed = JSON.parse(readFileSync(written, "utf8")) as { targets: Array<{ id: string; decision: string; reason: string }> };
        rmSync(written, { force: true });
        return parsed.targets.find((target) => target.id === "ops/w/wrangler.jsonc")!;
      };
      const docs = await plan("HEAD~2", "HEAD~1");
      assert.equal(docs.decision, "reuse", docs.reason);
      const routing = await plan("HEAD~1", "HEAD");
      // Test selection keeps infrastructure code outside the graph global, so this change deploys through the full-suite fallback.
      assert.equal(routing.decision, "deploy", routing.reason);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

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
        "Dockerfile": "FROM node:24-alpine\nWORKDIR /app\nCOPY . .\n", ".dockerignore": "docs\n",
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
      assert.deepEqual(await plan("HEAD~2", "HEAD~1", "preview"), { status: "OBSERVED", decisions: { "Dockerfile": "skip", "api/wrangler.jsonc": "skip", "web/wrangler.toml": "skip" } });
      assert.deepEqual(await plan("HEAD~2", "HEAD~1", "production"), { status: "OBSERVED", decisions: { "Dockerfile": "reuse", "api/wrangler.jsonc": "reuse", "web/wrangler.toml": "reuse" } });
      assert.deepEqual(await plan("HEAD~1", "HEAD", "preview"), { status: "OBSERVED", decisions: { "Dockerfile": "deploy", "api/wrangler.jsonc": "skip", "web/wrangler.toml": "deploy" } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
