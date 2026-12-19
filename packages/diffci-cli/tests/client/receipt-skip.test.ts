import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";

import { inferFullCommand } from "../../src/client/full-command.js";
import { formatReceiptSkipSummary, runReceiptSkip, testsFromObservation, type ReceiptSkipReport } from "../../src/client/receipt-skip.js";
import { canonicalJson, pushReceiptRef, signStatement, sshKeygenAvailable, storeReceiptRef, type ReceiptStatement } from "../../src/client/signed-receipt.js";

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_VERSION = (JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8")) as { version: string }).version;
const TESTS = ["tests/a.test.js", "tests/b.test.js", "tests/c.test.js", "tests/d.test.js"];
const NOW = new Date();

describe("receipt skipping in CI (fixture repository)", { skip: sshKeygenAvailable() ? false : "ssh-keygen with -Y (OpenSSH 8.1+) is not available" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-receipt-skip-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = join(dir, "remote.git");
  const work = join(dir, "work");
  const ci = join(dir, "ci");
  const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const key = (name: string) => {
    const path = join(dir, name);
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", path], { stdio: "ignore", windowsHide: true });
    return { path, publicKey: readFileSync(`${path}.pub`, "utf8").trim().split(/\s+/).slice(0, 2).join(" ") };
  };
  const alice = key("alice");
  const mallory = key("mallory");
  const write = (path: string, text: string) => { mkdirSync(dirname(join(work, path)), { recursive: true }); writeFileSync(join(work, path), text); };
  const commit = (message: string) => { run(work, "add", "-A"); run(work, "commit", "-q", "-m", message); return run(work, "rev-parse", "HEAD"); };

  run(dir, "init", "-q", "--bare", remote);
  run(dir, "init", "-q", work);
  run(work, "config", "user.email", "t@example.com");
  run(work, "config", "user.name", "T");
  run(work, "config", "core.autocrlf", "false");
  write("package.json", JSON.stringify({ name: "fixture", version: "1.0.0", scripts: { test: "node --test tests/" } }));
  write("package-lock.json", JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: {} }));
  for (const test of TESTS) write(test, "import { test } from \"node:test\";\ntest(\"ok\", () => {});\n");
  write("src/index.js", "export const one = 1;\n");
  const noPolicy = commit("no policy yet");
  write("diffci.json", JSON.stringify({ alwaysRunTests: ["tests/d.test.js"], receipts: { signers: [{ principal: "alice@example.com", key: alice.publicKey }], maxAgeHours: 24, skippable: ["tests/**"] } }));
  const base = commit("trust alice");
  // The pushed change also edits the policy: it adds its own key and allows everything. That must gain nothing.
  write("src/index.js", "export const one = 1 + 0;\n");
  write("diffci.json", JSON.stringify({ receipts: { signers: [{ principal: "alice@example.com", key: alice.publicKey }, { principal: "mallory@example.com", key: mallory.publicKey }], maxAgeHours: 720, skippable: ["**"] } }));
  const head = commit("change and widen trust");
  const tree = run(work, "rev-parse", "HEAD^{tree}");
  write("package-lock.json", JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { dependencies: { x: "1" } } } }));
  const lockHead = commit("change the lockfile");
  const lockTree = run(work, "rev-parse", "HEAD^{tree}");
  run(work, "remote", "add", "origin", remote);
  run(work, "push", "-q", "--no-verify", "origin", `${lockHead}:refs/heads/main`);
  run(dir, "clone", "-q", remote, ci);
  run(ci, "config", "core.autocrlf", "false");
  run(ci, "checkout", "-q", "--detach", head);
  const fullCommand = inferFullCommand(ci).command;
  assert.ok(fullCommand, "the fixture has a full test command");

  function statement(extra: Partial<ReceiptStatement> = {}): ReceiptStatement {
    const node = process.versions.node;
    return {
      schema: "diffci.signed-receipt.v1", tree_sha: tree, base_sha: base, head_sha: head, scope: "commit-range", selection: "selected",
      tests_passed: ["tests/a.test.js", "tests/b.test.js", "tests/d.test.js"], command: "node --test tests/a.test.js tests/b.test.js tests/d.test.js",
      full_command: fullCommand!, node_version: node, node_major: Number(node.split(".")[0]), platform: process.platform, diffci_version: CLI_VERSION,
      produced_at: new Date(NOW.getTime() - 60_000).toISOString(), expires_at: new Date(NOW.getTime() + 3_600_000).toISOString(),
      ...extra,
    };
  }
  function signed(s: ReceiptStatement, by = alice) {
    const canonical = canonicalJson(s);
    const signature = signStatement(canonical, by.path);
    assert.ok(signature.ok);
    return { canonical, signature: signature.signature };
  }
  /** A receipt as the files `--receipt <file>` reads. */
  let files = 0;
  function receiptFile(text: string, signature: string): string {
    const path = join(dir, `receipt-${files++}.json`);
    writeFileSync(path, text);
    writeFileSync(`${path}.sig`, signature);
    return path;
  }
  const decide = (extra: Partial<Parameters<typeof runReceiptSkip>[0]> = {}) => runReceiptSkip({
    repoPath: ci, enabled: true, tests: TESTS, base, policyEnforce: false, diffciVersion: CLI_VERSION, remote: "origin", now: NOW, ...extra,
  });
  const lines = (report: ReceiptSkipReport) => report.decisions.map((d) => `${d.action} ${d.test}`);
  function assertAllRun(report: ReceiptSkipReport, reason: RegExp) {
    assert.deepEqual(report.skipped, []);
    assert.deepEqual(report.tests_to_run, TESTS);
    assert.match(report.refusal ?? "", reason);
    for (const decision of report.decisions) assert.match(decision.reason, reason);
    assert.equal(report.reused_from, undefined);
    const summary = formatReceiptSkipSummary(report);
    for (const testPath of TESTS) assert.ok(summary.includes(`RUN ${testPath} (`), `the summary lists ${testPath}`);
  }

  // The verified push: alice's receipt for the head tree goes out as refs/diffci/receipts/<tree>.
  const good = signed(statement());
  storeReceiptRef(work, statement(), good.canonical, good.signature);
  assert.deepEqual(pushReceiptRef(work, "origin", `refs/diffci/receipts/${tree}`), { ok: true });

  test("a verified push skips exactly the receipted tests, and records reused_from", () => {
    const report = decide();
    assert.equal(report.refusal, undefined);
    assert.deepEqual(lines(report), ["SKIP tests/a.test.js", "SKIP tests/b.test.js", "RUN tests/c.test.js", "RUN tests/d.test.js"]);
    assert.deepEqual(report.skipped, ["tests/a.test.js", "tests/b.test.js"]);
    assert.deepEqual(report.tests_to_run, ["tests/c.test.js", "tests/d.test.js"]);
    assert.match(report.decisions[0]!.reason, new RegExp(`receipt by alice@example.com, tree ${tree.slice(0, 12)}`));
    assert.equal(report.decisions[2]!.reason, "not in the receipt");
    assert.equal(report.decisions[3]!.reason, "always-run policy (ALWAYS_RUN_POLICY)");
    assert.equal(report.reused_from?.signer, "alice@example.com");
    assert.equal(report.reused_from?.tree_sha, tree);
    const summary = formatReceiptSkipSummary(report);
    assert.match(summary, /SKIP tests\/a\.test\.js \(receipt by alice@example\.com/);
    assert.match(summary, /RUN tests\/c\.test\.js \(not in the receipt\)/);
  });

  test("an always-run test named by the observation also runs", () => {
    const report = decide({ extraAlwaysRun: ["tests/a.test.js"] });
    assert.deepEqual(report.skipped, ["tests/b.test.js"]);
  });

  test("the flag is off by default: everything runs, with a reason per test", () => {
    assertAllRun(decide({ enabled: false }), /receipt skipping is off/);
  });

  test("--policy enforce runs everything", () => {
    assertAllRun(decide({ policyEnforce: true }), /--policy enforce/);
  });

  test("a different DiffCI version runs everything", () => {
    assertAllRun(decide({ diffciVersion: "0.0.1" }), /made with DiffCI .*, CI runs 0\.0\.1/);
  });

  test("a CI leg on another Node major runs everything", () => {
    assertAllRun(decide({ nodeVersion: "18.20.0" }), /this CI leg runs Node 18/);
  });

  test("a receipt for another tree runs everything", () => {
    const other = statement({ tree_sha: "1".repeat(40) });
    const s = signed(other);
    assertAllRun(decide({ receiptFile: receiptFile(s.canonical, s.signature) }), /the receipt is for tree 111111111111/);
  });

  test("a different full test command runs everything", () => {
    const s = signed(statement({ full_command: "npm run test:all" }));
    assertAllRun(decide({ receiptFile: receiptFile(s.canonical, s.signature) }), /test command .* differs/);
  });

  test("a key the base does not trust (the one the pushed change added) runs everything", () => {
    const s = signed(statement(), mallory);
    assertAllRun(decide({ receiptFile: receiptFile(s.canonical, s.signature) }), /unknown signer/);
  });

  test("a tampered receipt runs everything", () => {
    const tampered = good.canonical.replace("tests/b.test.js", "tests/c.test.js");
    assertAllRun(decide({ receiptFile: receiptFile(tampered, good.signature) }), /signature does not match/);
  });

  test("an expired receipt runs everything", () => {
    assertAllRun(decide({ now: new Date(NOW.getTime() + 2 * 3_600_000) }), /expired at/);
  });

  test("an unreadable or missing receipt runs everything", () => {
    assertAllRun(decide({ receiptFile: receiptFile("not json", good.signature) }), /unreadable receipt/);
    assertAllRun(decide({ receiptFile: join(dir, "no-such-receipt.json") }), /no receipt at/);
    const unsigned = receiptFile(good.canonical, "");
    assertAllRun(decide({ receiptFile: unsigned }), /no SSH signature/);
  });

  test("a tree with no receipt on the remote runs everything", () => {
    run(ci, "checkout", "-q", "--detach", noPolicy);
    try {
      assertAllRun(decide({ base: noPolicy }), /no receipt for tree/);
    } finally {
      run(ci, "checkout", "-q", "--detach", head);
    }
  });

  test("a base without a receipts policy runs everything", () => {
    assertAllRun(decide({ base: noPolicy }), /no diffci.json on the base commit/);
  });

  test("a lockfile change in the range runs everything, even with a valid receipt for the tree", () => {
    const s = statement({ tree_sha: lockTree, head_sha: lockHead });
    const lockReceipt = signed(s);
    storeReceiptRef(work, s, lockReceipt.canonical, lockReceipt.signature);
    assert.deepEqual(pushReceiptRef(work, "origin", `refs/diffci/receipts/${lockTree}`), { ok: true });
    run(ci, "checkout", "-q", "--detach", lockHead);
    try {
      assertAllRun(decide(), /the range changes package-lock\.json/);
    } finally {
      run(ci, "checkout", "-q", "--detach", head);
    }
  });

  test("uncommitted changes in the checkout run everything", () => {
    writeFileSync(join(ci, "src", "index.js"), "export const one = 2;\n");
    try {
      assertAllRun(decide(), /uncommitted changes/);
    } finally {
      run(ci, "checkout", "-q", "--", "src/index.js");
    }
  });

  test("a full-suite CI run lists the full suite, with its reason", () => {
    const report = decide({ fullSuiteReason: "Unknown changed file: x", tests: [] });
    assert.deepEqual(report.skipped, []);
    assert.match(formatReceiptSkipSummary(report), /RUN full suite \(Unknown changed file: x\)/);
  });

  test("the CLI command writes outputs and the summary, also when it skips nothing", () => {
    const outputs = join(dir, "github-output");
    const summary = join(dir, "step-summary");
    const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", join(PACKAGE, "src", "client", "cli.ts"), "receipt-skip", "--repo", ci, ...args], {
      cwd: PACKAGE, encoding: "utf8", windowsHide: true, timeout: 120_000,
      env: { ...process.env, GITHUB_OUTPUT: outputs, GITHUB_STEP_SUMMARY: summary, DO_NOT_TRACK: "1", DIFFCI_RECEIPT_SKIP: "", CI: "" },
    });
    writeFileSync(outputs, "");
    writeFileSync(summary, "");
    const off = cli("--tests", JSON.stringify(TESTS), "--base", base);
    assert.equal(off.status, 0, off.stderr);
    assert.match(readFileSync(outputs, "utf8"), /tests-to-run=\["tests\/a\.test\.js","tests\/b\.test\.js","tests\/c\.test\.js","tests\/d\.test\.js"\]\nskipped-count=0\nreceipt-status=off/);
    assert.match(readFileSync(summary, "utf8"), /RUN tests\/a\.test\.js \(receipt skipping is off/);

    writeFileSync(outputs, "");
    const on = cli("--tests", JSON.stringify(TESTS), "--base", base, "--experimental-receipt-skip", "--json");
    assert.equal(on.status, 0, on.stderr);
    const report = JSON.parse(on.stdout) as ReceiptSkipReport;
    assert.deepEqual(report.skipped, ["tests/a.test.js", "tests/b.test.js"], report.refusal);
    assert.match(readFileSync(outputs, "utf8"), /tests-to-run=\["tests\/c\.test\.js","tests\/d\.test\.js"\]\nskipped-count=2\nreceipt-status=applied/);

    const bad = cli("--tests", "tests/a.test.js");
    assert.equal(bad.status, 2);
  });
});

test("an observation report gives the narrowed tests, its always-run tests and the base, or the full-suite reason", () => {
  const observed = {
    status: "OBSERVED", commitRange: { baseSha: "b".repeat(40) },
    result: { mode: "SELECTIVE", selectedTests: ["tests/a.test.ts", "tests/d.test.ts"], selectionReasons: { "tests/d.test.ts": { reason: "ALWAYS_RUN_POLICY" }, "tests/a.test.ts": { reason: "DEPENDENCY" } } },
  };
  assert.deepEqual(testsFromObservation(observed), { tests: ["tests/a.test.ts", "tests/d.test.ts"], alwaysRun: ["tests/d.test.ts"], base: "b".repeat(40) });
  assert.deepEqual(testsFromObservation({ ...observed, result: { mode: "FULL", fallbackReasons: ["Unknown changed file: x"] } }), { fullSuiteReason: "Unknown changed file: x", base: "b".repeat(40) });
  assert.deepEqual(testsFromObservation({ ...observed, payload: { pathRedaction: { algorithm: "sha256" } } }).hasOwnProperty("fullSuiteReason"), true);
  assert.deepEqual(testsFromObservation(undefined), { fullSuiteReason: "DiffCI could not narrow this change" });
});
