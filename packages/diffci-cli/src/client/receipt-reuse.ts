/**
 * Observe-only receipt reuse (DiffCI.com docs/receipt-trust-design.md).
 *
 * `diffci verify --submit` sends a summary of a local run's receipt to DiffCI Cloud, and
 * `diffci receipt-check` asks whether a passing run already covered the current tree. Nothing here skips
 * work: the answer is printed so a CI step can record "would have skipped" while still running everything.
 *
 * The rules follow submit.ts (the observation sender), enforced here rather than documented:
 *   - OPT-IN. Nothing is sent unless `--submit` is given and an ingest token is present.
 *   - PLAINTEXT IS REFUSED. https only, with an exception for loopback so it can be tested.
 *   - THE TOKEN IS NEVER RETURNED, LOGGED OR PUT IN A MESSAGE.
 *   - A FAILED SEND OR LOOKUP IS NOT A FAILED RUN. The caller is told plainly and nothing turns red.
 *   - MINIMAL DATA. Only the fields the lookup needs leave the machine: no changed paths, test names or output.
 *
 * A receipt is evidence, not authority: anyone with the repository token can submit one.
 */
import type { VerificationReport } from "./verify.js";

export interface LocalReceiptCheck { id: string; command?: string; status: string }

/** The receipt as sent: the fields Cloud's lookup needs and nothing else. */
export interface MinimalLocalReceipt {
  schema: "diffci.verification.v1";
  produced_at: string;
  diffci_version?: string;
  node_version: string;
  scope: string;
  verification: string;
  safe_to_continue: boolean;
  selection: string;
  tests_selected: number;
  snapshot: { before_tree_sha: string; after_tree_sha?: string; unchanged: boolean };
  checks: LocalReceiptCheck[];
  reused_from?: { produced_at: string; selection: string };
}

export function minimalLocalReceipt(report: VerificationReport, nodeVersion: string = process.versions.node): MinimalLocalReceipt {
  return {
    schema: report.schema,
    produced_at: report.produced_at,
    ...(report.diffci_version ? { diffci_version: report.diffci_version } : {}),
    node_version: nodeVersion,
    scope: report.scope,
    verification: report.verification,
    safe_to_continue: report.safe_to_continue,
    selection: report.selection,
    tests_selected: report.tests_selected,
    snapshot: {
      before_tree_sha: report.snapshot.before_tree_sha,
      ...(report.snapshot.after_tree_sha ? { after_tree_sha: report.snapshot.after_tree_sha } : {}),
      unchanged: report.snapshot.unchanged,
    },
    checks: (report.checks ?? []).slice(0, 100).map((c) => ({ id: c.id, status: c.status, ...(c.command ? { command: c.command } : {}) })),
    ...(report.reused_from ? { reused_from: { produced_at: report.reused_from.produced_at, selection: report.reused_from.selection } } : {}),
  };
}

export type ReuseCallOutcome<T> =
  | { ok: true; status: number; value: T }
  | { ok: false; kind: "rejected"; status: number; rejection?: string; message: string }
  | { ok: false; kind: "unreachable"; status?: number; message: string }
  | { ok: false; kind: "misconfigured"; message: string };

export interface ReuseCallOptions {
  /** The configured ingest URL (DIFFCI_API_URL). Only its origin is used. */
  apiUrl: string;
  /** The raw ingest token. Never logged, never echoed, never included in any returned value. */
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const TREE = /^[0-9a-f]{40}$/;

function isLoopback(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}

function endpoint(options: ReuseCallOptions, path: string): { ok: true; url: string } | { ok: false; kind: "misconfigured"; message: string } {
  if (!options.token) return { ok: false, kind: "misconfigured", message: "No ingest token was given, so nothing was sent." };
  let base: URL;
  try { base = new URL(options.apiUrl); } catch { return { ok: false, kind: "misconfigured", message: `"${options.apiUrl}" is not a valid URL.` }; }
  if (base.protocol !== "https:" && !isLoopback(base)) {
    return { ok: false, kind: "misconfigured", message: `Refusing to send an ingest token over ${base.protocol}// to ${base.host}. Use https.` };
  }
  return { ok: true, url: new URL(path, base.origin).toString() };
}

async function call<T>(options: ReuseCallOptions, method: "GET" | "POST", path: string, body: string | undefined,
  pick: (json: Record<string, unknown>) => T): Promise<ReuseCallOutcome<T>> {
  const target = endpoint(options, path);
  if (!target.ok) return target;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const attempts = 1 + Math.max(0, options.retries ?? 1);
  let last: ReuseCallOutcome<T> = { ok: false, kind: "unreachable", message: "no attempt was made" };
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(options.delayMs ?? 1000);
    try {
      const response = await fetchImpl(target.url, {
        method,
        headers: { Authorization: `Bearer ${options.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body } : {}),
        signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
      let json: Record<string, unknown> = {};
      try { json = (await response.json()) as Record<string, unknown>; } catch { /* a non-JSON body is handled by status below */ }
      if (response.ok) return { ok: true, status: response.status, value: pick(json) };
      const rejection = typeof json.rejection === "string" ? json.rejection : undefined;
      const message = typeof json.error === "string" ? json.error : `HTTP ${response.status}`;
      if (response.status >= 500) { last = { ok: false, kind: "unreachable", status: response.status, message }; continue; }
      return { ok: false, kind: "rejected", status: response.status, rejection, message };
    } catch (error) {
      last = { ok: false, kind: "unreachable", message: error instanceof Error ? error.name === "TimeoutError" ? "the request timed out" : "the request failed" : "the request failed" };
    }
  }
  return last;
}

export function submitLocalReceipt(options: ReuseCallOptions & { receipt: MinimalLocalReceipt }): Promise<ReuseCallOutcome<{ duplicate: boolean }>> {
  return call(options, "POST", "/v1/ingest/local-receipts", JSON.stringify({ receipt: options.receipt }), (json) => ({ duplicate: json.duplicate === true }));
}

export interface CloudReceipt {
  id: string;
  scope: string;
  selection: "none" | "selected" | "full";
  testsSelected: number;
  diffciVersion?: string;
  nodeVersion?: string;
  checks: LocalReceiptCheck[];
  producedAt: string;
}

export function lookupReceipts(options: ReuseCallOptions & { treeSha: string }): Promise<ReuseCallOutcome<CloudReceipt[]>> {
  if (!TREE.test(options.treeSha)) return Promise.resolve({ ok: false, kind: "misconfigured", message: "The tree hash must be 40 lowercase hex characters." });
  return call(options, "GET", `/v1/receipts/by-tree/${options.treeSha}`, undefined, (json) => (Array.isArray(json.receipts) ? json.receipts as CloudReceipt[] : []));
}

export type Coverage = "none" | "covered-full" | "covered-selective" | "version-mismatch";

export interface CoverageAssessment {
  coverage: Coverage;
  /** The receipt the verdict rests on, when there is one. */
  receipt?: CloudReceipt;
  receiptCount: number;
  /** Plain statements of what the verdict does not establish. */
  notes: string[];
}

/**
 * What the lookup means for this run. A receipt counts only when it was made with the same DiffCI and Node.js
 * versions (the rule `reusablePass` applies locally). A full-suite receipt is preferred over a selective one,
 * since a selective receipt is not the same evidence as CI's own full run. The receipt's checks are NOT yet
 * compared with the checks this CI job would run, and the verdict never skips anything.
 */
export function assessReceipts(receipts: readonly CloudReceipt[], current: { diffciVersion?: string; nodeVersion: string }): CoverageAssessment {
  const notes = [
    "Observe-only: nothing was skipped.",
    "The receipt's checks were not compared with this job's checks.",
    "A receipt is evidence, not authority: it comes from a machine holding the repository token.",
  ];
  const usable = receipts.filter((r) => r.scope !== "paths");
  if (usable.length === 0) return { coverage: "none", receiptCount: receipts.length, notes };
  const sameVersions = usable.filter((r) => r.nodeVersion === current.nodeVersion && (!current.diffciVersion || r.diffciVersion === current.diffciVersion));
  if (sameVersions.length === 0) {
    return { coverage: "version-mismatch", receipt: usable[0], receiptCount: receipts.length,
      notes: [...notes, "Receipts exist for this tree, but none with this DiffCI and Node.js version."] };
  }
  const full = sameVersions.find((r) => r.selection === "full");
  if (full) return { coverage: "covered-full", receipt: full, receiptCount: receipts.length, notes };
  return { coverage: "covered-selective", receipt: sameVersions[0], receiptCount: receipts.length,
    notes: [...notes, "Only a selective run covered this tree; a selective pass is not equal to a full run."] };
}

export function formatCoverage(treeSha: string, assessment: CoverageAssessment): string {
  const head = {
    "none": "no passing local receipt for this tree",
    "covered-full": "a full-suite local receipt passed for this tree",
    "covered-selective": "a selective local receipt passed for this tree",
    "version-mismatch": "local receipts exist for this tree, but not for this DiffCI and Node.js version",
  }[assessment.coverage];
  const lines = [`DiffCI receipt check: ${head}`, `  tree: ${treeSha}`, `  receipts found: ${assessment.receiptCount}`];
  if (assessment.receipt) {
    lines.push(`  receipt: ${assessment.receipt.selection} run at ${assessment.receipt.producedAt} (${assessment.receipt.testsSelected} tests, DiffCI ${assessment.receipt.diffciVersion ?? "unknown"}, Node ${assessment.receipt.nodeVersion ?? "unknown"})`);
  }
  for (const note of assessment.notes) lines.push(`  note: ${note}`);
  return lines.join("\n");
}
