// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  E2E_COVERAGE_MAP_SCHEMA,
  formatE2eCoverageMapExplain,
  gitAncestryProbe,
  loadE2eCoverageMap,
  parseE2eCoverageMap,
  readE2eCoverageMapConfig,
  selectE2eSpecsFromCoverageMap,
  skippedSpecFailures,
  type AncestryProbe,
  type E2eChangedFile,
  type StaticE2eSelection,
} from "../../src/planner/e2e-coverage-map.js";

const MEASURED = "a".repeat(40);
const BASE = "b".repeat(40);
const DAY = 86_400;

const MAP = {
  schema: E2E_COVERAGE_MAP_SCHEMA,
  measuredAt: MEASURED,
  producer: { tool: "playwright", version: "1.49.0", command: "npx playwright test" },
  specs: ["e2e/login.spec.ts", "e2e/checkout.spec.ts", "e2e/search.spec.ts"],
  files: {
    "src/auth/session.ts": ["e2e/login.spec.ts", "e2e/checkout.spec.ts"],
    "src/cart/total.ts": [{ spec: "e2e/checkout.spec.ts", lines: [[10, 42]] }],
    "src/search/query.ts": ["e2e/search.spec.ts"],
    "src/admin/unused.ts": [],
  },
};

/** A probe for a map measured `commits` commits and `days` days before the base, on its history. */
function probe(options: { ancestor?: boolean | undefined; commits?: number; days?: number } = {}): AncestryProbe {
  const ancestor = "ancestor" in options ? options.ancestor : true;
  return {
    isAncestor: () => ancestor,
    commitsBetween: () => options.commits ?? 3,
    commitTime: (sha) => sha === BASE ? 1_000 * DAY : 1_000 * DAY - (options.days ?? 1) * DAY,
  };
}

function modified(...paths: string[]): E2eChangedFile[] {
  return paths.map((path) => ({ path, changeType: "modified" }));
}

const DECIDED: StaticE2eSelection = { decided: true, specs: [] };

function select(changedFiles: E2eChangedFile[], options: { map?: unknown; probe?: AncestryProbe; staticSelection?: StaticE2eSelection; limits?: { maxAgeCommits?: number; maxAgeDays?: number } } = {}) {
  return selectE2eSpecsFromCoverageMap({
    map: parseE2eCoverageMap(JSON.stringify(options.map ?? MAP)),
    baseSha: BASE,
    changedFiles,
    probe: options.probe ?? probe(),
    staticSelection: options.staticSelection ?? DECIDED,
    ...(options.limits ? { limits: options.limits } : {}),
  });
}

describe("parseE2eCoverageMap", () => {
  it("accepts a valid map and normalises paths and line ranges", () => {
    const parsed = parseE2eCoverageMap(JSON.stringify({ ...MAP, files: { ...MAP.files, "./src\\util.ts": ["./e2e/search.spec.ts"] } }));
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.map.files["src/util.ts"], [{ spec: "e2e/search.spec.ts" }]);
    assert.deepEqual(parsed.map.files["src/cart/total.ts"], [{ spec: "e2e/checkout.spec.ts", lines: [[10, 42]] }]);
    assert.equal(parsed.map.producer.tool, "playwright");
  });

  const malformed: Array<[string, string, RegExp]> = [
    ["not JSON", "{", /not JSON/],
    ["an array", "[]", /not a JSON object/],
    ["another schema", JSON.stringify({ ...MAP, schema: "diffci.e2e-coverage-map.v2" }), /unsupported map schema/],
    ["a short sha", JSON.stringify({ ...MAP, measuredAt: "abc123" }), /measuredAt/],
    ["no producer", JSON.stringify({ ...MAP, producer: {} }), /producer\.tool/],
    ["no specs", JSON.stringify({ ...MAP, specs: [] }), /specs must list/],
    ["a path escaping the repository", JSON.stringify({ ...MAP, files: { "../secret.ts": [] } }), /not a repository-relative path/],
    ["an absolute path", JSON.stringify({ ...MAP, specs: ["/e2e/a.spec.ts"] }), /not a repository-relative path/],
    ["a spec outside specs", JSON.stringify({ ...MAP, files: { "src/a.ts": ["e2e/other.spec.ts"] } }), /not in specs/],
    ["an inverted line range", JSON.stringify({ ...MAP, files: { "src/a.ts": [{ spec: "e2e/login.spec.ts", lines: [[9, 3]] }] } }), /invalid line ranges/],
  ];
  for (const [name, text, reason] of malformed) {
    it(`refuses ${name}`, () => {
      const parsed = parseE2eCoverageMap(text);
      assert.equal(parsed.ok, false);
      assert.match(!parsed.ok ? parsed.reason : "", reason);
    });
  }
});

describe("selectE2eSpecsFromCoverageMap", () => {
  it("selects the specs the map names for the changed files", () => {
    const result = select(modified("src/auth/session.ts"));
    assert.equal(result.decision, "map");
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(result.selectedSpecs, ["e2e/checkout.spec.ts", "e2e/login.spec.ts"]);
    assert.deepEqual(result.skippedSpecs, ["e2e/search.spec.ts"]);
    assert.deepEqual(result.uncoveredFiles, []);
  });

  it("selects nothing for a file the map saw that no spec executed", () => {
    const result = select(modified("src/admin/unused.ts"));
    assert.equal(result.decision, "map");
    assert.deepEqual(result.selectedSpecs, []);
    assert.equal(result.skippedSpecs.length, 3);
  });

  it("runs a changed spec itself and unions the static selection", () => {
    const result = select(modified("e2e/search.spec.ts", "src/cart/total.ts"), { staticSelection: { decided: true, specs: ["e2e/login.spec.ts"] } });
    assert.equal(result.decision, "map");
    assert.deepEqual(result.selectedSpecs, ["e2e/checkout.spec.ts", "e2e/login.spec.ts", "e2e/search.spec.ts"]);
    assert.deepEqual(result.fromStatic, ["e2e/login.spec.ts"]);
    assert.deepEqual(result.skippedSpecs, []);
  });

  it("runs the full suite when a changed file is unknown to the map", () => {
    const result = select(modified("src/auth/session.ts", "src/new-feature.ts"));
    assert.equal(result.decision, "full");
    assert.deepEqual(result.uncoveredFiles, ["src/new-feature.ts"]);
    assert.deepEqual(result.selectedSpecs, []);
    assert.deepEqual(result.skippedSpecs, []);
    assert.match(result.reasons.join("\n"), /not in the map: src\/new-feature\.ts/);
  });

  it("judges a rename by both names", () => {
    const result = select([{ path: "src/auth/session-v2.ts", oldPath: "src/auth/session.ts", changeType: "renamed" }]);
    assert.equal(result.decision, "full");
    assert.deepEqual(result.uncoveredFiles, ["src/auth/session-v2.ts"]);
    assert.deepEqual(result.fromMap.map(({ spec }) => spec), ["e2e/checkout.spec.ts", "e2e/login.spec.ts"]);
  });

  it("does not run a deleted spec, but runs the specs of a deleted source", () => {
    const result = select([{ path: "e2e/search.spec.ts", changeType: "deleted" }, { path: "src/cart/total.ts", changeType: "deleted" }]);
    assert.equal(result.decision, "map");
    assert.deepEqual(result.selectedSpecs, ["e2e/checkout.spec.ts"]);
  });

  it("runs the full suite when the map was not measured on an ancestor of the base", () => {
    const result = select(modified("src/auth/session.ts"), { probe: probe({ ancestor: false }) });
    assert.equal(result.decision, "full");
    assert.match(result.reasons[0] ?? "", /not an ancestor of the base/);
  });

  it("runs the full suite when the map's commit is missing from the clone", () => {
    const result = select(modified("src/auth/session.ts"), { probe: probe({ ancestor: undefined }) });
    assert.equal(result.decision, "full");
    assert.match(result.reasons[0] ?? "", /not in this clone's history/);
  });

  it("runs the full suite when the map is too many commits or days old", () => {
    const commits = select(modified("src/auth/session.ts"), { probe: probe({ commits: 51 }) });
    assert.equal(commits.decision, "full");
    assert.match(commits.reasons.join("\n"), /51 commits behind the base \(limit 50\)/);
    const days = select(modified("src/auth/session.ts"), { probe: probe({ days: 4 }) });
    assert.equal(days.decision, "full");
    assert.match(days.reasons.join("\n"), /4\.0 days older than the base \(limit 3\)/);
    const configured = select(modified("src/auth/session.ts"), { probe: probe({ days: 4 }), limits: { maxAgeDays: 7 } });
    assert.equal(configured.decision, "map");
  });

  it("runs the full suite with a reason when the map is malformed", () => {
    const result = selectE2eSpecsFromCoverageMap({ map: parseE2eCoverageMap("{ nope"), baseSha: BASE, changedFiles: modified("src/auth/session.ts"), probe: probe(), staticSelection: DECIDED });
    assert.equal(result.decision, "full");
    assert.match(result.reasons[0] ?? "", /^no usable E2E coverage map: the map is not JSON/);
    assert.deepEqual(result.fromMap, []);
  });

  it("runs the full suite when the static selection cannot decide", () => {
    const result = select(modified("src/auth/session.ts"), { staticSelection: { decided: false, reason: "Unknown changed file: package.json" } });
    assert.equal(result.decision, "full");
    assert.deepEqual(result.reasons, ["static selection could not decide: Unknown changed file: package.json"]);
  });
});

describe("explain lists and misses", () => {
  it("lists which specs came from the map and which changed files it did not cover", () => {
    const result = select(modified("src/auth/session.ts", "src/cart/total.ts", "README.md"));
    assert.deepEqual(result.fromMap, [
      { spec: "e2e/checkout.spec.ts", changedFiles: ["src/auth/session.ts", "src/cart/total.ts"] },
      { spec: "e2e/login.spec.ts", changedFiles: ["src/auth/session.ts"] },
    ]);
    assert.deepEqual(result.uncoveredFiles, ["README.md"]);
    assert.deepEqual(formatE2eCoverageMapExplain(result), [
      "E2E coverage map (observe only): would run the full E2E suite",
      `  map measured at ${MEASURED.slice(0, 12)} by playwright`,
      "  full because 1 changed file is not in the map: README.md",
      "  from map: e2e/checkout.spec.ts <- src/auth/session.ts, src/cart/total.ts",
      "  from map: e2e/login.spec.ts <- src/auth/session.ts",
      "  not in map: README.md",
    ]);
  });

  it("explains a map decision with the static contribution", () => {
    const result = select(modified("src/search/query.ts"), { staticSelection: { decided: true, specs: ["e2e/login.spec.ts"] } });
    assert.deepEqual(formatE2eCoverageMapExplain(result), [
      "E2E coverage map (observe only): would run 2 of 3 specs",
      `  map measured at ${MEASURED.slice(0, 12)} by playwright`,
      "  from map: e2e/search.spec.ts <- src/search/query.ts",
      "  from static selection: e2e/login.spec.ts",
    ]);
  });

  it("reports skipped specs that failed in a later full run", () => {
    const result = select(modified("src/search/query.ts"));
    assert.deepEqual(skippedSpecFailures(result, ["./e2e/login.spec.ts", "e2e/search.spec.ts"]), ["e2e/login.spec.ts"]);
    assert.deepEqual(skippedSpecFailures(select(modified("src/new.ts")), ["e2e/login.spec.ts"]), []);
  });
});

describe("configuration and git", () => {
  it("reads the configuration from diffci.json, then package.json, and refuses an invalid one", () => {
    const dir = mkdtempSync(join(tmpdir(), "diffci-e2e-map-config-"));
    try {
      assert.equal(readE2eCoverageMapConfig(dir), undefined);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ diffci: { e2eCoverageMap: { path: "pkg-map.json" } } }));
      assert.deepEqual(readE2eCoverageMapConfig(dir), { ok: true, config: { path: "pkg-map.json" } });
      writeFileSync(join(dir, "diffci.json"), JSON.stringify({ e2eCoverageMap: { path: "e2e-map.json", maxAgeDays: 7 } }));
      assert.deepEqual(readE2eCoverageMapConfig(dir), { ok: true, config: { path: "e2e-map.json", maxAgeDays: 7 } });
      writeFileSync(join(dir, "diffci.json"), JSON.stringify({ e2eCoverageMap: { path: "e2e-map.json", maxAgeCommits: -1 } }));
      assert.equal(readE2eCoverageMapConfig(dir)?.ok, false);
      assert.deepEqual(loadE2eCoverageMap(dir, { path: "e2e-map.json" }), { ok: false, reason: "the map file e2e-map.json does not exist" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("answers ancestry, distance and age from git, and unknown for a missing commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "diffci-e2e-map-git-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    try {
      git("init", "--quiet"); git("config", "user.name", "Core Test"); git("config", "user.email", "test@example.invalid"); git("config", "commit.gpgsign", "false");
      const commit = (name: string, date: string) => {
        writeFileSync(join(dir, name), name);
        git("add", ".");
        execFileSync("git", ["commit", "--quiet", "-m", name], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
        return git("rev-parse", "HEAD");
      };
      const first = commit("a", "2026-12-01T00:00:00Z");
      const second = commit("b", "2026-12-03T00:00:00Z");
      git("checkout", "--quiet", "-b", "side", first);
      const side = commit("c", "2026-12-04T00:00:00Z");
      const probe = gitAncestryProbe(dir);
      assert.equal(probe.isAncestor(first, second), true);
      assert.equal(probe.isAncestor(side, second), false);
      assert.equal(probe.isAncestor("0".repeat(40), second), undefined);
      assert.equal(probe.commitsBetween(first, second), 1);
      assert.equal((probe.commitTime(second) ?? 0) - (probe.commitTime(first) ?? 0), 2 * DAY);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
