import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { companionFindings } from "../../src/planner/companion-checks.js";

type Files = Record<string, string>;
function check(changed: string[], base: Files, head: Files) {
  return companionFindings({ changedPaths: changed, readBase: (path) => base[path], readHead: (path) => head[path] });
}
const pkg = (fields: Record<string, unknown>) => JSON.stringify({ name: "x", ...fields });

describe("STALE_LOCKFILE (JavaScript)", () => {
  it("flags a dependency change whose lockfile did not change", () => {
    const findings = check(["package.json"], { "package.json": pkg({ dependencies: { a: "1.0.0" } }) },
      { "package.json": pkg({ dependencies: { a: "1.1.0", b: "2.0.0" } }), "pnpm-lock.yaml": "lock" });
    assert.equal(findings.length, 1);
    assert.equal(findings[0]!.code, "STALE_LOCKFILE");
    assert.deepEqual(findings[0]!.files, ["package.json"]);
    assert.match(findings[0]!.message, /dependencies \(a, b\) but pnpm-lock\.yaml was not updated/);
    assert.match(findings[0]!.fix, /pnpm install/);
  });

  it("is quiet when the lockfile changed too, or no lockfile exists", () => {
    const base = { "package.json": pkg({ devDependencies: { a: "1" } }) };
    const head = { "package.json": pkg({ devDependencies: { a: "2" } }), "package-lock.json": "lock" };
    assert.deepEqual(check(["package.json", "package-lock.json"], base, head), []);
    assert.deepEqual(check(["package.json"], base, { "package.json": head["package.json"] }), []);
  });

  it("ignores peerDependencies, scripts and formatting-only edits", () => {
    const base = { "package.json": pkg({ dependencies: { a: "1" }, peerDependencies: { r: "^18" }, scripts: { t: "x" } }) };
    const head = { "package.json": JSON.stringify({ name: "x", scripts: { t: "y" }, peerDependencies: { r: "^19" }, dependencies: { a: "1" } }, null, 4), "yarn.lock": "lock" };
    assert.deepEqual(check(["package.json"], base, head), []);
  });

  it("uses the root lockfile for a workspace member despite a stray nested lockfile", () => {
    const base = { "packages/app/package.json": pkg({ dependencies: { a: "1" } }) };
    const head = {
      "packages/app/package.json": pkg({ dependencies: { a: "2" } }), "packages/app/package-lock.json": "stray",
      "package.json": pkg({ workspaces: ["packages/*"] }), "package-lock.json": "root",
    };
    const flagged = check(["packages/app/package.json"], base, head);
    assert.equal(flagged.length, 1);
    assert.match(flagged[0]!.message, /but package-lock\.json was not updated/);
    // Changing only the stray nested lockfile does not satisfy the root lockfile.
    assert.equal(check(["packages/app/package.json", "packages/app/package-lock.json"], base, head).length, 1);
    assert.deepEqual(check(["packages/app/package.json", "package-lock.json"], base, head), []);
  });

  it("reads pnpm-workspace.yaml globs, including exclusions, and falls back to the package's own lockfile outside them", () => {
    const base = { "tools/cli/package.json": pkg({ dependencies: { a: "1" } }), "apps/web/package.json": pkg({ dependencies: { a: "1" } }) };
    const head = {
      "tools/cli/package.json": pkg({ dependencies: { a: "2" } }), "tools/cli/yarn.lock": "own",
      "apps/web/package.json": pkg({ dependencies: { a: "2" } }),
      "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n  - '!apps/legacy'\n", "pnpm-lock.yaml": "root",
    };
    const findings = check(["tools/cli/package.json", "apps/web/package.json"], base, head);
    assert.deepEqual(findings.map((f) => f.files), [["tools/cli/package.json"], ["apps/web/package.json"]].sort(), "one finding per governing lockfile");
    assert.ok(findings.some((f) => f.message.includes("tools/cli/yarn.lock")));
    assert.ok(findings.some((f) => f.message.includes("pnpm-lock.yaml")));
  });

  it("flags a dependency added to a new package and ignores a deleted manifest", () => {
    const head = { "package.json": pkg({ workspaces: ["pkgs/*"] }), "pkgs/new/package.json": pkg({ dependencies: { z: "1" } }), "bun.lock": "root" };
    assert.equal(check(["pkgs/new/package.json"], {}, head).length, 1);
    assert.deepEqual(check(["pkgs/gone/package.json"], { "pkgs/gone/package.json": pkg({ dependencies: { z: "1" } }) }, head), []);
  });
});

describe("STALE_LOCKFILE (Ruby)", () => {
  const gemfile = (lines: string[]) => `source 'https://rubygems.org'\n${lines.join("\n")}\n`;
  it("flags a changed gem line with an untouched Gemfile.lock", () => {
    const findings = check(["Gemfile"], { Gemfile: gemfile(["gem 'rails', '~> 7.0'"]) },
      { Gemfile: gemfile(["gem 'rails', '~> 7.1'", "gem 'puma'"]), "Gemfile.lock": "lock" });
    assert.equal(findings.length, 1);
    assert.match(findings[0]!.message, /Gemfile changed gems \(puma, rails\) but Gemfile\.lock was not updated/);
    assert.match(findings[0]!.fix, /bundle install/);
  });

  it("ignores require: options, comments and quote style", () => {
    const base = { Gemfile: gemfile(["gem 'redis', '~> 5'", "gem 'bootsnap', require: false # speeds boot"]) };
    const head = { Gemfile: gemfile(['gem "redis", "~> 5", require: "redis/rails"', "gem 'bootsnap', :require => false"]), "Gemfile.lock": "lock" };
    assert.deepEqual(check(["Gemfile"], base, head), []);
  });

  it("is quiet when Gemfile.lock changed or does not exist", () => {
    const base = { Gemfile: gemfile(["gem 'a'"]) };
    const head = { Gemfile: gemfile(["gem 'b'"]), "Gemfile.lock": "lock" };
    assert.deepEqual(check(["Gemfile", "Gemfile.lock"], base, head), []);
    assert.deepEqual(check(["Gemfile"], base, { Gemfile: head.Gemfile }), []);
  });
});

describe("SCHEMA_DUMP_NOT_UPDATED (Rails)", () => {
  it("flags an added migration whose schema dump did not change", () => {
    const findings = check(["db/migrate/20261201000000_add_x.rb"], {}, { "db/migrate/20261201000000_add_x.rb": "class AddX", "db/schema.rb": "dump" });
    assert.equal(findings.length, 1);
    assert.equal(findings[0]!.code, "SCHEMA_DUMP_NOT_UPDATED");
    assert.match(findings[0]!.message, /added but db\/schema\.rb was not updated/);
  });

  it("is quiet when the dump changed with it, or no dump exists, or an old migration was merely edited", () => {
    const head = { "db/migrate/1_a.rb": "x", "db/structure.sql": "dump" };
    assert.deepEqual(check(["db/migrate/1_a.rb", "db/structure.sql"], {}, head), []);
    assert.deepEqual(check(["db/migrate/1_a.rb"], {}, { "db/migrate/1_a.rb": "x" }), []);
    assert.deepEqual(check(["db/migrate/1_a.rb"], { "db/migrate/1_a.rb": "old" }, head), []);
  });

  it("matches a Rails app under a subdirectory and post_migrate", () => {
    const head = { "apps/shop/db/post_migrate/2_b.rb": "x", "apps/shop/db/schema.rb": "dump" };
    assert.equal(check(["apps/shop/db/post_migrate/2_b.rb"], {}, head).length, 1);
  });
});
