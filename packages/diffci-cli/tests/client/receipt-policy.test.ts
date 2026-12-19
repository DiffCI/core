import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { allowedSignersFile, inSkippableScope, parseReceiptPolicy, readBaseReceiptPolicy, trustReceipt } from "../../src/client/receipt-policy.js";
import { canonicalJson, signStatement, sshKeygenAvailable, type ReceiptStatement } from "../../src/client/signed-receipt.js";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEbSu0ODY1ZDhjNmQ0ZTg1NjRkMzA4NTYyZTE3ZmM1N2E";

function policyText(receipts: unknown): string {
  return JSON.stringify({ inputs: [], receipts });
}

describe("receipts policy parsing", () => {
  test("a complete policy", () => {
    const parsed = parseReceiptPolicy(policyText({ signers: [{ principal: "alice@example.com", key: `${KEY} alice-laptop` }], maxAgeHours: 12, skippable: ["tests/**"], sameOs: true }));
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.policy, { signers: [{ principal: "alice@example.com", key: KEY }], maxAgeMs: 12 * 3_600_000, skippable: ["tests/**"], sameOs: true });
    assert.equal(allowedSignersFile(parsed.policy), `alice@example.com namespaces="diffci-receipt" ${KEY}\n`);
    assert.equal(inSkippableScope("tests/a/b.test.ts", parsed.policy), true);
    assert.equal(inSkippableScope("packages/x/a.test.ts", parsed.policy), false);
  });

  test("maxAgeHours defaults to 24 and sameOs to false", () => {
    const parsed = parseReceiptPolicy(policyText({ signers: [{ principal: "a", key: KEY }], skippable: ["tests/**"] }));
    assert.ok(parsed.ok);
    assert.equal(parsed.policy.maxAgeMs, 24 * 3_600_000);
    assert.equal(parsed.policy.sameOs, false);
  });

  test("every gap or invalid value means nothing is trusted, with a reason", () => {
    const signer = { principal: "a@example.com", key: KEY };
    const cases: Array<[string, RegExp]> = [
      ["{not json", /not valid JSON/],
      [JSON.stringify({ inputs: [] }), /no receipts policy/],
      [policyText([]), /not an object/],
      [policyText({ skippable: ["tests/**"] }), /names no signers/],
      [policyText({ signers: [], skippable: ["tests/**"] }), /names no signers/],
      [policyText({ signers: [{ principal: "a b", key: KEY }], skippable: ["tests/**"] }), /invalid principal/],
      [policyText({ signers: [{ principal: "a", key: 'cert-authority ssh-ed25519 AAAA' }], skippable: ["tests/**"] }), /invalid SSH public key/],
      [policyText({ signers: [{ principal: "a", key: "ssh-ed25519 AAAA\nmallory ssh-ed25519 BBBB" }], skippable: ["tests/**"] }), /invalid SSH public key|invalid principal/],
      [policyText({ signers: [signer], maxAgeHours: 0, skippable: ["tests/**"] }), /maxAgeHours/],
      [policyText({ signers: [signer], maxAgeHours: 10_000, skippable: ["tests/**"] }), /maxAgeHours/],
      [policyText({ signers: [signer] }), /no skippable/],
      [policyText({ signers: [signer], skippable: [] }), /no skippable/],
      [policyText({ signers: [signer], skippable: ["tests/**"], sameOs: "yes" }), /sameOs/],
    ];
    for (const [text, reason] of cases) {
      const parsed = parseReceiptPolicy(text);
      assert.equal(parsed.ok, false, text);
      assert.match(parsed.ok ? "" : parsed.reason, reason, text);
    }
  });
});

describe("policy from the base commit", { skip: sshKeygenAvailable() ? false : "ssh-keygen with -Y (OpenSSH 8.1+) is not available" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-receipt-policy-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const key = (name: string) => {
    const path = join(dir, name);
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", path], { stdio: "ignore", windowsHide: true });
    return { path, publicKey: readFileSync(`${path}.pub`, "utf8").trim().split(/\s+/).slice(0, 2).join(" ") };
  };
  const alice = key("alice");
  const mallory = key("mallory");
  const now = new Date("2026-12-19T10:00:00.000Z");

  execFileSync("git", ["init", "-q", repo], { windowsHide: true });
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-q", "-m", "no policy");
  const noPolicy = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "diffci.json"), policyText({ signers: [{ principal: "alice@example.com", key: alice.publicKey }], maxAgeHours: 24, skippable: ["tests/a*.test.ts"] }));
  git("add", ".");
  git("commit", "-q", "-m", "trust alice");
  const base = git("rev-parse", "HEAD");
  // The pull request's own commit trusts its author's key, everything, for a month.
  writeFileSync(join(repo, "diffci.json"), policyText({ signers: [{ principal: "alice@example.com", key: alice.publicKey }, { principal: "mallory@example.com", key: mallory.publicKey }], maxAgeHours: 720, skippable: ["**"] }));
  git("add", ".");
  git("commit", "-q", "-m", "PR: trust mallory too");
  const head = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  // And the working tree goes further still; it must not matter either.
  writeFileSync(join(repo, "diffci.json"), "{ not even json");

  function signed(name: "alice" | "mallory", producedAt = "2026-12-19T09:00:00.000Z", expiresAt = "2026-12-20T09:00:00.000Z") {
    const statement: ReceiptStatement = {
      schema: "diffci.signed-receipt.v1", tree_sha: tree, base_sha: base, head_sha: head, scope: "commit-range", selection: "selected",
      tests_passed: ["tests/a.test.ts", "tests/b.test.ts"], command: "node --test tests/a.test.ts tests/b.test.ts", node_version: "24.16.0",
      node_major: 24, platform: "linux", diffci_version: "0.3.103", produced_at: producedAt, expires_at: expiresAt,
    };
    const canonical = canonicalJson(statement);
    const signature = signStatement(canonical, (name === "alice" ? alice : mallory).path);
    assert.ok(signature.ok);
    return { canonical, signature: signature.signature };
  }

  test("signers, scope and age come from the base commit, not the head or the working tree", () => {
    const fromBase = readBaseReceiptPolicy(repo, base);
    assert.ok(fromBase.ok, fromBase.ok ? "" : fromBase.reason);
    assert.deepEqual(fromBase.policy.signers.map((s) => s.principal), ["alice@example.com"]);
    assert.equal(fromBase.policy.maxAgeMs, 24 * 3_600_000);
    assert.equal(inSkippableScope("tests/b.test.ts", fromBase.policy), false);
    assert.equal(inSkippableScope("tests/a.test.ts", fromBase.policy), true);
  });

  test("a pull request head that edits the signers or the policy gains nothing from it", () => {
    // A receipt signed with the key the head added.
    const byMallory = signed("mallory");
    const refused = trustReceipt({ repoPath: repo, base, ...byMallory, now });
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.reason, /unknown signer/);
    // The same receipt would have been trusted had the head's policy been read: the test above is not vacuous.
    assert.equal(trustReceipt({ repoPath: repo, base: head, ...byMallory, now }).ok, true);

    // A two-day-old receipt by a trusted signer: the head allows 720 h, the base 24 h.
    const old = signed("alice", "2026-12-17T09:00:00.000Z", "2027-01-10T09:00:00.000Z");
    const tooOld = trustReceipt({ repoPath: repo, base, ...old, now });
    assert.equal(tooOld.ok, false);
    assert.match(tooOld.ok ? "" : tooOld.reason, /older than the base policy's maximum age \(24 h\)/);
    assert.equal(trustReceipt({ repoPath: repo, base: head, ...old, now }).ok, true);

    // The head widened skippable to everything; the base still allows only tests/a*.
    const trusted = trustReceipt({ repoPath: repo, base, ...signed("alice"), now });
    assert.ok(trusted.ok, trusted.ok ? "" : trusted.reason);
    assert.equal(trusted.principal, "alice@example.com");
    assert.deepEqual(trusted.statement.tests_passed.filter((t) => inSkippableScope(t, trusted.policy)), ["tests/a.test.ts"]);
  });

  test("a base without diffci.json, or one CI does not have, trusts nothing", () => {
    const none = trustReceipt({ repoPath: repo, base: noPolicy, ...signed("alice"), now });
    assert.equal(none.ok, false);
    assert.match(none.ok ? "" : none.reason, /no diffci.json on the base commit/);
    const missing = readBaseReceiptPolicy(repo, "f".repeat(40));
    assert.equal(missing.ok, false);
    assert.match(missing.ok ? "" : missing.reason, /not in this checkout/);
  });

  test("expired, future-dated and unreadable receipts are refused with a reason", () => {
    const expired = trustReceipt({ repoPath: repo, base, ...signed("alice", "2026-12-19T08:00:00.000Z", "2026-12-19T09:00:00.000Z"), now });
    assert.match(expired.ok ? "" : expired.reason, /expired at 2026-12-19T09:00:00.000Z/);
    const future = trustReceipt({ repoPath: repo, base, ...signed("alice", "2026-12-19T12:00:00.000Z"), now });
    assert.match(future.ok ? "" : future.reason, /in the future/);
    const good = signed("alice");
    const unreadable = trustReceipt({ repoPath: repo, base, canonical: `${good.canonical} `, signature: good.signature, now });
    assert.match(unreadable.ok ? "" : unreadable.reason, /unreadable receipt/);
    const tampered = trustReceipt({ repoPath: repo, base, canonical: good.canonical.replace("tests/b.test.ts", "tests/c.test.ts"), signature: good.signature, now });
    assert.match(tampered.ok ? "" : tampered.reason, /signature does not match/);
  });
});
