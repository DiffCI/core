// SPDX-License-Identifier: MIT
/** Checks run through `nx affected`, and Nx's cache hits counted (#111). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { plannedChecks } from "../../src/client/gate-checks.js";
import { nxAffectedBlocker, nxCacheHits, plainNxRunMany } from "../../src/client/nx-checks.js";

test("only a plain nx run-many of every project becomes nx affected", () => {
  assert.deepEqual(plainNxRunMany("nx run-many -t lint typecheck --parallel=3"), ["-t", "lint", "typecheck", "--parallel=3"]);
  assert.deepEqual(plainNxRunMany("nx run-many --target=lint --exclude=docs"), ["--target=lint", "--exclude=docs"]);
  for (const body of ["nx run-many -t lint --projects=web", "nx run-many -t lint -p web", "nx run-many --all --target=lint", "nx run-many", "nx affected -t lint", "nx run web:lint", "nx lint web",
    "nx run-many -t lint -- --fix", "nx run-many -t lint --fix", "nx run-many -t lint && tsc", "nx run-many -t $T", "turbo run lint"]) assert.equal(plainNxRunMany(body), undefined, body);
});

test("nx affected is refused when Nx could not attribute the change", () => {
  const files: Record<string, string> = { "nx.json": "{}", "package.json": "{}", "packages/a/package.json": "{}", "tools/d/project.json": "{}", "examples/x/package.json": "{}" };
  const blocker = (changed: string[], over: Record<string, string | undefined> = {}) => {
    const all = Object.fromEntries(Object.entries({ ...files, ...over }).filter((entry): entry is [string, string] => entry[1] !== undefined));
    return nxAffectedBlocker(changed, { files: Object.keys(all), read: (path) => all[path], workspaces: ["packages/*"] });
  };
  assert.equal(blocker(["packages/a/src/x.ts", "tools/d/x.sh"]), undefined);
  for (const path of ["eslint.config.js", "tools/x.sh", "examples/x/a.js"]) assert.match(blocker([path]) ?? "", /outside every Nx project/, path);
  assert.match(blocker(["packages/a/x.ts"], { "project.json": "{}" }) ?? "", /root is an Nx project/);
  assert.match(blocker(["packages/a/x.ts"], { "package.json": '{"nx":{}}' }) ?? "", /root is an Nx project/);
  assert.match(blocker(["packages/a/x.ts"], { "nx.json": undefined }) ?? "", /no nx\.json/);
  assert.match(blocker(["packages/a/x.ts"], { "package.json": "{" }) ?? "", /could not be read/);
});

test("Nx's run summary gives the tasks its cache answered", () => {
  assert.deepEqual(nxCacheHits("\n NX   Successfully ran target lint for 4 projects\n\nNx read the output from the cache instead of running the command for 3 out of 4 tasks.\n"), { cached: 3, total: 4 });
  assert.deepEqual(nxCacheHits("\u001b[32m NX \u001b[0m  Successfully ran target lint for 2 projects\n"), { cached: 0, total: 2 });
  assert.deepEqual(nxCacheHits(" NX   Successfully ran target lint for project web and 3 tasks it depends on\n"), { cached: 0, total: 4 });
  assert.equal(nxCacheHits(" NX   Successfully ran targets lint, typecheck for 2 projects\n"), undefined, "the task count is not stated");
  assert.equal(nxCacheHits(" NX   No tasks were run\n"), undefined);
});

test("a planned Nx check runs nx affected only for a change inside projects", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-nx-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
    git("add", "-A"); git("commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    const base = commit({ ".gitignore": "node_modules\n", "package.json": JSON.stringify({ name: "x", workspaces: ["packages/*"], scripts: { check: "npm run lint", lint: "nx run-many -t lint" } }), "nx.json": "{}", "packages/a/package.json": '{"name":"a"}', "packages/a/x.js": "1" });
    const inside = commit({ "packages/a/x.js": "2" });
    const plan = (from: string, to: string) => plannedChecks(dir, { baseSha: from, headSha: to }).find((check) => check.id === "lint")!;
    assert.match(plan(base, inside).reason, /Nx is not installed here/);
    mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules/.bin/nx"), "");
    assert.deepEqual([plan(base, inside).decision, plan(base, inside).command], ["NARROWED", `npx --no-install nx affected -t lint --base=${base}`]);
    const root = commit({ "shared.js": "1" });
    assert.deepEqual([plan(inside, root).decision, plan(inside, root).command], ["RUN", "npm run lint"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
