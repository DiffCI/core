// SPDX-License-Identifier: MIT
// The Bitbucket pipe (2026-12-23). Its promises: metadata Bitbucket's pipe registry accepts, one version for the
// pipe, its image and the CLI inside, a step that fails only when asked to, and the commit range of the pull
// request, never a shorter one it guessed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import YAML from "yaml";

const directory = "integrations/bitbucket";
const { version } = JSON.parse(readFileSync("packages/diffci-cli/package.json", "utf8")) as { version: string };
const readme = readFileSync(`${directory}/README.md`, "utf8").replaceAll("\r\n", "\n");
const metadata = YAML.parse(readFileSync(`${directory}/pipe.yml`, "utf8")) as Record<string, unknown> & {
  image: string; category: string; tags: string[]; variables: Array<{ name: string; default: string }>;
};

describe("Bitbucket pipe: metadata", () => {
  it("has the fields the official-pipes validator requires", () => {
    // REMOTE_METADATA_SCHEMA in bitbucketpipelines/official-pipes, 2026-12-23; other keys are refused.
    const allowed = ["name", "image", "description", "category", "repository", "maintainer", "tags", "vendor", "variables"];
    assert.deepEqual(Object.keys(metadata).filter((key) => !allowed.includes(key)), []);
    for (const key of ["name", "image", "description", "repository"]) assert.equal(typeof metadata[key], "string", key);
    for (const key of ["maintainer", "vendor"]) assert.deepEqual(Object.keys(metadata[key] as object), ["name", "website"]);
    assert.equal(metadata.category, "Testing");
    assert.ok(metadata.tags.length > 0);
  });

  it("uses one version for the pipe, the image and the CLI", () => {
    assert.equal(metadata.image, `ghcr.io/diffci/bitbucket-pipe:${version}`);
    assert.match(readFileSync(`${directory}/Dockerfile`, "utf8"), new RegExp(`^ARG DIFFCI_CLI_VERSION=${version.replaceAll(".", "\\.")}\\r?$`, "m"));
    const pins = [...readme.matchAll(/diffci\/diffci:(\d+\.\d+\.\d+)/g)].map((match) => match[1]);
    assert.ok(pins.length >= 3 && pins.every((pin) => pin === version), pins.join(", "));
  });

  it("has a README in the registry's structure that documents every variable", () => {
    const headings = [...readme.matchAll(/^##? (.+)$/gm)].map((match) => match[1]);
    assert.deepEqual(headings, ["Bitbucket Pipelines Pipe: DiffCI change impact", "YAML Definition", "Variables", "Details", "Prerequisites", "Examples", "Support", "License"]);
    for (const { name } of metadata.variables) {
      assert.ok(readme.includes(`| ${name} |`), `${name} in the table`);
      assert.ok(readme.includes(`# ${name}: `), `${name} in the definition`);
    }
    for (const [, block] of readme.matchAll(/```yaml\n([\s\S]*?)```/g)) assert.deepEqual(YAML.parseDocument(block!).errors, []);
  });
});

// pipe.sh itself, run with bash against real git repositories and a stub diffci on PATH. On Windows it runs only
// when DIFFCI_TEST_BASH names Git for Windows' bash.exe: a bare `bash` there can be WSL's, which sees other paths.
const bash = process.env.DIFFCI_TEST_BASH ?? (process.platform === "win32" ? undefined : "bash");

describe("Bitbucket pipe: script", { skip: bash ? false : "set DIFFCI_TEST_BASH to Git Bash to run on Windows" }, () => {
  const script = resolve(directory, "pipe.sh");

  function git(cwd: string, ...args: string[]): string {
    const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  function commit(repo: string, file: string): string {
    writeFileSync(join(repo, file), file);
    git(repo, "add", file);
    git(repo, "commit", "-q", "-m", file);
    return git(repo, "rev-parse", "HEAD");
  }

  /** origin: main a-b-e, feature a-b-c-d. The clone is what Pipelines makes: one branch, shallow. */
  function setup(branch: string, body: "report" | "nothing" = "report") {
    const temp = mkdtempSync(join(tmpdir(), "diffci-pipe-"));
    const origin = join(temp, "origin");
    mkdirSync(origin);
    git(origin, "init", "-q", "-b", "main");
    const a = commit(origin, "a.txt");
    const b = commit(origin, "b.txt");
    git(origin, "checkout", "-q", "-b", "feature");
    const c = commit(origin, "c.txt");
    const d = commit(origin, "d.txt");
    git(origin, "checkout", "-q", "main");
    const e = commit(origin, "e.txt");
    const clone = join(temp, "clone");
    git(temp, "clone", "-q", "--depth", "2", "--branch", branch, pathToFileURL(origin).href, clone);
    const bin = join(temp, "bin");
    mkdirSync(bin);
    const calls = join(temp, "calls.json").replaceAll("\\", "/");
    const record = `require("fs").writeFileSync(process.argv[1],JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),surface:process.env.DIFFCI_SURFACE,track:process.env.DO_NOT_TRACK??null}))`;
    const report = `const a=process.argv.slice(1);const f=require("fs");f.writeFileSync(a[a.indexOf("--out")+1],JSON.stringify({status:"OBSERVED"}));f.writeFileSync(a[a.indexOf("--summary-out")+1],"### DiffCI summary\\n")`;
    writeFileSync(join(bin, "diffci"), `#!/usr/bin/env bash\nnode -e '${record}' -- "${calls}" "$@"\n${body === "report" ? `node -e '${report}' -- "$@"` : "exit 3"}\n`, { mode: 0o755 });
    const run = (env: Record<string, string>) => {
      rmSync(calls, { force: true });
      const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(BITBUCKET_|DO_NOT_TRACK$)/.test(name)));
      const result = spawnSync(bash!, [script], { cwd: temp, encoding: "utf8", env: { ...inherited, PATH: `${bin}${delimiter}${process.env.PATH}`, BITBUCKET_CLONE_DIR: clone, ...env } });
      const call = existsSync(calls) ? (JSON.parse(readFileSync(calls, "utf8")) as { args: string[]; cwd: string; surface: string; track: string | null }) : undefined;
      const flag = (name: string) => call?.args[call.args.indexOf(name) + 1];
      return { code: result.status, stdout: result.stdout, stderr: result.stderr, call, base: flag("--base"), head: flag("--head") };
    };
    return { temp, clone, run, commits: { a, b, c, d, e }, done: () => rmSync(temp, { recursive: true, force: true }) };
  }

  it("compares a pull request's merged result with its destination", () => {
    const context = setup("feature");
    try {
      // What Pipelines does before the step: fetch the destination and merge it into the source.
      git(context.clone, "fetch", "-q", "--unshallow", "origin", "main");
      git(context.clone, "merge", "-q", "--no-edit", "FETCH_HEAD");
      const merged = git(context.clone, "rev-parse", "HEAD");
      const result = context.run({ BITBUCKET_PR_ID: "7", BITBUCKET_BRANCH: "feature", BITBUCKET_PR_DESTINATION_BRANCH: "main", BITBUCKET_PR_DESTINATION_COMMIT: context.commits.e.slice(0, 12), OUTPUT_DIR: "out/diffci" });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual([result.base, result.head], [context.commits.e, merged]);
      assert.equal(result.call!.args[0], "observe");
      assert.ok(result.call!.args.includes("--no-send") && !result.call!.args.includes("--redact-paths"));
      assert.deepEqual([result.call!.surface, result.call!.track], ["bitbucket-pipe", null]);
      assert.ok(!result.call!.cwd.replaceAll("\\", "/").includes("/clone"), "the CLI must start outside the clone");
      assert.match(result.stdout, /DiffCI summary[\s\S]*DiffCI observation: OBSERVED/);
      assert.equal(readFileSync(join(context.clone, "out/diffci/diffci-status.txt"), "utf8").trim(), "OBSERVED");
      assert.ok(existsSync(join(context.clone, "out/diffci/diffci-observation.json")) && existsSync(join(context.clone, "out/diffci/diffci-summary.md")));
    } finally { context.done(); }
  });

  it("fetches the destination or default branch when a short single-branch clone lacks it", () => {
    for (const env of [
      { BITBUCKET_PR_ID: "7", BITBUCKET_BRANCH: "feature", BITBUCKET_PR_DESTINATION_BRANCH: "main", BITBUCKET_PR_DESTINATION_COMMIT: "0123456789ab" },
      { BITBUCKET_BRANCH: "feature", REDACT_PATHS: "true", DO_NOT_TRACK: "1" },
    ] as Array<Record<string, string>>) {
      const context = setup("feature");
      try {
        const result = context.run(env);
        assert.deepEqual([result.base, result.head], [context.commits.b, context.commits.d], result.stderr);
        assert.equal(result.call!.args.includes("--redact-paths"), env.REDACT_PATHS === "true");
        assert.equal(result.call!.track, env.DO_NOT_TRACK ?? null);
        assert.equal(git(context.clone, "status", "--porcelain"), "", "without OUTPUT_DIR the clone stays clean");
        assert.equal(git(context.clone, "rev-parse", "HEAD"), context.commits.d);
      } finally { context.done(); }
    }
  });

  it("compares the default branch and tags with the last commit's parent", () => {
    const context = setup("main");
    try {
      for (const env of [{ BITBUCKET_BRANCH: "main" }, { BITBUCKET_TAG: "v1" }] as Array<Record<string, string>>) {
        const result = context.run(env);
        assert.deepEqual([result.base, result.head], [context.commits.b, context.commits.e], result.stderr);
      }
    } finally { context.done(); }
  });

  it("reports ERROR instead of guessing a range, and fails the step only with FAIL_ON_ERROR", () => {
    const context = setup("feature");
    try {
      for (const env of [
        { BITBUCKET_BRANCH: "feature", DEFAULT_BRANCH: "nope" },
        { BITBUCKET_BRANCH: "feature", DEFAULT_BRANCH: "--upload-pack=x" },
        { BITBUCKET_BRANCH: "feature", OUTPUT_DIR: "../outside" },
        { BITBUCKET_BRANCH: "feature", OUTPUT_DIR: "/outside" },
        { BITBUCKET_BRANCH: "feature", BITBUCKET_CLONE_DIR: context.temp },
      ] as Array<Record<string, string>>) {
        const result = context.run(env);
        assert.deepEqual([result.code, result.call], [0, undefined], JSON.stringify(env));
        assert.match(result.stdout, /DiffCI observation: ERROR/, JSON.stringify(env));
        assert.equal(context.run({ ...env, FAIL_ON_ERROR: "true" }).code, 1, JSON.stringify(env));
      }
    } finally { context.done(); }
  });

  it("says so when the only commit has no parent, or the CLI writes no report", () => {
    const context = setup("main", "nothing");
    try {
      const noReport = context.run({ BITBUCKET_BRANCH: "main", OUTPUT_DIR: "out" });
      assert.equal(noReport.code, 0);
      assert.equal(readFileSync(join(context.clone, "out/diffci-status.txt"), "utf8").trim(), "ERROR");
      git(context.clone, "checkout", "-q", "HEAD^"); // the shallow boundary: its parent is not in the clone
      const noParent = context.run({ BITBUCKET_BRANCH: "main" });
      assert.deepEqual([noParent.code, noParent.call], [0, undefined]);
      assert.match(noParent.stdout, /DiffCI observation: ERROR/);
      assert.match(noParent.stderr, /depth: full/);
    } finally { context.done(); }
  });
});

// The release job's own script, with bitbucket.org served from a local bare repository through Git's URL rewriting.
describe("Bitbucket pipe: release", { skip: bash ? false : "set DIFFCI_TEST_BASH to Git Bash to run on Windows" }, () => {
  const { jobs } = YAML.parse(readFileSync(".github/workflows/release-cli.yml", "utf8")) as { jobs: Record<string, { steps: Array<{ run?: string }> }> };
  const script = jobs["publish-bitbucket-pipe"]!.steps.find((step) => step.run?.includes("bitbucket.org/diffci/diffci.git"))!.run!;

  function setup() {
    const temp = mkdtempSync(join(tmpdir(), "diffci-pipe-release-"));
    const remote = join(temp, "remote", "diffci", "diffci.git");
    const git = (cwd: string, ...args: string[]) => {
      const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    mkdirSync(remote, { recursive: true });
    git(remote, "init", "-q", "--bare", "-b", "main");
    const seed = join(temp, "seed");
    git(temp, "clone", "-q", remote, seed);
    for (const file of ["pipe.yml", "removed-since.txt"]) writeFileSync(join(seed, file), "old\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "old");
    git(seed, "tag", "-a", "0.0.1", "-m", "0.0.1");
    git(seed, "push", "-q", "origin", "HEAD:main", "0.0.1");
    const run = (token: string) => spawnSync(bash!, ["-c", script], {
      encoding: "utf8",
      env: {
        ...process.env, BITBUCKET_TOKEN: token, RELEASE_COMMIT: "abc123", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: `url.${pathToFileURL(join(temp, "remote")).href}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://bitbucket.org/",
        GIT_CONFIG_KEY_1: "core.autocrlf", GIT_CONFIG_VALUE_1: "false",
      },
    });
    return { remote, git: (...args: string[]) => git(remote, ...args), run, done: () => rmSync(temp, { recursive: true, force: true }) };
  }

  it("pushes exactly the pipe's files and the version tag, and a rerun changes nothing", () => {
    const context = setup();
    try {
      const first = context.run("secret-token");
      assert.equal(first.status, 0, first.stderr);
      assert.deepEqual(context.git("ls-tree", "-r", "--name-only", version).split("\n").sort(), ["Dockerfile", "LICENSE", "README.md", "pipe.sh", "pipe.yml"]);
      assert.equal(context.git("rev-parse", `${version}^{commit}`), context.git("rev-parse", "main"));
      assert.equal(context.git("rev-list", "--count", "main"), "2");
      assert.match(context.git("log", "-1", "--format=%an %s %b", "main"), new RegExp(`^DiffCI DiffCI change impact pipe ${version.replaceAll(".", "\\.")} From DiffCI/core@abc123`));
      assert.ok(!`${first.stdout}${first.stderr}`.includes("secret-token"));
      const refs = context.git("show-ref");
      const again = context.run("secret-token");
      assert.equal(again.status, 0, again.stderr);
      assert.match(again.stdout, /already exists/);
      assert.equal(context.git("show-ref"), refs);
    } finally { context.done(); }
  });

  it("without the token warns, pushes nothing and does not fail", () => {
    const context = setup();
    try {
      const refs = context.git("show-ref");
      const result = context.run("");
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /::warning title=Bitbucket pipe not published::/);
      assert.equal(context.git("show-ref"), refs);
    } finally { context.done(); }
  });

  it("fails when a published version differs from the release, and leaves it alone", () => {
    const context = setup();
    try {
      context.git("tag", version, "main");
      const refs = context.git("show-ref");
      assert.notEqual(context.run("secret-token").status, 0);
      assert.equal(context.git("show-ref"), refs);
    } finally { context.done(); }
  });
});
