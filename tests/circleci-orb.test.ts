// SPDX-License-Identifier: MIT
// The CircleCI orb (2026-12-22). Its promises: it is a valid orb document whose versions track the CLI, it
// never decides the workflow's result unless fail-on-error is set, it picks the commit range a pull request
// would have, and it starts only the pinned CLI, outside the checkout, with the circleci-orb surface.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import YAML from "yaml";

type Parameter = { type: string; default?: unknown };
type Orb = {
  version: number;
  description: string;
  display: { home_url: string; source_url: string };
  executors: Record<string, { docker: Array<{ image: string }> }>;
  commands: Record<string, { parameters: Record<string, Parameter>; steps: Array<Record<string, Record<string, unknown>>> }>;
  jobs: Record<string, { parameters: Record<string, Parameter>; steps: unknown[] }>;
  examples: Record<string, { usage: { orbs: Record<string, string> } }>;
};

const text = readFileSync("integrations/circleci/orb.yml", "utf8");
const { version } = JSON.parse(readFileSync("packages/diffci-cli/package.json", "utf8")) as { version: string };

function orb(): Orb {
  const document = YAML.parseDocument(text);
  assert.deepEqual(document.errors, []);
  return document.toJS() as Orb;
}

describe("CircleCI orb: document", () => {
  it("is a 2.1 orb with display links, a default executor, an observe command and an observe job", () => {
    const value = orb();
    assert.equal(value.version, 2.1);
    assert.match(value.display.home_url, /^https:\/\//);
    assert.match(value.display.source_url, /^https:\/\/github\.com\/DiffCI\/core\//);
    assert.match(value.executors.default!.docker[0]!.image, /^cimg\/node:/);
    assert.ok(value.commands.observe && value.jobs.observe);
    assert.deepEqual(value.jobs.observe.steps.slice(0, 1), ["checkout"]);
  });

  it("defaults to the CLI release it ships with, everywhere a version appears", () => {
    const value = orb();
    assert.equal(value.commands.observe!.parameters["cli-version"]!.default, version);
    assert.equal(value.jobs.observe!.parameters["cli-version"]!.default, version);
    for (const example of Object.values(value.examples)) assert.equal(example.usage.orbs.diffci, `diffci/diffci@${version}`);
    const pins = [...text.matchAll(/(?:diffci\/diffci@|default: ")(\d+\.\d+\.\d+)/g)].map((match) => match[1]);
    assert.ok(pins.length >= 4 && pins.every((pin) => pin === version), `stale pins: ${pins.join(", ")}`);
  });

  it("uses << only for orb parameters and documented pipeline values, never inside the shell script", () => {
    const script = String(orb().commands.observe!.steps[0]!.run!.command);
    assert.ok(!script.includes("<<"), "CircleCI would treat << in the script as a parameter reference");
    for (const match of text.matchAll(/<<\s*([^>]+?)\s*>>/g)) assert.match(match[1]!, /^(parameters\.[a-z-]+|pipeline\.git\.base_revision)$/);
  });
});

// The script itself, run with bash against a real git repository and a stub npx on PATH. CircleCI runs it
// on Linux; on Windows it runs only when DIFFCI_TEST_BASH names Git for Windows' bash.exe, because a bare
// `bash` there can be WSL's, which sees different paths.
const bash = process.env.DIFFCI_TEST_BASH ?? (process.platform === "win32" ? undefined : "bash");

describe("CircleCI orb: observe script", { skip: bash ? false : "set DIFFCI_TEST_BASH to Git Bash to run on Windows" }, () => {
  const script = String(orb().commands.observe!.steps[0]!.run!.command);

  function git(cwd: string, ...args: string[]): string {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }

  function commit(repo: string, file: string): string {
    writeFileSync(join(repo, file), file);
    git(repo, "add", file);
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", file);
    return git(repo, "rev-parse", "HEAD");
  }

  function setup() {
    const temp = mkdtempSync(join(tmpdir(), "diffci-orb-"));
    const repo = join(temp, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    const a = commit(repo, "a.txt");
    const b = commit(repo, "b.txt");
    // origin/main as a checkout made by CircleCI would have it.
    git(repo, "update-ref", "refs/remotes/origin/main", b);
    git(repo, "checkout", "-q", "-b", "feature");
    const c = commit(repo, "c.txt");
    const d = commit(repo, "d.txt");
    const bin = join(temp, "bin");
    mkdirSync(bin);
    return { temp, repo, bin, commits: { a, b, c, d }, out: join(temp, "out"), calls: join(temp, "calls.json") };
  }

  // A stub npx: records its arguments, working directory and surface, and writes a report like the CLI's.
  function stub(bin: string, calls: string, body: "report" | "nothing") {
    const write = body === "report"
      ? `node -e 'const a=process.argv.slice(1);const o=a[a.indexOf("--out")+1];const s=a[a.indexOf("--summary-out")+1];require("fs").writeFileSync(o,JSON.stringify({status:"OBSERVED"}));require("fs").writeFileSync(s,"### DiffCI summary\\n")' -- "$@"`
      : "exit 3";
    const file = join(bin, "npx");
    writeFileSync(
      file,
      `#!/usr/bin/env bash\nnode -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),surface:process.env.DIFFCI_SURFACE}))' -- "${calls.replace(/\\/g, "/")}" "$@"\n${write}\n`,
      { mode: 0o755 },
    );
    chmodSync(file, 0o755);
  }

  function run(context: ReturnType<typeof setup>, env: Record<string, string>) {
    const result = spawnSync(bash!, ["-c", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${context.bin}${delimiter}${process.env.PATH}`,
        DIFFCI_REPO: context.repo,
        DIFFCI_CLI_VERSION: version,
        DIFFCI_DEFAULT_BRANCH: "main",
        DIFFCI_BASE_REVISION: "",
        DIFFCI_REDACT: "false",
        DIFFCI_ARTIFACT_DIR: context.out,
        DIFFCI_FAIL_ON_ERROR: "false",
        CIRCLE_BRANCH: "feature",
        ...env,
      },
    });
    const status = existsSync(join(context.out, "diffci-status.txt")) ? readFileSync(join(context.out, "diffci-status.txt"), "utf8").trim() : undefined;
    const call = existsSync(context.calls) ? (JSON.parse(readFileSync(context.calls, "utf8")) as { args: string[]; cwd: string; surface: string }) : undefined;
    return { code: result.status, status, call, stdout: result.stdout, stderr: result.stderr };
  }

  function flag(args: string[], name: string): string | undefined {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
  }

  it("compares a feature branch from its merge base with the default branch, outside the checkout", () => {
    const context = setup();
    try {
      stub(context.bin, context.calls, "report");
      const result = run(context, {});
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.status, "OBSERVED", result.stdout + result.stderr);
      const args = result.call!.args;
      assert.deepEqual(args.slice(0, 7), ["--yes", "--ignore-scripts", "--no-audit", "--fund=false", "--package", `@diffci.com/diffci@${version}`, "diffci"]);
      assert.equal(flag(args, "--base"), context.commits.b);
      assert.equal(flag(args, "--head"), context.commits.d);
      assert.ok(args.includes("--no-send"));
      assert.ok(!args.includes("--redact-paths"));
      assert.equal(result.call!.surface, "circleci-orb");
      assert.ok(!result.call!.cwd.replace(/\\/g, "/").toLowerCase().includes("/repo"), "the CLI must start outside the checkout");
      assert.ok(existsSync(join(context.out, "diffci-observation.json")));
      assert.match(result.stdout, /DiffCI summary/);
      assert.equal(git(context.repo, "status", "--porcelain"), "", "the checkout must stay clean");
    } finally {
      rmSync(context.temp, { recursive: true, force: true });
    }
  });

  it("on the default branch uses base-revision when it is an ancestor, and the head's parent otherwise", () => {
    const context = setup();
    try {
      stub(context.bin, context.calls, "report");
      git(context.repo, "checkout", "-q", "main");
      git(context.repo, "merge", "-q", "--ff-only", "feature");
      const fromPrevious = run(context, { CIRCLE_BRANCH: "main", DIFFCI_BASE_REVISION: context.commits.a, DIFFCI_REDACT: "true" });
      assert.equal(flag(fromPrevious.call!.args, "--base"), context.commits.a);
      assert.ok(fromPrevious.call!.args.includes("--redact-paths"));
      for (const unusable of ["", "not-a-sha", "f".repeat(40)]) {
        const fallback = run(context, { CIRCLE_BRANCH: "main", DIFFCI_BASE_REVISION: unusable });
        assert.equal(flag(fallback.call!.args, "--base"), context.commits.c, unusable);
        assert.equal(flag(fallback.call!.args, "--head"), context.commits.d);
      }
    } finally {
      rmSync(context.temp, { recursive: true, force: true });
    }
  });

  it("never fails the job on a problem unless fail-on-error is set", () => {
    const context = setup();
    try {
      stub(context.bin, context.calls, "nothing");
      const noReport = run(context, {});
      assert.deepEqual([noReport.code, noReport.status], [0, "ERROR"]);
      assert.equal(run(context, { DIFFCI_FAIL_ON_ERROR: "true" }).code, 1);

      rmSync(context.calls, { force: true });
      const badVersion = run(context, { DIFFCI_CLI_VERSION: "latest" });
      assert.deepEqual([badVersion.code, badVersion.status, badVersion.call], [0, "ERROR", undefined]);
      const badBranch = run(context, { DIFFCI_DEFAULT_BRANCH: "--upload-pack=x" });
      assert.deepEqual([badBranch.code, badBranch.status, badBranch.call], [0, "ERROR", undefined]);
      const notACheckout = run(context, { DIFFCI_REPO: context.bin });
      assert.deepEqual([notACheckout.code, notACheckout.status, notACheckout.call], [0, "ERROR", undefined]);
    } finally {
      rmSync(context.temp, { recursive: true, force: true });
    }
  });
});
