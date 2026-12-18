import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";

import { companionFindings } from "@diffci.com/core/planner/companion-checks";
import { formatCompanionScan, lockfileDiffNames, runCompanionScanCommand, scanCompanions, schemaDiffAddsVersion, type CompanionScanReport } from "../../src/client/companion-scan.js";

const engine = { companionFindings };
const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** A fixture repository whose commits carry chosen dates and authors. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "diffci-companion-scan-"));
  dirs.push(dir);
  const git = (args: string[], env: Record<string, string> = {}) => execFileSync("git", args, { cwd: dir, stdio: "ignore", env: { ...process.env, ...env } });
  git(["init", "-q"]);
  git(["config", "user.email", "dev@example.test"]);
  git(["config", "user.name", "dev"]);
  return {
    dir,
    commit(day: string, files: Record<string, string>, author = "dev@example.test"): string {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
      git(["add", "-A"]);
      const date = `${day}T12:00:00Z`;
      git(["commit", "-q", "-m", `change ${day}`], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_EMAIL: author, GIT_COMMITTER_EMAIL: author });
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    },
  };
}

const pkg = (deps: Record<string, string>) => `${JSON.stringify({ name: "app", dependencies: deps }, null, 2)}\n`;
const pnpmLock = (entries: Record<string, string>) => `lockfileVersion: '9.0'\n\npackages:\n\n${Object.entries(entries).map(([name, version]) => `  ${name}@${version}:\n    resolution: {integrity: sha512-x}\n`).join("\n")}`;
const rowOf = (report: CompanionScanReport, rule: string) => report.summary.find((row) => row.rule === rule)!;

describe("lockfileDiffNames", () => {
  it("finds a package name in hunk lines but not inside a longer or scoped name", () => {
    const diff = "diff --git a/yarn.lock b/yarn.lock\n--- a/yarn.lock\n+++ b/yarn.lock\n@@ -1,3 +1,3 @@\n \"@scope/left-pad@^1\":\n-  version \"1.0.0\"\n+  version \"1.1.0\"\n";
    assert.equal(lockfileDiffNames(diff, "@scope/left-pad"), true);
    assert.equal(lockfileDiffNames(diff, "left-pad"), false);
    assert.equal(lockfileDiffNames(diff, "pad"), false);
    assert.equal(lockfileDiffNames(" \"node_modules/left-pad\": {\n-  \"version\": \"1.0.0\",\n+  \"version\": \"1.1.0\",\n", "left-pad"), true);
    // Unchanged entries next to the change, or a sibling at the same depth, do not name it.
    assert.equal(lockfileDiffNames(" \"node_modules/left-pad\": {\n", "left-pad"), false);
    assert.equal(lockfileDiffNames("   left-pad@1.0.0:\n     resolution: {}\n \n-  other@1.0.0:\n+  other@1.0.1:\n", "left-pad"), false);
    assert.equal(lockfileDiffNames("   left-pad@1.0.0:\n-  other@1.0.0:\n", "left-pad"), false);
    assert.equal(lockfileDiffNames("+  /left-pad@1.1.0:\n", "left-pad"), true);
    assert.equal(lockfileDiffNames("+    rails (7.1.0)\n", "rails"), true);
    assert.equal(lockfileDiffNames("+++ b/left-pad\n", "left-pad"), false);
  });
});

describe("schemaDiffAddsVersion", () => {
  it("matches the version with or without underscores, only on added lines", () => {
    assert.equal(schemaDiffAddsVersion("+ActiveRecord::Schema[7.1].define(version: 2024_01_02_030405) do\n", "20240102030405", false), true);
    assert.equal(schemaDiffAddsVersion("+('20240102030405'),\n", "20240102030405", false), true);
    assert.equal(schemaDiffAddsVersion("-('20240102030405'),\n", "20240102030405", false), false);
    assert.equal(schemaDiffAddsVersion("+('120240102030405'),\n", "20240102030405", false), false);
  });
  it("counts a later schema.rb version only when asked", () => {
    const diff = "+ActiveRecord::Schema[7.1].define(version: 2024_02_01_000000) do\n";
    assert.equal(schemaDiffAddsVersion(diff, "20240102030405", false), false);
    assert.equal(schemaDiffAddsVersion(diff, "20240102030405", true), true);
    assert.equal(schemaDiffAddsVersion(diff, "20240301000000", true), false);
  });
});

describe("scanCompanions", () => {
  it("confirms a later lockfile that names the package, with the delay and author match", async () => {
    const repo = fixture();
    repo.commit("2025-01-01", { "package.json": pkg({ "left-pad": "^1.0.0" }), "pnpm-lock.yaml": pnpmLock({ "left-pad": "1.0.0" }) });
    const flagged = repo.commit("2025-01-10", { "package.json": pkg({ "left-pad": "^1.1.0" }) });
    const fix = repo.commit("2025-01-12", { "pnpm-lock.yaml": pnpmLock({ "left-pad": "1.1.0" }) });
    const report = await scanCompanions({ repoPath: repo.dir, since: "2025-01-05", windowDays: 14, engine });
    assert.equal(report.commitsScanned, 2);
    assert.equal(report.commitsChecked, 1);
    assert.deepEqual(report.findings, [{
      sha: flagged, date: "2025-01-10", rule: "STALE_LOCKFILE (js)", code: "STALE_LOCKFILE", files: ["package.json"], identifiers: ["left-pad"],
      outcome: "confirmed", companionSha: fix, days: 2, sameAuthor: true,
    }]);
    assert.deepEqual(rowOf(report, "STALE_LOCKFILE (js)"), { rule: "STALE_LOCKFILE (js)", flaggedCommits: 1, findings: 1, preceded: 0, confirmed: 1, none: 0, medianDaysToFix: 2, sameDayFixes: 0 });
    assert.match(formatCompanionScan(report), /STALE_LOCKFILE \(js\)\s+1\s+1\s+0\s+1\s+0\s+2\s+0/);
  });

  it("does not count a later lockfile change that names other packages, nor one past the window", async () => {
    const repo = fixture();
    repo.commit("2025-01-01", { "package.json": pkg({ "left-pad": "^1.0.0", other: "1.0.0" }), "pnpm-lock.yaml": pnpmLock({ "left-pad": "1.0.0", other: "1.0.0" }) });
    repo.commit("2025-01-10", { "package.json": pkg({ "left-pad": "^1.1.0", other: "1.0.0" }) });
    repo.commit("2025-01-11", { "pnpm-lock.yaml": pnpmLock({ "left-pad": "1.0.0", other: "1.0.1" }) });
    repo.commit("2025-02-20", { "pnpm-lock.yaml": pnpmLock({ "left-pad": "1.1.0", other: "1.0.1" }) });
    const report = await scanCompanions({ repoPath: repo.dir, since: "2025-01-05", windowDays: 14, engine });
    assert.deepEqual(report.findings.map((finding) => [finding.outcome, finding.identifiers]), [["none", ["left-pad"]]]);
    assert.equal(rowOf(report, "STALE_LOCKFILE (js)").medianDaysToFix, null);
  });

  it("marks a lockfile committed just before the manifest as preceded", async () => {
    const repo = fixture();
    repo.commit("2025-01-01", { "package.json": pkg({ "left-pad": "^1.0.0" }), "pnpm-lock.yaml": pnpmLock({ "left-pad": "1.0.0" }) });
    const lock = repo.commit("2025-01-09", { "pnpm-lock.yaml": pnpmLock({ "left-pad": "1.1.0" }) });
    repo.commit("2025-01-10", { "package.json": pkg({ "left-pad": "^1.1.0" }) });
    const report = await scanCompanions({ repoPath: repo.dir, since: "2025-01-10", windowDays: 14, engine });
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0]!.outcome, "preceded");
    assert.equal(report.findings[0]!.companionSha, lock);
    assert.equal(rowOf(report, "STALE_LOCKFILE (js)").preceded, 1);
  });

  it("matches a Gemfile.lock by gem name and a schema dump by migration version, recording only whether the author matches", async () => {
    const repo = fixture();
    repo.commit("2025-03-01", { Gemfile: "gem 'rails'\n", "Gemfile.lock": "GEM\n  specs:\n    rails (7.0.0)\n", "db/schema.rb": "ActiveRecord::Schema[7.0].define(version: 2025_01_01_000000) do\nend\n" });
    repo.commit("2025-03-02", { Gemfile: "gem 'rails'\ngem 'sidekiq'\n", "db/migrate/20250302000000_add_jobs.rb": "class AddJobs; end\n" });
    repo.commit("2025-03-02", { "Gemfile.lock": "GEM\n  specs:\n    rails (7.0.0)\n    sidekiq (7.2.0)\n" }, "other@example.test");
    repo.commit("2025-03-05", { "db/schema.rb": "ActiveRecord::Schema[7.0].define(version: 2025_03_02_000000) do\nend\n" });
    const report = await scanCompanions({ repoPath: repo.dir, since: "2025-03-02", windowDays: 14, engine });
    const byRule = Object.fromEntries(report.findings.map((finding) => [finding.rule, finding]));
    assert.equal(byRule["STALE_LOCKFILE (ruby)"]!.outcome, "confirmed");
    assert.deepEqual(byRule["STALE_LOCKFILE (ruby)"]!.identifiers, ["sidekiq"]);
    assert.equal(byRule["STALE_LOCKFILE (ruby)"]!.days, 0);
    assert.equal(byRule["STALE_LOCKFILE (ruby)"]!.sameAuthor, false);
    assert.equal(byRule.SCHEMA_DUMP_NOT_UPDATED!.outcome, "confirmed");
    assert.deepEqual(byRule.SCHEMA_DUMP_NOT_UPDATED!.identifiers, ["20250302000000"]);
    assert.equal(byRule.SCHEMA_DUMP_NOT_UPDATED!.days, 3);
    assert.equal(rowOf(report, "STALE_LOCKFILE (ruby)").sameDayFixes, 1);
    assert.doesNotMatch(JSON.stringify(report), /example\.test/);
  });
});

describe("runCompanionScanCommand", () => {
  const capture = async (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = (line: string) => out.push(line);
    console.error = (line: string) => err.push(line);
    try {
      return { code: await runCompanionScanCommand(args, { engine }), out: out.join("\n"), err: err.join("\n") };
    } finally {
      console.log = log;
      console.error = error;
    }
  };

  it("prints JSON with --json and rejects bad input", async () => {
    const repo = fixture();
    repo.commit("2025-01-01", { "package.json": pkg({ a: "1" }), "yarn.lock": "a@1:\n  version \"1\"\n" });
    repo.commit("2025-01-02", { "package.json": pkg({ a: "2" }) });
    const result = await capture([repo.dir, "--since", "2025-01-01", "--json"]);
    assert.equal(result.code, 0, result.err);
    const report = JSON.parse(result.out) as CompanionScanReport;
    assert.equal(report.windowDays, 14);
    assert.deepEqual(report.findings.map((finding) => finding.outcome), ["none"]);
    assert.equal((await capture([repo.dir, "--since", "01/02/2025"])).code, 2);
    assert.equal((await capture([repo.dir, "--window-days=0"])).code, 2);
    assert.equal((await capture([repo.dir, "--runs", "3"])).code, 2);
    const notRepo = mkdtempSync(join(tmpdir(), "diffci-companion-scan-empty-"));
    dirs.push(notRepo);
    assert.match((await capture([notRepo])).err, /companion-scan failed/);
  });
});
