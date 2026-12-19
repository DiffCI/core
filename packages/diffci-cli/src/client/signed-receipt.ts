import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { outcomeLogPath, readOutcomes } from "./outcome-log.js";
import type { VerificationReport } from "./verify.js";

/**
 * Signed receipts (#471, EXPERIMENTAL; docs/receipt.md, docs/design/push-boundary-reuse.md).
 *
 * WHY. A verify receipt is plain JSON: CI cannot tell who produced it or whether it was edited, so it cannot be
 * used to skip anything. The push-boundary study (#470) found that a passing local verify of the exact pushed tree
 * covered 14-29% of Core's CI test time. To let CI reuse that pass, the pass has to be bound to the tree and signed.
 *
 * WHAT. `verify --sign-key <ssh key>` turns a passing receipt into a STATEMENT: the tree, the base, the test ids
 * that ran and passed, the test command and the repository's full test command, the Node and DiffCI versions,
 * produced_at and an expiry. The statement is serialised canonically (sorted keys, no whitespace) and signed with
 * `ssh-keygen -Y sign -n diffci-receipt` (OpenSSH 8.1+, no new dependency). Verification uses `ssh-keygen -Y
 * find-principals` and `-Y verify` against an allowed-signers file. ssh-keygen is always spawned with execFile and
 * an argument array, never through a shell.
 *
 * TRANSPORT. One Git ref per tree, `refs/diffci/receipts/<tree sha>`, naming a commit whose tree holds
 * `receipt.json` (the canonical statement) and `receipt.json.sig`. verify writes the ref locally; with
 * `--push-receipt <remote>`, or from the managed pre-push hook (which exports DIFFCI_PUSH_REMOTE), it pushes that
 * one ref with `git push --no-verify` before the branch itself goes. CI fetches exactly that ref for the tree it
 * checked out. A ref per tree never conflicts with another push, needs no notes merge, and changes no branch.
 *
 * Unsigned receipts are untouched: without --sign-key nothing here runs.
 */

export const RECEIPT_NAMESPACE = "diffci-receipt";
export const SIGNED_RECEIPT_SCHEMA = "diffci.signed-receipt.v1" as const;
export const RECEIPT_REF_PREFIX = "refs/diffci/receipts/";
export const DEFAULT_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

const SHA = /^[0-9a-f]{40}$/;

/** The signed statement. Every field is bound: changing any of them invalidates the signature. */
export interface ReceiptStatement {
  schema: typeof SIGNED_RECEIPT_SCHEMA;
  tree_sha: string;
  base_sha: string;
  head_sha?: string;
  scope: string;
  selection: "selected" | "full";
  /** Test ids (repository-relative files) that ran and passed on this tree, sorted. */
  tests_passed: string[];
  /** The test command as run, and the repository's full test command when DiffCI could infer it. */
  command: string;
  full_command?: string;
  node_version: string;
  node_major: number;
  platform: string;
  diffci_version: string;
  produced_at: string;
  expires_at: string;
  /** Present when this pass reused an earlier pass of the same tree (verify's reused_from). */
  reused_from?: { produced_at: string; selection: string };
}

export type StatementResult = { ok: true; statement: ReceiptStatement } | { ok: false; reason: string };

export interface StatementContext {
  nodeVersion?: string;
  platform?: string;
  now?: Date;
  ttlMs?: number;
  fullCommand?: string;
  /** Per-file results of the pass a reused run points at, for a reused full run (looked up in the outcome log). */
  reusedTestResults?: ReadonlyArray<{ file: string; status: string }>;
}

function normalTest(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** The statement a passing receipt supports, or why it supports none. */
export function receiptStatement(report: VerificationReport, context: StatementContext = {}): StatementResult {
  if (report.verification !== "passed" || !report.safe_to_continue) return { ok: false, reason: `only a passing receipt can be signed (this one is ${report.verification})` };
  if (!report.snapshot.unchanged) return { ok: false, reason: "files changed during the run, so the receipt does not describe one tree" };
  if (report.selection === "none") return { ok: false, reason: "no test ran, so there is nothing to sign" };
  if (report.shard) return { ok: false, reason: "a --shard run covers only part of the selection; sign an unsharded run" };
  const tree = report.snapshot.after_tree_sha ?? report.snapshot.before_tree_sha;
  if (!SHA.test(tree) || tree !== report.snapshot.before_tree_sha) return { ok: false, reason: "the receipt has no single verified tree (was it run with --redact-paths?)" };
  if (!report.diffci_version) return { ok: false, reason: "the receipt does not name its DiffCI version" };
  const command = report.commands?.join(" && ") ?? report.command;
  if (!command) return { ok: false, reason: "the receipt does not name the test command it ran" };
  const tests = new Set<string>();
  if (report.selection === "selected") {
    for (const test of report.selected_tests ?? []) tests.add(normalTest(test));
  } else {
    const results = report.execution?.testResults ?? context.reusedTestResults ?? [];
    for (const result of results) if (result.status === "passed") tests.add(normalTest(result.file));
  }
  for (const test of report.outside_suite_tests ?? []) tests.add(normalTest(test));
  const nodeVersion = context.nodeVersion ?? process.versions.node;
  const now = context.now ?? new Date();
  const ttl = context.ttlMs ?? DEFAULT_RECEIPT_TTL_MS;
  const base = report.commit_range?.base_sha ?? report.snapshot.base_sha;
  return {
    ok: true,
    statement: {
      schema: SIGNED_RECEIPT_SCHEMA,
      tree_sha: tree,
      base_sha: base,
      ...(report.commit_range?.head_sha ? { head_sha: report.commit_range.head_sha } : {}),
      scope: report.scope,
      selection: report.selection,
      tests_passed: [...tests].sort(),
      command,
      ...(context.fullCommand ? { full_command: context.fullCommand } : {}),
      node_version: nodeVersion,
      node_major: Number(nodeVersion.split(".")[0]),
      platform: context.platform ?? process.platform,
      diffci_version: report.diffci_version,
      produced_at: report.produced_at,
      expires_at: new Date(now.getTime() + ttl).toISOString(),
      ...(report.reused_from ? { reused_from: { produced_at: report.reused_from.produced_at, selection: report.reused_from.selection } } : {}),
    },
  };
}

/** The per-file results of the pass a reused report points at, from the local outcome log. */
export function reusedPassResults(repoPath: string, report: VerificationReport): Array<{ file: string; status: string }> | undefined {
  if (!report.reused_from) return undefined;
  const path = outcomeLogPath(repoPath);
  if (!path) return undefined;
  const source = readOutcomes(path).find((record) => record.produced_at === report.reused_from!.produced_at && record.tree_sha === report.snapshot.before_tree_sha);
  return source?.test_results;
}

/** JSON with object keys sorted at every level and no whitespace: the exact bytes that are signed. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Parses signed bytes back into a statement. Bytes that are not exactly the canonical form of what they parse to
 * are refused, so the statement CI acts on is always the one whose bytes were signed.
 */
export function parseStatement(text: string): StatementResult {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { ok: false, reason: "the receipt is not JSON" }; }
  if (canonicalJson(parsed) !== text) return { ok: false, reason: "the receipt is not in canonical form" };
  const s = parsed as Partial<ReceiptStatement>;
  if (!s || typeof s !== "object" || s.schema !== SIGNED_RECEIPT_SCHEMA) return { ok: false, reason: `the receipt is not a ${SIGNED_RECEIPT_SCHEMA} statement` };
  const strings = [s.tree_sha, s.base_sha, s.scope, s.command, s.node_version, s.platform, s.diffci_version, s.produced_at, s.expires_at];
  if (strings.some((v) => typeof v !== "string") || !SHA.test(s.tree_sha!) || !Array.isArray(s.tests_passed) || !s.tests_passed.every((t) => typeof t === "string")
    || (s.selection !== "selected" && s.selection !== "full") || typeof s.node_major !== "number"
    || Number.isNaN(Date.parse(s.produced_at!)) || Number.isNaN(Date.parse(s.expires_at!))) {
    return { ok: false, reason: "the receipt is missing a bound field or has one of the wrong type" };
  }
  return { ok: true, statement: s as ReceiptStatement };
}

/** Whether ssh-keygen can sign here (OpenSSH 8.1+ understands -Y). */
export function sshKeygenAvailable(): boolean {
  try {
    execFileSync("ssh-keygen", ["-Y", "sign"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 10_000 });
    return true;
  } catch (error) {
    const e = error as { code?: string; stderr?: Buffer | string };
    if (e.code === "ENOENT") return false;
    // -Y sign without a key fails with a usage message that names -Y; an OpenSSH without -Y prints a generic usage.
    return /-Y|namespace|sign/i.test(String(e.stderr ?? "")) && !/unknown option|illegal option/i.test(String(e.stderr ?? ""));
  }
}

function keygenError(error: unknown): string {
  const e = error as { code?: string; stderr?: Buffer | string; message?: string };
  if (e.code === "ENOENT") return "ssh-keygen was not found";
  const stderr = String(e.stderr ?? "").trim().split(/\r?\n/).filter((line) => line && !/^Signing data on standard input/.test(line)).pop();
  return stderr || e.message || "ssh-keygen failed";
}

/** Signs the canonical statement with the private key at `keyPath`. Returns the armored SSH signature. */
export function signStatement(canonical: string, keyPath: string): { ok: true; signature: string } | { ok: false; reason: string } {
  try {
    const signature = execFileSync("ssh-keygen", ["-Y", "sign", "-f", keyPath, "-n", RECEIPT_NAMESPACE], {
      input: canonical, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout: 60_000,
    });
    if (!signature.includes("BEGIN SSH SIGNATURE")) return { ok: false, reason: "ssh-keygen returned no signature" };
    return { ok: true, signature };
  } catch (error) {
    return { ok: false, reason: `signing failed: ${keygenError(error)}` };
  }
}

export type SignatureCheck = { ok: true; principal: string } | { ok: false; reason: string };

/**
 * Verifies `signature` over `canonical` against an allowed-signers file's content. The principal comes from the
 * allowed-signers file (`-Y find-principals`), never from the receipt, so a receipt cannot name its own signer.
 */
export function verifyStatementSignature(canonical: string, signature: string, allowedSigners: string): SignatureCheck {
  if (!signature.includes("BEGIN SSH SIGNATURE")) return { ok: false, reason: "the receipt has no SSH signature" };
  if (!allowedSigners.trim()) return { ok: false, reason: "no signer is trusted (the allowed-signers list is empty)" };
  const dir = mkdtempSync(join(tmpdir(), "diffci-receipt-"));
  try {
    const sigPath = join(dir, "receipt.json.sig");
    const allowedPath = join(dir, "allowed_signers");
    writeFileSync(sigPath, signature, "utf8");
    writeFileSync(allowedPath, allowedSigners.endsWith("\n") ? allowedSigners : `${allowedSigners}\n`, "utf8");
    let principal: string;
    try {
      const found = execFileSync("ssh-keygen", ["-Y", "find-principals", "-s", sigPath, "-f", allowedPath, "-n", RECEIPT_NAMESPACE], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 60_000,
      });
      principal = found.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
    } catch (error) {
      const e = error as { code?: string };
      return { ok: false, reason: e.code === "ENOENT" ? "ssh-keygen was not found" : "unknown signer: the signing key is not in the trusted signers" };
    }
    if (!principal) return { ok: false, reason: "unknown signer: the signing key is not in the trusted signers" };
    try {
      execFileSync("ssh-keygen", ["-Y", "verify", "-f", allowedPath, "-I", principal, "-n", RECEIPT_NAMESPACE, "-s", sigPath], {
        input: canonical, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout: 60_000,
      });
    } catch (error) {
      return { ok: false, reason: `the signature does not match the receipt (${keygenError(error)})` };
    }
    return { ok: true, principal };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Expiry, judged at `now`. */
export function statementExpired(statement: ReceiptStatement, now: Date = new Date()): boolean {
  return Date.parse(statement.expires_at) <= now.getTime();
}

function git(repoPath: string, args: string[], input?: string): string {
  return execFileSync("git", args, {
    cwd: repoPath, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    ...(input !== undefined ? { input } : {}), stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_AUTHOR_NAME: "DiffCI receipt", GIT_AUTHOR_EMAIL: "receipts@diffci.invalid",
      GIT_COMMITTER_NAME: "DiffCI receipt", GIT_COMMITTER_EMAIL: "receipts@diffci.invalid" },
  }).trim();
}

export function receiptRef(treeSha: string): string {
  return `${RECEIPT_REF_PREFIX}${treeSha}`;
}

/** Writes the receipt and its signature to `refs/diffci/receipts/<tree>` in the local repository. */
export function storeReceiptRef(repoPath: string, statement: ReceiptStatement, canonical: string, signature: string): string {
  const receiptBlob = git(repoPath, ["hash-object", "-w", "--stdin"], canonical);
  const signatureBlob = git(repoPath, ["hash-object", "-w", "--stdin"], signature);
  const tree = git(repoPath, ["mktree"], `100644 blob ${receiptBlob}\treceipt.json\n100644 blob ${signatureBlob}\treceipt.json.sig\n`);
  const commit = git(repoPath, ["commit-tree", tree, "-m", `DiffCI signed receipt for tree ${statement.tree_sha}`]);
  const ref = receiptRef(statement.tree_sha);
  git(repoPath, ["update-ref", ref, commit]);
  return ref;
}

/** Pushes one receipt ref. Never runs the pre-push hook again (--no-verify). */
export function pushReceiptRef(repoPath: string, remote: string, ref: string): { ok: true } | { ok: false; reason: string } {
  if (!remote || remote.startsWith("-")) return { ok: false, reason: "no remote to push the receipt to" };
  try {
    git(repoPath, ["push", "--no-verify", "--quiet", remote, `+${ref}:${ref}`]);
    return { ok: true };
  } catch {
    // stderr can hold a remote URL with credentials: say only that it failed.
    return { ok: false, reason: `could not push ${ref} to ${remote}` };
  }
}

export type LoadedReceipt = { ok: true; canonical: string; signature: string } | { ok: false; reason: string };

/** Reads `refs/diffci/receipts/<tree>`, fetching it from `remote` first when one is given. */
export function loadReceiptRef(repoPath: string, treeSha: string, remote?: string): LoadedReceipt {
  if (!SHA.test(treeSha)) return { ok: false, reason: "the tree hash is not 40 lowercase hex characters" };
  const ref = receiptRef(treeSha);
  if (remote) {
    try {
      git(repoPath, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, `+${ref}:${ref}`]);
    } catch {
      return { ok: false, reason: `no receipt for tree ${treeSha.slice(0, 12)} on ${remote}` };
    }
  }
  try {
    return { ok: true, canonical: git(repoPath, ["show", `${ref}:receipt.json`]), signature: `${git(repoPath, ["show", `${ref}:receipt.json.sig`])}\n` };
  } catch {
    return { ok: false, reason: `no readable receipt at ${ref}` };
  }
}

/** The outcome of `verify --sign-key`, recorded on the report as `signed_receipt`. */
export interface SignedReceiptOutcome {
  status: "signed" | "not_signed";
  ref?: string;
  pushed_to?: string;
  expires_at?: string;
  tests: number;
  reason?: string;
}

/** Signs a passing report, stores the ref and pushes it when a remote is given. Never throws. */
export function signReport(options: { repoPath: string; report: VerificationReport; keyPath: string; remote?: string; ttlMs?: number; fullCommand?: string; now?: Date }): SignedReceiptOutcome {
  const { repoPath, report } = options;
  const made = receiptStatement(report, {
    ...(options.ttlMs ? { ttlMs: options.ttlMs } : {}),
    ...(options.fullCommand ? { fullCommand: options.fullCommand } : {}),
    ...(options.now ? { now: options.now } : {}),
    reusedTestResults: report.selection === "full" ? reusedPassResults(repoPath, report) : undefined,
  });
  if (!made.ok) return { status: "not_signed", tests: 0, reason: made.reason };
  const canonical = canonicalJson(made.statement);
  const signed = signStatement(canonical, options.keyPath);
  if (!signed.ok) return { status: "not_signed", tests: 0, reason: signed.reason };
  let ref: string;
  try { ref = storeReceiptRef(repoPath, made.statement, canonical, signed.signature); }
  catch { return { status: "not_signed", tests: 0, reason: "could not write the receipt ref" }; }
  const outcome: SignedReceiptOutcome = { status: "signed", ref, expires_at: made.statement.expires_at, tests: made.statement.tests_passed.length };
  if (options.remote) {
    const pushed = pushReceiptRef(repoPath, options.remote, ref);
    if (pushed.ok) outcome.pushed_to = options.remote;
    else outcome.reason = pushed.reason;
  }
  return outcome;
}
