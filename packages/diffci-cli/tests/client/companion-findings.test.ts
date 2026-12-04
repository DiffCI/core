import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";

import { companionFindings } from "../../../../src/planner/companion-checks.js";
import { decideStop } from "../../src/client/agent-stop.js";
import { collectCompanionFindings, formatCompanionFinding, readCompanionSettings } from "../../src/client/companion-findings.js";
import { formatVerificationSummary, type VerificationReport } from "../../src/client/verify.js";

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "diffci-companion-"));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.test");
  git("config", "user.name", "t");
  write(dir, files);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return dir;
}
const sha = (dir: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
const pkg = (deps: Record<string, string>) => JSON.stringify({ name: "x", dependencies: deps });

describe("collectCompanionFindings", () => {
  it("reads the base from git and the head from the working tree", async () => {
    const dir = repo({ "package.json": pkg({ a: "1" }), "pnpm-lock.yaml": "lock" });
    write(dir, { "package.json": pkg({ a: "2" }) });
    const findings = await collectCompanionFindings({ repoPath: dir, baseSha: sha(dir), head: "worktree", changedPaths: ["package.json"], engine: { companionFindings } });
    assert.equal(findings.length, 1);
    assert.equal(findings[0]!.code, "STALE_LOCKFILE");
    assert.match(formatCompanionFinding(findings[0]!), /^ {2}companion: STALE_LOCKFILE: package\.json changed dependencies \(a\) but pnpm-lock\.yaml was not updated\. Run `pnpm install`/);
    write(dir, { "pnpm-lock.yaml": "lock2" });
    assert.deepEqual(await collectCompanionFindings({ repoPath: dir, baseSha: sha(dir), head: "worktree", changedPaths: ["package.json", "pnpm-lock.yaml"], engine: { companionFindings } }), []);
  });

  it("reads both sides from git for a commit range", async () => {
    const dir = repo({ Gemfile: "gem 'a'\n", "Gemfile.lock": "lock" });
    const base = sha(dir);
    write(dir, { Gemfile: "gem 'a'\ngem 'b'\n" });
    execFileSync("git", ["commit", "-qam", "add b"], { cwd: dir, stdio: "ignore" });
    const findings = await collectCompanionFindings({ repoPath: dir, baseSha: base, head: { commit: sha(dir) }, changedPaths: ["Gemfile"], engine: { companionFindings } });
    assert.deepEqual(findings.map((finding) => finding.files), [["Gemfile"]]);
  });

  it("honours mode off and ignore, and never throws", async () => {
    const dir = repo({ "package.json": pkg({ a: "1" }), "yarn.lock": "lock" });
    write(dir, { "package.json": pkg({ a: "2" }) });
    const change = { repoPath: dir, baseSha: sha(dir), head: "worktree" as const, changedPaths: ["package.json"], engine: { companionFindings } };
    assert.equal((await collectCompanionFindings(change)).length, 1);
    assert.deepEqual(await collectCompanionFindings({ ...change, settings: { mode: "off", ignore: [] } }), []);
    assert.deepEqual(await collectCompanionFindings({ ...change, settings: { mode: "warn", ignore: ["STALE_LOCKFILE"] } }), []);
    assert.deepEqual(await collectCompanionFindings({ ...change, engine: { companionFindings: () => { throw new Error("boom"); } } }), []);
  });

  it("reads the companions setting from diffci.json", () => {
    const dir = repo({ "diffci.json": JSON.stringify({ companions: { mode: "off", ignore: ["STALE_LOCKFILE", 3] } }) });
    assert.deepEqual(readCompanionSettings(dir), { mode: "off", ignore: ["STALE_LOCKFILE"] });
    assert.deepEqual(readCompanionSettings(repo({ "package.json": "{}" })), { mode: "warn", ignore: [] });
  });
});

describe("companion findings in the receipt and the agent stop hook", () => {
  const finding = { code: "STALE_LOCKFILE", files: ["package.json"], message: "package.json changed dependencies (a) but pnpm-lock.yaml was not updated", fix: "Run `pnpm install` and include the updated pnpm-lock.yaml in this change." };
  const passed = {
    schema: "diffci.verification.v1", schema_version: "1", produced_at: "2026-12-04T00:00:00.000Z", scope: "working-tree", verification: "passed", safe_to_continue: true,
    reason: "ok", changed_files: 1, tests_available: 0, tests_selected: 0, selection: "none", companion_findings: [finding],
    snapshot: { base_sha: "a", before_tree_sha: "abcdef0123456789", unchanged: true }, analysis: { status: "OBSERVED", fallback_reasons: [] }, required_actions: [],
  } as unknown as VerificationReport;

  it("prints one summary line per finding and leaves safe_to_continue alone", () => {
    assert.match(formatVerificationSummary(passed), / {2}companion: STALE_LOCKFILE: package\.json changed dependencies/);
    assert.equal(passed.safe_to_continue, true);
  });

  it("sends the agent back once with the fix, and not again while the finding stays", () => {
    const first = decideStop("claude", passed, 0, 3);
    const body = JSON.parse(first.stdout) as { decision?: string; reason?: string };
    assert.equal(body.decision, "block");
    assert.match(body.reason!, /pnpm install/);
    assert.equal(first.failures, 1);
    const second = decideStop("claude", passed, first.failures, 3);
    assert.equal((JSON.parse(second.stdout) as { decision?: string }).decision, undefined);
    assert.equal(second.failures, 1);
    assert.equal(decideStop("claude", { ...passed, companion_findings: undefined }, 1, 3).failures, 0);
    assert.match((JSON.parse(decideStop("cursor", passed, 0, 3).stdout) as { followup_message: string }).followup_message, /pnpm install/);
  });
});
