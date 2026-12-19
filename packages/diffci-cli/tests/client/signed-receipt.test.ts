import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import {
  canonicalJson, loadReceiptRef, parseStatement, receiptStatement, signReport, signStatement, sshKeygenAvailable, statementExpired,
  storeReceiptRef, verifyStatementSignature, type ReceiptStatement,
} from "../../src/client/signed-receipt.js";
import type { VerificationReport } from "../../src/client/verify.js";

const TREE = "a".repeat(40);
const BASE = "b".repeat(40);
const NOW = new Date("2026-12-19T10:00:00.000Z");

function report(extra: Record<string, unknown> = {}): VerificationReport {
  return {
    schema: "diffci.verification.v1", schema_version: "1", produced_at: "2026-12-19T09:59:00.000Z", diffci_version: "0.3.103",
    scope: "commit-range", verification: "passed", safe_to_continue: true, reason: "", changed_files: 1, tests_available: 10, tests_selected: 2,
    selection: "selected", selected_tests: ["tests/b.test.ts", "tests/a.test.ts"], command: "node --test tests/a.test.ts tests/b.test.ts",
    commit_range: { base_sha: BASE, head_sha: "c".repeat(40), source: "explicit-flags" },
    snapshot: { base_sha: BASE, before_tree_sha: TREE, after_tree_sha: TREE, unchanged: true },
    analysis: { status: "OBSERVED", fallback_reasons: [] }, required_actions: [],
    ...extra,
  } as unknown as VerificationReport;
}

function statement(): ReceiptStatement {
  const made = receiptStatement(report(), { nodeVersion: "24.16.0", platform: "win32", now: NOW, fullCommand: "npm test" });
  assert.ok(made.ok);
  return made.statement;
}

describe("receipt statements", () => {
  test("bind the tree, base, passed tests, commands, versions and times", () => {
    const s = statement();
    assert.equal(s.tree_sha, TREE);
    assert.equal(s.base_sha, BASE);
    assert.deepEqual(s.tests_passed, ["tests/a.test.ts", "tests/b.test.ts"]);
    assert.equal(s.command, "node --test tests/a.test.ts tests/b.test.ts");
    assert.equal(s.full_command, "npm test");
    assert.equal(s.node_version, "24.16.0");
    assert.equal(s.node_major, 24);
    assert.equal(s.diffci_version, "0.3.103");
    assert.equal(s.produced_at, "2026-12-19T09:59:00.000Z");
    assert.equal(s.expires_at, "2026-12-20T10:00:00.000Z");
  });

  test("a full run binds the files its runner reported as passed, plus tests outside the suite", () => {
    const made = receiptStatement(report({
      selection: "full", selected_tests: undefined, command: "npm test", outside_suite_tests: ["packages/x/y.test.ts"],
      execution: { testResults: [{ file: "tests\\a.test.ts", status: "passed" }, { file: "./tests/c.test.ts", status: "passed" }] },
    }), { now: NOW });
    assert.ok(made.ok);
    assert.deepEqual(made.statement.tests_passed, ["packages/x/y.test.ts", "tests/a.test.ts", "tests/c.test.ts"]);
  });

  test("only a passing, unchanged, unsharded run that ran tests can be signed", () => {
    assert.equal(receiptStatement(report({ verification: "failed", safe_to_continue: false })).ok, false);
    assert.equal(receiptStatement(report({ selection: "none" })).ok, false);
    assert.equal(receiptStatement(report({ shard: { index: 1, total: 2, timings: "equal" } })).ok, false);
    assert.equal(receiptStatement(report({ snapshot: { base_sha: BASE, before_tree_sha: TREE, after_tree_sha: TREE, unchanged: false } })).ok, false);
  });

  test("canonical JSON sorts keys at every level, and a non-canonical receipt is refused", () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [2, { f: 1, e: 0 }], c: "x" } }), '{"a":{"c":"x","d":[2,{"e":0,"f":1}]},"b":1}');
    const canonical = canonicalJson(statement());
    assert.ok(parseStatement(canonical).ok);
    const pretty = JSON.stringify(JSON.parse(canonical), null, 2);
    assert.deepEqual(parseStatement(pretty), { ok: false, reason: "the receipt is not in canonical form" });
    assert.equal(parseStatement(canonicalJson({ ...statement(), tests_passed: "tests/a.test.ts" })).ok, false);
  });

  test("expiry", () => {
    const s = statement();
    assert.equal(statementExpired(s, NOW), false);
    assert.equal(statementExpired(s, new Date("2026-12-20T10:00:00.000Z")), true);
  });
});

const available = sshKeygenAvailable();
const skip = available ? false : "ssh-keygen with -Y (OpenSSH 8.1+) is not available";

describe("SSH-signed receipts", { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-signed-receipt-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const keys: Record<string, { path: string; publicKey: string }> = {};
  function key(name: string) {
    if (!keys[name]) {
      const path = join(dir, name);
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", path], { stdio: "ignore", windowsHide: true });
      keys[name] = { path, publicKey: readFileSync(`${path}.pub`, "utf8").trim().split(/\s+/).slice(0, 2).join(" ") };
    }
    return keys[name]!;
  }
  const allowed = (name: string, principal = `${name}@example.com`) => `${principal} namespaces="diffci-receipt" ${key(name).publicKey}\n`;

  test("a signed receipt verifies against an allowed-signers file and names the signer", () => {
    const canonical = canonicalJson(statement());
    const signed = signStatement(canonical, key("alice").path);
    assert.ok(signed.ok, signed.ok ? "" : signed.reason);
    assert.deepEqual(verifyStatementSignature(canonical, signed.signature, allowed("alice")), { ok: true, principal: "alice@example.com" });
  });

  test("tampering with any bound field fails verification", () => {
    const original = statement();
    const canonical = canonicalJson(original);
    const signed = signStatement(canonical, key("alice").path);
    assert.ok(signed.ok);
    const tampered: Record<string, unknown> = {
      tree_sha: "f".repeat(40), base_sha: "e".repeat(40), head_sha: "d".repeat(40), scope: "working-tree", selection: "full",
      tests_passed: [...original.tests_passed, "tests/not-run.test.ts"], command: "node --test tests/other.test.ts", full_command: "npm run test:all",
      node_version: "22.11.0", node_major: 22, platform: "linux", diffci_version: "0.3.1", produced_at: "2026-12-19T11:00:00.000Z",
      expires_at: "2027-12-19T10:00:00.000Z", schema: "diffci.signed-receipt.v1",
    };
    for (const field of Object.keys(original) as Array<keyof ReceiptStatement>) {
      if (field === "schema") continue;
      assert.ok(field in tampered, `test covers ${field}`);
      const edited = canonicalJson({ ...original, [field]: tampered[field] });
      assert.notEqual(edited, canonical, field);
      const check = verifyStatementSignature(edited, signed.signature, allowed("alice"));
      assert.equal(check.ok, false, `tampering with ${field} must fail`);
    }
    // Dropping the expiry or adding a field fails too.
    const { expires_at: _dropped, ...withoutExpiry } = original;
    assert.equal(verifyStatementSignature(canonicalJson(withoutExpiry), signed.signature, allowed("alice")).ok, false);
    assert.equal(verifyStatementSignature(canonicalJson({ ...original, extra: 1 }), signed.signature, allowed("alice")).ok, false);
  });

  test("a receipt signed with a key that is not allowed is refused as an unknown signer", () => {
    const canonical = canonicalJson(statement());
    const signed = signStatement(canonical, key("mallory").path);
    assert.ok(signed.ok);
    const check = verifyStatementSignature(canonical, signed.signature, allowed("alice"));
    assert.equal(check.ok, false);
    assert.match(check.ok ? "" : check.reason, /unknown signer/);
  });

  test("a signature over another namespace, a missing signature and an empty signer list are refused", () => {
    const canonical = canonicalJson(statement());
    const other = execFileSync("ssh-keygen", ["-Y", "sign", "-f", key("alice").path, "-n", "git"], { input: canonical, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    assert.equal(verifyStatementSignature(canonical, other, allowed("alice")).ok, false);
    assert.equal(verifyStatementSignature(canonical, "", allowed("alice")).ok, false);
    const signed = signStatement(canonical, key("alice").path);
    assert.ok(signed.ok);
    assert.equal(verifyStatementSignature(canonical, signed.signature, "").ok, false);
  });

  test("a missing key cannot sign", () => {
    const signed = signStatement(canonicalJson(statement()), join(dir, "no-such-key"));
    assert.equal(signed.ok, false);
  });

  test("the receipt travels as refs/diffci/receipts/<tree> and verifies after a push and fetch", () => {
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
    const remote = join(dir, "remote.git");
    const work = join(dir, "work");
    const clone = join(dir, "clone");
    git(dir, "init", "-q", "--bare", remote);
    git(dir, "init", "-q", work);
    git(work, "config", "user.email", "t@example.com");
    git(work, "config", "user.name", "T");
    git(work, "config", "core.autocrlf", "false");
    writeFileSync(join(work, "a.txt"), "a\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "a");
    const base = git(work, "rev-parse", "HEAD");
    writeFileSync(join(work, "b.txt"), "b\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "b");
    const head = git(work, "rev-parse", "HEAD");
    const tree = git(work, "rev-parse", "HEAD^{tree}");
    git(work, "remote", "add", "origin", remote);
    const signed = signReport({
      repoPath: work, keyPath: key("alice").path, remote: "origin", now: NOW,
      report: report({ commit_range: { base_sha: base, head_sha: head, source: "explicit-flags" }, snapshot: { base_sha: base, before_tree_sha: tree, after_tree_sha: tree, unchanged: true } }),
    });
    assert.equal(signed.status, "signed", signed.reason);
    assert.equal(signed.ref, `refs/diffci/receipts/${tree}`);
    assert.equal(signed.pushed_to, "origin");
    git(work, "push", "-q", "--no-verify", "origin", "HEAD:refs/heads/main");
    git(dir, "clone", "-q", remote, clone);
    const loaded = loadReceiptRef(clone, tree, "origin");
    assert.ok(loaded.ok, loaded.ok ? "" : loaded.reason);
    const parsed = parseStatement(loaded.canonical);
    assert.ok(parsed.ok);
    assert.equal(parsed.statement.tree_sha, tree);
    assert.deepEqual(verifyStatementSignature(loaded.canonical, loaded.signature, allowed("alice")), { ok: true, principal: "alice@example.com" });
    assert.equal(loadReceiptRef(clone, "0".repeat(40), "origin").ok, false);
    // Stored again (a later pass of the same tree) it replaces the ref.
    const again = storeReceiptRef(work, parsed.statement, loaded.canonical, loaded.signature);
    assert.equal(again, `refs/diffci/receipts/${tree}`);
  });
});
