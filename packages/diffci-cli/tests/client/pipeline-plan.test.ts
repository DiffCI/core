import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";

import type { BuildPlan } from "@diffci.com/core/repo/build-closure";
import type { DependencyGraphResult } from "@diffci.com/core/repo/types";

import type { DeployTargetPlan } from "../../src/client/deploy-plan.js";
import { buildSteps, formatPipelinePlan, planPipeline, unanalysedPipeline, type PipelinePlan } from "../../src/client/pipeline-plan.js";

/**
 * A repository with every kind of target: a Vite app (src/main.ts imports src/app.ts), a root Dockerfile that
 * copies the manifests and src/, a Worker the graph models (workers/api) and one with a custom build command
 * DiffCI does not model (workers/odd).
 */
const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "app", private: true }),
  "package-lock.json": "{}",
  "vite.config.ts": "export default {};\n",
  "index.html": '<html><script type="module" src="/src/main.ts"></script></html>\n',
  "src/main.ts": "import './app';\n",
  "src/app.ts": "export const app = 1;\n",
  "Dockerfile": "FROM node:24-alpine\nWORKDIR /app\nCOPY package.json package-lock.json ./\nCOPY src/ ./src/\n",
  "workers/api/wrangler.toml": 'name = "api"\nmain = "src/index.ts"\n',
  "workers/api/src/index.ts": "export default {};\n",
  "workers/odd/wrangler.toml": 'name = "odd"\nmain = "dist/index.js"\n[build]\ncommand = "make"\n',
  "docs/readme.md": "docs\n",
};
const DEPENDENCIES: Record<string, string[]> = { "src/main.ts": ["src/app.ts"], "src/app.ts": [], "workers/api/src/index.ts": [] };
const graph = {
  graph: { nodes: Object.keys(DEPENDENCIES).map((path) => ({ path })), transitiveDependenciesOf: (file: string) => DEPENDENCIES[file] ?? [] },
  unresolved: [],
} as unknown as DependencyGraphResult;
const SELECTIVE = { mode: "SELECTIVE", fallbackReasons: [] };

let dir = "";
const commits: Record<string, string> = {};
const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" }).trim();
const write = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text, "utf8"); };

before(() => {
  dir = mkdtempSync(join(tmpdir(), "diffci-pipeline-plan-"));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  for (const [path, text] of Object.entries(FILES)) write(path, text);
  git("add", "-A"); git("commit", "-qm", "base"); commits.base = git("rev-parse", "HEAD");
  write("docs/readme.md", "docs changed\n");
  git("commit", "-qam", "docs"); commits.docs = git("rev-parse", "HEAD");
  write("src/app.ts", "export const app = 2;\n");
  git("commit", "-qam", "source"); commits.source = git("rev-parse", "HEAD");
});
after(() => rmSync(dir, { recursive: true, force: true }));

const plan = (from: string, to: string, extra: Partial<Parameters<typeof planPipeline>[0]> = {}) => planPipeline({
  repoPath: dir, range: { baseSha: commits[from]!, headSha: commits[to]! }, graph, result: SELECTIVE, ...extra,
});
const builds = (pipeline: PipelinePlan) => Object.fromEntries(pipeline.build.map((build) => [build.target, build.decision]));
const deploys = (pipeline: PipelinePlan) => Object.fromEntries(pipeline.deploy.targets.map((target) => [target.id, target.decision]));
const neverSkipped = (pipeline: PipelinePlan) => assert.ok(pipeline.deploy.targets.every((target) => target.decision !== "skip"), "production never skips");

describe("planPipeline", () => {
  it("reuses every modelled build and deploy when only docs changed, and builds and deploys what it does not model", async () => {
    const pipeline = await plan("base", "docs");
    assert.deepEqual(builds(pipeline), { "Dockerfile": "reuse", "vite.config.ts": "reuse", "workers/api/wrangler.toml": "reuse", "workers/odd/wrangler.toml": "build" });
    assert.deepEqual(deploys(pipeline), { "Dockerfile": "reuse", "workers/api/wrangler.toml": "reuse", "workers/odd/wrangler.toml": "deploy" });
    assert.equal(pipeline.deploy.environment, "production");
    neverSkipped(pipeline);
    const odd = pipeline.build.find((build) => build.target === "workers/odd/wrangler.toml")!;
    assert.match(odd.reason, /cannot say what this build reads: a custom `build` command/);
    assert.equal(odd.key, undefined);
    for (const build of pipeline.build.filter((build) => build.decision === "reuse")) assert.match(build.key ?? "", /^[0-9a-f]{64}$/);
  });

  it("gives a Wrangler or Dockerfile build the key of its deploy target, so one artifact has one key", async () => {
    const pipeline = await plan("base", "docs");
    for (const target of pipeline.deploy.targets) {
      assert.equal(pipeline.build.find((build) => build.target === target.id)?.key, target.build_key, target.id);
    }
  });

  it("skips only on an explicit preview", async () => {
    const preview = await plan("base", "docs", { environment: "preview" });
    assert.deepEqual(deploys(preview), { "Dockerfile": "skip", "workers/api/wrangler.toml": "skip", "workers/odd/wrangler.toml": "deploy" });
    assert.equal(builds(preview)["Dockerfile"], "reuse", "a skipped deploy reuses its build");
  });

  it("builds and deploys only what a source change reaches", async () => {
    const pipeline = await plan("docs", "source");
    assert.deepEqual(builds(pipeline), { "Dockerfile": "build", "vite.config.ts": "build", "workers/api/wrangler.toml": "reuse", "workers/odd/wrangler.toml": "build" });
    assert.deepEqual(deploys(pipeline), { "Dockerfile": "deploy", "workers/api/wrangler.toml": "reuse", "workers/odd/wrangler.toml": "deploy" });
    assert.deepEqual(pipeline.build.find((build) => build.target === "vite.config.ts")!.evidence, ["src/app.ts"]);
    neverSkipped(pipeline);
  });

  it("reuses an image whose published key equals the current one", async () => {
    const first = await plan("docs", "source");
    const key = first.deploy.targets.find((target) => target.id === "Dockerfile")!.build_key!;
    const again = await plan("docs", "source", { previousKeys: { Dockerfile: key } });
    assert.equal(deploys(again)["Dockerfile"], "reuse");
    assert.equal(builds(again)["Dockerfile"], "reuse");
  });

  it("builds everything the graph models on a full-suite fallback; a Dockerfile needs no graph", async () => {
    const pipeline = await plan("base", "docs", { result: { mode: "FULL", fallbackReasons: ["a manifest changed"] } });
    assert.deepEqual(builds(pipeline), { "Dockerfile": "reuse", "vite.config.ts": "build", "workers/api/wrangler.toml": "build", "workers/odd/wrangler.toml": "build" });
    assert.match(pipeline.build.find((build) => build.target === "vite.config.ts")!.reason, /fell back to the full suite \(a manifest changed\), so every build runs/);
    assert.equal(deploys(pipeline)["workers/api/wrangler.toml"], "deploy");
    neverSkipped(pipeline);
  });

  it("builds and deploys every target when there is no range, even on a preview", async () => {
    const none = await planPipeline({ repoPath: dir, analysisReason: "no range", environment: "preview" });
    assert.ok(none.build.length > 0 && none.build.every((build) => build.decision === "build"), JSON.stringify(builds(none)));
    assert.ok(none.deploy.targets.every((target) => target.decision === "deploy"));
    assert.match(none.build[0]!.reason, /the change could not be analysed \(no range\)/);
  });

  it("builds and deploys every graph-modelled target without a graph or an analysis; a Dockerfile is read from its files", async () => {
    for (const pipeline of [await plan("base", "docs", { graph: undefined }), await plan("base", "docs", { result: undefined })]) {
      assert.deepEqual(builds(pipeline), { "Dockerfile": "reuse", "vite.config.ts": "build", "workers/api/wrangler.toml": "build", "workers/odd/wrangler.toml": "build" });
      assert.deepEqual(deploys(pipeline), { "Dockerfile": "reuse", "workers/api/wrangler.toml": "deploy", "workers/odd/wrangler.toml": "deploy" });
    }
  });

  it("never throws: an error builds and deploys everything", async () => {
    const broken = await planPipeline({ repoPath: dir, range: { baseSha: "0".repeat(40), headSha: commits.docs! }, graph, result: SELECTIVE });
    assert.ok(broken.build.length > 0);
    assert.ok(broken.build.every((build) => build.decision === "build"));
    assert.ok(broken.deploy.targets.every((target) => target.decision === "deploy"));
    assert.match(broken.build[0]!.reason, /the build and deploy plan failed/);
  });

  it("prints one line per build and deploy target", async () => {
    const lines = formatPipelinePlan(await plan("base", "docs"));
    assert.ok(lines.some((line) => /^ {2}build Dockerfile: reuse \(key [0-9a-f]{16}\) - /.test(line)), lines.join("\n"));
    assert.ok(lines.some((line) => /^ {2}deploy workers\/odd\/wrangler\.toml \(production\): deploy - /.test(line)));
  });
});

describe("buildSteps", () => {
  const core = (id: string, kind: BuildPlan["kind"], decision: BuildPlan["decision"]): BuildPlan => ({ id, kind, config: id, decision, reason: `core ${decision}`, key: `core-${id}`, evidence: [] });
  const deploy = (id: string, kind: DeployTargetPlan["kind"], decision: DeployTargetPlan["decision"]): DeployTargetPlan => ({ id, kind, config: id, decision, reason: `deploy ${decision}`, build_key: `deploy-${id}`, evidence: ["x"], input_files: 3 });

  it("takes Wrangler and Dockerfile builds from their deploy targets and keeps Core's Next.js and Vite builds", () => {
    const steps = buildSteps(
      [core("Dockerfile", "dockerfile", "build"), core("next.config.mjs", "next", "reuse"), core("w/wrangler.toml", "wrangler", "reuse"), core("x/wrangler.toml", "wrangler", "reuse")],
      [deploy("Dockerfile", "dockerfile", "skip"), deploy("w/wrangler.toml", "wrangler", "deploy")],
    );
    assert.deepEqual(steps, [
      { target: "Dockerfile", kind: "dockerfile", decision: "reuse", reason: "deploy skip", key: "deploy-Dockerfile", evidence: ["x"], input_files: 3 },
      { target: "next.config.mjs", kind: "next", decision: "reuse", reason: "core reuse", key: "core-next.config.mjs", evidence: [] },
      { target: "w/wrangler.toml", kind: "wrangler", decision: "build", reason: "deploy deploy", key: "deploy-w/wrangler.toml", evidence: ["x"], input_files: 3 },
      // No deploy target to mirror: Core's decision stands.
      { target: "x/wrangler.toml", kind: "wrangler", decision: "reuse", reason: "core reuse", key: "core-x/wrangler.toml", evidence: [] },
    ]);
  });

  it("unanalysedPipeline builds and deploys every target it finds", () => {
    const pipeline = unanalysedPipeline(["next.config.mjs", "Dockerfile", "docs/a.md"], "why");
    assert.deepEqual(pipeline.build.map((build) => [build.target, build.decision, build.reason]), [["Dockerfile", "build", "why"], ["next.config.mjs", "build", "why"]]);
    assert.deepEqual(pipeline.deploy.targets.map((target) => [target.id, target.decision]), [["Dockerfile", "deploy"]]);
  });
});

// Since #578 a static file only its folder is named for runs the full suite; that must not deploy every Worker.
describe("planPipeline on changed static assets", () => {
  let root = "";
  let base = "";
  const run = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" }).trim();
  const put = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text, "utf8"); };
  const closures: Record<string, string[]> = { "api/index.ts": [], "web/index.ts": [], "mail/index.ts": ["web/public/mail.html"] };
  const assetGraph = {
    graph: { nodes: Object.keys(closures).map((path) => ({ path })), transitiveDependenciesOf: (file: string) => closures[file] ?? [] }, unresolved: [],
  } as unknown as DependencyGraphResult;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "diffci-pipeline-assets-"));
    run("init", "-q");
    run("config", "core.autocrlf", "false");
    for (const [path, text] of Object.entries({
      "package.json": JSON.stringify({ name: "app", private: true }), "vite.config.ts": "export default {};\n", "notes.dat": "1\n",
      "api/wrangler.toml": 'name = "api"\nmain = "index.ts"\n', "api/index.ts": "export default {};\n",
      "web/wrangler.toml": 'name = "web"\nmain = "index.ts"\n[assets]\ndirectory = "./public/"\n', "web/index.ts": "export default {};\n",
      "web/public/index.html": "1\n", "web/public/old.html": "1\n", "web/public/mail.html": "1\n", "web/public-notes/a.dat": "1\n",
      "mail/wrangler.toml": 'name = "mail"\nmain = "index.ts"\n', "mail/index.ts": 'import page from "../web/public/mail.html";\nexport default { page };\n',
    })) put(path, text);
    run("add", "-A"); run("commit", "-qm", "base"); base = run("rev-parse", "HEAD");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const change = async (edits: Record<string, string | null>, reasons = Object.keys(edits).map((path) => `Unknown changed file: ${path}`)) => {
    run("checkout", "-q", base);
    for (const [path, text] of Object.entries(edits)) if (text === null) rmSync(join(root, path)); else put(path, text);
    run("add", "-A"); run("commit", "-qm", "change");
    return planPipeline({ repoPath: root, range: { baseSha: base, headSha: run("rev-parse", "HEAD") }, graph: assetGraph, result: { mode: "FULL", fallbackReasons: reasons }, environment: "preview" });
  };
  const all = { "api/wrangler.toml": "deploy", "mail/wrangler.toml": "deploy", "web/wrangler.toml": "deploy" };

  it("deploys only the Worker that serves the changed file; a Vite build still runs", async () => {
    const pipeline = await change({ "web/public/index.html": "2\n" });
    assert.deepEqual(deploys(pipeline), { ...all, "api/wrangler.toml": "skip", "mail/wrangler.toml": "skip" });
    assert.equal(builds(pipeline)["vite.config.ts"], "build");
  });

  it("also deploys a Worker that imports a file from another Worker's assets", async () => {
    assert.deepEqual(deploys(await change({ "web/public/mail.html": "2\n" })), { ...all, "api/wrangler.toml": "skip" });
  });

  it("deploys the Worker whose asset was added, deleted or renamed", async () => {
    const web = { ...all, "api/wrangler.toml": "skip", "mail/wrangler.toml": "skip" };
    assert.deepEqual(deploys(await change({ "web/public/new.html": "1\n" })), web);
    const deleted = await change({ "web/public/old.html": null });
    assert.deepEqual(deploys(deleted), web);
    assert.deepEqual(deleted.deploy.targets.find((target) => target.id === "web/wrangler.toml")!.evidence, ["web/public/old.html"]);
    assert.deepEqual(deploys(await change({ "web/public/old.html": null, "web/public/moved.html": "1\n" })), web);
  });

  it("deploys every Worker when anything else is behind the full suite", async () => {
    assert.deepEqual(deploys(await change({ "web/public/index.html": "2\n", "notes.dat": "2\n" })), all);
    assert.deepEqual(deploys(await change({ "web/public-notes/a.dat": "2\n" })), all, "a folder that only shares the prefix");
    assert.deepEqual(deploys(await change({ "web/public/index.html": "2\n" }, ["Unknown changed file: web/public/index.html", "a manifest changed"])), all);
    assert.deepEqual(deploys(await change({ "web/public/index.html": "2\n" }, [])), all, "no reason given");
  });
});
