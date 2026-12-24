// SPDX-License-Identifier: MIT
/** Checks run through Turborepo's own package filter, and its cache hits counted (#115). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { plannedChecks, runChecks } from "../../src/client/gate-checks.js";
import { plainTurboRun, turboCacheHits, turboFilterBlocker } from "../../src/client/turbo-checks.js";

test("only a plain turbo run of every package can take the filter", () => {
  assert.deepEqual(plainTurboRun("turbo run lint typecheck --continue --concurrency=4"), ["lint", "typecheck", "--continue", "--concurrency=4"]);
  assert.deepEqual(plainTurboRun("turbo lint"), ["lint"]);
  for (const body of ["turbo run lint --filter=web", "turbo run lint -F web", "turbo run lint --affected", "turbo run lint -- --fix", "turbo run lint && tsc", "turbo run lint --dry=json",
    "turbo run", "turbo prune web", "turbo run $TASK", "FOO=1 turbo run lint", "nx run-many -t lint", "eslint ."]) assert.equal(plainTurboRun(body), undefined, body);
});

test("the filter is refused when it could miss what the change reaches", () => {
  const files: Record<string, string> = { "turbo.json": '{"tasks":{"lint":{}}}', "packages/a/package.json": "{}", "packages/a/fixture/package.json": "{}", "packages/old/package.json": "{}", "tools/x/package.json": "{}" };
  const blocker = (changed: string[], over: Record<string, string | undefined> = {}, workspaces: unknown = ["packages/*", "!packages/old"]) => {
    const all = Object.fromEntries(Object.entries({ ...files, ...over }).filter((entry): entry is [string, string] => entry[1] !== undefined));
    return turboFilterBlocker(changed, { files: Object.keys(all), read: (path) => all[path], workspaces });
  };
  assert.equal(blocker(["packages/a/src/x.ts", "packages/a/fixture/x.ts"]), undefined);
  assert.equal(blocker(["packages/a/x.ts"], {}, { packages: ["./packages/*/"] }), undefined, "Yarn's object form");
  assert.equal(blocker(["packages/a/x.ts"], { "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n" }, null), undefined, "pnpm");
  for (const path of ["eslint.config.js", "tools/x/a.js", "packages/old/a.js", "packages/gone/a.js"]) assert.match(blocker(["packages/a/x.ts", path]) ?? "", /outside every workspace package/, path);
  assert.match(blocker(["packages/a/x.ts"], { "turbo.json": '{"tasks":{"//#lint":{}}}' }) ?? "", /root task/);
  assert.match(blocker(["packages/a/x.ts"], { "packages/a/turbo.json": '{"tasks":{"lint":{"inputs":["../b/*.json"]}}}' }) ?? "", /outside its package/);
  assert.match(blocker(["packages/a/x.ts"], { "turbo.json": '{"tasks":{"lint":{"inputs":["$TURBO_ROOT$/x"]}}}' }) ?? "", /outside its package/);
  assert.match(blocker(["packages/a/x.ts"], { "turbo.json": undefined }) ?? "", /no root turbo\.json/);
  assert.match(blocker(["packages/a/x.ts"], {}, null) ?? "", /outside every workspace package/, "no declared workspaces");
});

test("Turborepo's run summary gives the tasks its cache answered", () => {
  assert.deepEqual(turboCacheHits("web:lint: ok\n\n Tasks:    3 successful, 3 total\nCached:    2 cached, 3 total\n  Time:    1.0s\n"), { cached: 2, total: 3 });
  assert.deepEqual(turboCacheHits("\u001b[1m Tasks: \u001b[0m 1 successful, 1 total\n\u001b[1mCached:\u001b[0m    0 cached, 1 total\n"), { cached: 0, total: 1 });
  assert.equal(turboCacheHits("eslint: Cached: nothing"), undefined);
});

test("a planned Turborepo check carries the filter only for a change inside packages", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-turbo-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
    git("add", "-A"); git("commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  };
  const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: "x", workspaces: ["packages/*"], scripts });
  try {
    git("init", "-q");
    const base = commit({ ".gitignore": "node_modules\n", "package.json": pkg({ check: "npm run lint", lint: "turbo run lint" }), "turbo.json": '{"tasks":{"lint":{}}}', "packages/a/package.json": '{"name":"a"}', "packages/a/x.js": "1" });
    const inside = commit({ "packages/a/x.js": "2" });
    const plan = (from: string, to: string, options = {}) => plannedChecks(dir, { baseSha: from, headSha: to }, options).find((check) => check.id === "lint")!;
    assert.equal(plan(base, inside).decision, "RUN");
    assert.match(plan(base, inside).reason, /Turborepo is not installed here/);

    mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules/.bin/turbo"), "");
    assert.deepEqual([plan(base, inside).decision, plan(base, inside).command], ["NARROWED", `npx --no-install turbo run lint "--filter=...[${base}]"`]);
    assert.equal(plan(base, inside, { globalRiskSignals: ["LOCKFILE_GLOBAL"] }).command, "npm run lint", "a global signal runs the whole check");

    const root = commit({ "shared.js": "1" });
    assert.deepEqual([plan(inside, root).decision, plan(inside, root).command], ["RUN", "npm run lint"]);
    const hooked = commit({ "package.json": pkg({ check: "npm run lint", prelint: "node setup.js", lint: "turbo run lint" }) });
    const after = commit({ "packages/a/x.js": "3" });
    assert.equal(plan(hooked, after).decision, "RUN", "a pre-script would be left out");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a check that ran through Turborepo reports its cache hits", () => {
  const script = "console.log(' Tasks:    2 successful, 2 total\\nCached:    1 cached, 2 total')";
  const dir = mkdtempSync(join(tmpdir(), "diffci-turbo-run-"));
  try {
    writeFileSync(join(dir, "t.js"), script);
    const check = { id: "lint", kind: "lint" as const, decision: "RUN" as const, command: "node t.js", reason: "r" };
    assert.deepEqual(runChecks([check], { cwd: dir, timeoutMs: 60_000, tailBytes: 4_000 }).results[0]!.cached_tasks, { tool: "turbo", cached: 1, total: 2 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
