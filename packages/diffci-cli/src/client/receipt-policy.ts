import { execFileSync } from "node:child_process";

import { matchesGlob } from "@diffci.com/core/repo/test-discovery";

import { parseStatement, RECEIPT_NAMESPACE, statementExpired, verifyStatementSignature, type ReceiptStatement } from "./signed-receipt.js";

/**
 * Receipt trust from the base commit (#472, EXPERIMENTAL; docs/receipt.md).
 *
 * WHY. If CI read the accepted signers and the policy from the checkout it is testing, a pull request could add
 * its own key or widen what may be skipped, and trust itself.
 *
 * WHAT. The policy is the `receipts` key of `diffci.json`, read ONLY as `git show <base>:diffci.json`: the base
 * commit of the pull request, or the commit the branch pointed at before a push. Never the working tree, never the
 * head. A missing or unreadable file, a missing `receipts` key or an invalid one means nothing is trusted, and every
 * refusal says why.
 *
 *   "receipts": {
 *     "signers": [{ "principal": "maintainer@example.com", "key": "ssh-ed25519 AAAA..." }],
 *     "maxAgeHours": 24,
 *     "skippable": ["tests/**\/*.test.ts"],
 *     "sameOs": false
 *   }
 *
 * `skippable` is required: with no globs nothing may be skipped. `maxAgeHours` defaults to 24 (at most 720).
 * `sameOs` (default false) also requires the receipt's platform to match the CI leg's.
 */

export interface ReceiptSigner { principal: string; key: string }

export interface ReceiptPolicy {
  signers: ReceiptSigner[];
  maxAgeMs: number;
  skippable: string[];
  sameOs: boolean;
}

export type PolicyResult = { ok: true; policy: ReceiptPolicy; baseSha: string } | { ok: false; reason: string };

const DEFAULT_MAX_AGE_HOURS = 24;
const MAX_AGE_HOURS_LIMIT = 720;
/** How far a receipt's produced_at may lie in the future (clock skew between the laptop and the runner). */
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const PRINCIPAL = /^[A-Za-z0-9._@+-]{1,200}$/;
const PUBLIC_KEY = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}$/;

/** Parses the `receipts` key of a diffci.json text. */
export function parseReceiptPolicy(text: string): { ok: true; policy: ReceiptPolicy } | { ok: false; reason: string } {
  let config: unknown;
  try { config = JSON.parse(text); } catch { return { ok: false, reason: "diffci.json on the base commit is not valid JSON, so nothing is trusted" }; }
  const receipts = config && typeof config === "object" && !Array.isArray(config) ? (config as Record<string, unknown>).receipts : undefined;
  if (receipts === undefined) return { ok: false, reason: "diffci.json on the base commit has no receipts policy, so nothing is trusted" };
  if (!receipts || typeof receipts !== "object" || Array.isArray(receipts)) return { ok: false, reason: "the base commit's receipts policy is not an object" };
  const record = receipts as Record<string, unknown>;
  const signers = record.signers;
  if (!Array.isArray(signers) || signers.length === 0) return { ok: false, reason: "the base commit's receipts policy names no signers" };
  const parsedSigners: ReceiptSigner[] = [];
  for (const signer of signers) {
    const s = signer as Record<string, unknown> | null;
    const principal = s && typeof s.principal === "string" ? s.principal : undefined;
    // "type base64 [comment]" on one line; a line break could smuggle a second allowed-signers entry.
    const key = s && typeof s.key === "string" && !/[\r\n]/.test(s.key) ? s.key.trim().split(/\s+/).slice(0, 2).join(" ") : undefined;
    if (!principal || !PRINCIPAL.test(principal)) return { ok: false, reason: "a signer in the base commit's receipts policy has an invalid principal" };
    if (!key || !PUBLIC_KEY.test(key)) return { ok: false, reason: `signer ${principal} in the base commit's receipts policy has an invalid SSH public key` };
    parsedSigners.push({ principal, key });
  }
  const hours = record.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS;
  if (typeof hours !== "number" || !Number.isFinite(hours) || hours <= 0 || hours > MAX_AGE_HOURS_LIMIT) {
    return { ok: false, reason: `the base commit's receipts maxAgeHours must be a number from more than 0 to ${MAX_AGE_HOURS_LIMIT}` };
  }
  const skippable = record.skippable;
  if (!Array.isArray(skippable) || skippable.length === 0 || !skippable.every((glob) => typeof glob === "string" && glob.trim() !== "")) {
    return { ok: false, reason: "the base commit's receipts policy lists no skippable test globs, so nothing may be skipped" };
  }
  if (record.sameOs !== undefined && typeof record.sameOs !== "boolean") return { ok: false, reason: "the base commit's receipts sameOs must be true or false" };
  return { ok: true, policy: { signers: parsedSigners, maxAgeMs: hours * 60 * 60 * 1000, skippable: skippable as string[], sameOs: record.sameOs === true } };
}

/** Reads the policy from `git show <base>:diffci.json`, and only from there. */
export function readBaseReceiptPolicy(repoPath: string, base: string): PolicyResult {
  const run = (args: string[]) => execFileSync("git", args, { cwd: repoPath, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
  let baseSha: string;
  try { baseSha = run(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).trim(); }
  catch { return { ok: false, reason: `the base commit ${base.slice(0, 12)} is not in this checkout, so its receipts policy could not be read` }; }
  let text: string;
  try { text = run(["show", `${baseSha}:diffci.json`]); }
  catch { return { ok: false, reason: `no diffci.json on the base commit ${baseSha.slice(0, 12)}, so nothing is trusted` }; }
  const parsed = parseReceiptPolicy(text);
  return parsed.ok ? { ok: true, policy: parsed.policy, baseSha } : parsed;
}

/** The policy's signers as an OpenSSH allowed-signers file, each limited to the receipt namespace. */
export function allowedSignersFile(policy: ReceiptPolicy): string {
  return policy.signers.map((signer) => `${signer.principal} namespaces="${RECEIPT_NAMESPACE}" ${signer.key}\n`).join("");
}

/** Whether the base policy lets `test` be skipped at all. */
export function inSkippableScope(test: string, policy: ReceiptPolicy): boolean {
  return policy.skippable.some((glob) => matchesGlob(test, glob));
}

export type TrustedReceipt = { ok: true; statement: ReceiptStatement; principal: string; policy: ReceiptPolicy; baseSha: string } | { ok: false; reason: string };

/**
 * A receipt CI may act on: the base policy exists, the bytes are a canonical statement, the signature verifies
 * against the base's signers, and it is neither expired nor older than the base's maxAgeHours.
 */
export function trustReceipt(options: { repoPath: string; base: string; canonical: string; signature: string; now?: Date }): TrustedReceipt {
  const policy = readBaseReceiptPolicy(options.repoPath, options.base);
  if (!policy.ok) return policy;
  return trustReceiptWithPolicy(policy.policy, policy.baseSha, options.canonical, options.signature, options.now);
}

export function trustReceiptWithPolicy(policy: ReceiptPolicy, baseSha: string, canonical: string, signature: string, now: Date = new Date()): TrustedReceipt {
  const parsed = parseStatement(canonical);
  if (!parsed.ok) return { ok: false, reason: `unreadable receipt: ${parsed.reason}` };
  const checked = verifyStatementSignature(canonical, signature, allowedSignersFile(policy));
  if (!checked.ok) return { ok: false, reason: checked.reason };
  const statement = parsed.statement;
  if (statementExpired(statement, now)) return { ok: false, reason: `the receipt expired at ${statement.expires_at}` };
  const produced = Date.parse(statement.produced_at);
  if (produced > now.getTime() + CLOCK_SKEW_MS) return { ok: false, reason: `the receipt's produced_at ${statement.produced_at} is in the future` };
  if (now.getTime() - produced > policy.maxAgeMs) return { ok: false, reason: `the receipt is older than the base policy's maximum age (${policy.maxAgeMs / 3_600_000} h)` };
  return { ok: true, statement, principal: checked.principal, policy, baseSha };
}
