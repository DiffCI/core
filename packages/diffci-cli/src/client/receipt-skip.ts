import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import { LOCKFILE } from "@diffci.com/core/repo/lockfiles";
import { readRepositoryConfig } from "@diffci.com/core/repo/repo-config";
import { matchesGlob } from "@diffci.com/core/repo/test-discovery";

import { inferFullCommand } from "./full-command.js";
import { inSkippableScope, trustReceipt, type TrustedReceipt } from "./receipt-policy.js";
import { loadReceiptRef, type LoadedReceipt } from "./signed-receipt.js";

/**
 * CI skips tests a trusted signed receipt already passed (#473, EXPERIMENTAL; docs/receipt.md).
 *
 * WHY. The push-boundary study (#470) found that the pre-push hook had already passed the exact pushed tree for
 * most of Core's pushes, yet CI ran those tests again. With a signed receipt (#471) trusted under the base
 * commit's policy (#472), CI can skip them.
 *
 * WHAT. Behind a flag that is off by default (`--experimental-receipt-skip` or DIFFCI_RECEIPT_SKIP=1). CI
 * recomputes the tree it checked out, its own DiffCI and Node versions and the repository's full test command,
 * and skips only the tests the receipt shows passed on that identical tree. FAIL OPEN: the flag off, `--policy
 * enforce`, a dirty checkout, no receipt, an unreadable one, an untrusted signer or missing policy, expiry, any
 * mismatch, or a lockfile change in the range runs every test; per test, an ALWAYS_RUN_POLICY test, one outside
 * the base policy's skippable globs and one the receipt does not list run too. A mistake can only cost a skip,
 * never cause one. Every test gets a SKIP or RUN line with its reason, on runs that skip nothing too.
 */

export const RECEIPT_SKIP_SCHEMA = "diffci.receipt-skip.v1" as const;

export interface SkipDecision { test: string; action: "SKIP" | "RUN"; reason: string }

export interface ReceiptSkipReport {
  schema: typeof RECEIPT_SKIP_SCHEMA;
  experimental: true;
  enabled: boolean;
  tree_sha?: string;
  base_sha?: string;
  /** Present when CI runs the full suite and there is no per-test list to decide on. */
  full_suite?: { reason: string };
  /** Why the receipt as a whole was not used; absent when it was. */
  refusal?: string;
  decisions: SkipDecision[];
  tests_to_run: string[];
  skipped: string[];
  /** The receipt the skips rest on, when it was used. */
  reused_from?: { produced_at: string; selection: string; command: string; signer: string; tree_sha: string; diffci_version: string; node_version: string };
}

/** Everything the decision needs, gathered by runReceiptSkip (or given directly by a test). */
export interface ReceiptSkipFacts {
  enabled: boolean;
  tests: readonly string[];
  fullSuiteReason?: string;
  policyEnforce: boolean;
  treeSha?: string;
  baseSha?: string;
  dirty: boolean;
  diffciVersion: string;
  nodeVersion: string;
  platform: string;
  fullCommand?: string;
  lockfilesChanged: readonly string[];
  alwaysRun: (test: string) => boolean;
  /** The loaded receipt (undefined when nothing was loaded), and its trust verdict. */
  receipt?: LoadedReceipt;
  trust?: TrustedReceipt;
}

function short(sha: string | undefined): string {
  return sha ? sha.slice(0, 12) : "unknown";
}

/** A reason to use no receipt that needs no receipt to know: checked before anything is fetched. */
function checkoutRefusal(facts: ReceiptSkipFacts): string | undefined {
  if (!facts.enabled) return "receipt skipping is off (experimental; --experimental-receipt-skip turns it on)";
  if (facts.policyEnforce) return "--policy enforce: CI's own selection is the gate here, so receipts are not used";
  if (!facts.treeSha) return "CI could not read the tree it checked out";
  if (facts.dirty) return "the checkout has uncommitted changes, so it is not the tree any receipt describes";
  if (!facts.baseSha) return "no base commit, so there is no policy to trust a receipt under";
  if (facts.lockfilesChanged.length) return `the range changes ${facts.lockfilesChanged.slice(0, 3).join(", ")}: CI installs other dependencies than the receipt ran with`;
  return undefined;
}

/** The receipt-wide reason not to skip anything, or undefined when the receipt may be used. Fail open. */
function receiptRefusal(facts: ReceiptSkipFacts): string | undefined {
  const early = checkoutRefusal(facts);
  if (early) return early;
  if (!facts.receipt) return "no receipt was loaded";
  if (!facts.receipt.ok) return facts.receipt.reason;
  if (!facts.trust) return "the receipt was not checked";
  if (!facts.trust.ok) return facts.trust.reason;
  const s = facts.trust.statement;
  if (s.tree_sha !== facts.treeSha) return `the receipt is for tree ${short(s.tree_sha)}, CI checked out tree ${short(facts.treeSha)}`;
  if (s.diffci_version !== facts.diffciVersion) return `the receipt was made with DiffCI ${s.diffci_version}, CI runs ${facts.diffciVersion}`;
  const major = Number(facts.nodeVersion.split(".")[0]);
  if (s.node_major !== major) return `the receipt ran on Node ${s.node_major}, this CI leg runs Node ${major}`;
  if (facts.trust.policy.sameOs && s.platform !== facts.platform) return `the receipt ran on ${s.platform}, this CI leg runs ${facts.platform} (sameOs)`;
  if (!s.full_command || !facts.fullCommand) return "the full test command is unknown on one side, so the commands cannot be compared";
  if (s.full_command !== facts.fullCommand) return `the receipt's test command (${s.full_command}) differs from CI's (${facts.fullCommand})`;
  return undefined;
}

/** SKIP or RUN for each test, with its reason. Pure: every input is in `facts`. */
export function decideReceiptSkips(facts: ReceiptSkipFacts): ReceiptSkipReport {
  const base: Omit<ReceiptSkipReport, "decisions" | "tests_to_run" | "skipped"> = {
    schema: RECEIPT_SKIP_SCHEMA, experimental: true, enabled: facts.enabled,
    ...(facts.treeSha ? { tree_sha: facts.treeSha } : {}), ...(facts.baseSha ? { base_sha: facts.baseSha } : {}),
  };
  if (facts.fullSuiteReason !== undefined) {
    return { ...base, full_suite: { reason: facts.fullSuiteReason }, refusal: `CI runs the full suite (${facts.fullSuiteReason}), so there is no per-test list to skip from`, decisions: [], tests_to_run: [], skipped: [] };
  }
  const refusal = receiptRefusal(facts);
  const tests = [...new Set(facts.tests)];
  if (refusal || !facts.trust?.ok) {
    const reason = refusal ?? "the receipt was not trusted";
    return { ...base, refusal: reason, decisions: tests.map((test) => ({ test, action: "RUN", reason })), tests_to_run: tests, skipped: [] };
  }
  const trusted = facts.trust;
  const passed = new Set(trusted.statement.tests_passed);
  const decisions = tests.map((test): SkipDecision => {
    if (facts.alwaysRun(test)) return { test, action: "RUN", reason: "always-run policy (ALWAYS_RUN_POLICY)" };
    if (!inSkippableScope(test, trusted.policy)) return { test, action: "RUN", reason: "outside the base policy's skippable tests" };
    if (!passed.has(test)) return { test, action: "RUN", reason: "not in the receipt" };
    return { test, action: "SKIP", reason: `receipt by ${trusted.principal}, tree ${short(trusted.statement.tree_sha)}` };
  });
  const skipped = decisions.filter((d) => d.action === "SKIP").map((d) => d.test);
  const s = trusted.statement;
  return {
    ...base, decisions, tests_to_run: decisions.filter((d) => d.action === "RUN").map((d) => d.test), skipped,
    ...(skipped.length ? { reused_from: { produced_at: s.produced_at, selection: s.selection, command: s.command, signer: trusted.principal, tree_sha: s.tree_sha, diffci_version: s.diffci_version, node_version: s.node_version } } : {}),
  };
}

/** Text in a Markdown summary, kept on one line and out of any formatting. */
function plain(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/`/g, "'");
}

/** The job summary: one SKIP or RUN line per test with its reason, also when nothing is skipped. */
export function formatReceiptSkipSummary(report: ReceiptSkipReport): string {
  const lines = ["### DiffCI receipts (experimental)", ""];
  if (report.full_suite) {
    lines.push(`RUN full suite (${plain(report.full_suite.reason)})`);
  } else {
    lines.push(report.skipped.length
      ? `Skipped ${report.skipped.length} of ${report.decisions.length} test file(s) a trusted signed receipt passed on this exact tree.`
      : `Skipped nothing: ${plain(report.refusal ?? "no test is covered by the receipt")}.`, "");
    lines.push("```text");
    for (const decision of report.decisions) lines.push(`${decision.action} ${plain(decision.test)} (${plain(decision.reason)})`);
    if (!report.decisions.length) lines.push("(no tests to decide)");
    lines.push("```");
  }
  if (report.reused_from) lines.push("", `Receipt: signed by ${plain(report.reused_from.signer)}, produced ${report.reused_from.produced_at}, DiffCI ${report.reused_from.diffci_version}, Node ${report.reused_from.node_version}.`);
  lines.push("", "Experimental and off by default; see docs/receipt.md.", "");
  return lines.join("\n");
}

export interface RunReceiptSkipOptions {
  repoPath: string;
  enabled: boolean;
  tests?: readonly string[];
  fullSuiteReason?: string;
  base?: string;
  policyEnforce: boolean;
  diffciVersion: string;
  nodeVersion?: string;
  platform?: string;
  extraAlwaysRun?: readonly string[];
  /** Fetch the receipt ref from this remote; or read it from these files instead. */
  remote?: string;
  receiptFile?: string;
  now?: Date;
}

function git(repoPath: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: repoPath, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();
  } catch {
    return undefined;
  }
}

/** Always-run globs from the base's diffci.json and the checkout's config: either one makes a test run. */
function alwaysRunMatcher(repoPath: string, baseSha: string | undefined, extra: readonly string[]): (test: string) => boolean {
  const globs: string[] = [];
  try { globs.push(...(readRepositoryConfig(repoPath).alwaysRunTests ?? [])); } catch { /* the base's list still applies */ }
  const baseConfig = baseSha ? git(repoPath, ["show", `${baseSha}:diffci.json`]) : undefined;
  if (baseConfig) {
    try {
      const parsed = JSON.parse(baseConfig) as { alwaysRunTests?: unknown };
      if (Array.isArray(parsed.alwaysRunTests)) globs.push(...parsed.alwaysRunTests.filter((g): g is string => typeof g === "string"));
    } catch { /* unreadable base config trusts no receipt anyway */ }
  }
  const named = new Set(extra);
  return (test) => named.has(test) || globs.some((glob) => matchesGlob(test, glob));
}

/** Gathers the facts from the checkout, the base commit and the receipt, then decides. */
export function runReceiptSkip(options: RunReceiptSkipOptions): ReceiptSkipReport {
  const { repoPath } = options;
  const treeSha = git(repoPath, ["rev-parse", "HEAD^{tree}"]);
  const status = git(repoPath, ["status", "--porcelain", "--untracked-files=no"]);
  const baseSha = options.base ? git(repoPath, ["rev-parse", "--verify", "--quiet", `${options.base}^{commit}`]) : undefined;
  // The trees CI compares: the base (pull request base or pre-push tip) against what it checked out.
  let lockfilesChanged: string[] = [];
  if (baseSha) {
    const changed = git(repoPath, ["diff", "--name-only", "--no-renames", baseSha, "HEAD"]);
    lockfilesChanged = changed === undefined ? ["(the range could not be diffed)"] : changed.split("\n").filter((path) => LOCKFILE.test(path.split("/").pop() ?? ""));
  }
  const facts: ReceiptSkipFacts = {
    enabled: options.enabled,
    tests: options.tests ?? [],
    ...(options.fullSuiteReason !== undefined ? { fullSuiteReason: options.fullSuiteReason } : {}),
    policyEnforce: options.policyEnforce,
    ...(treeSha ? { treeSha } : {}),
    ...(baseSha ? { baseSha } : {}),
    dirty: status === undefined || status !== "",
    diffciVersion: options.diffciVersion,
    nodeVersion: options.nodeVersion ?? process.versions.node,
    platform: options.platform ?? process.platform,
    lockfilesChanged,
    alwaysRun: alwaysRunMatcher(repoPath, baseSha, options.extraAlwaysRun ?? []),
  };
  // Only once nothing earlier refuses: no fetch, no ssh-keygen, when the flag is off or the facts already fail open.
  if (facts.fullSuiteReason === undefined && !checkoutRefusal(facts) && treeSha && baseSha) {
    facts.receipt = options.receiptFile ? readReceiptFiles(options.receiptFile) : loadReceiptRef(repoPath, treeSha, options.remote);
    if (facts.receipt.ok) {
      facts.trust = trustReceipt({ repoPath, base: baseSha, canonical: facts.receipt.canonical, signature: facts.receipt.signature, ...(options.now ? { now: options.now } : {}) });
      if (facts.trust.ok) {
        const fullCommand = inferFullCommand(repoPath).command;
        if (fullCommand) facts.fullCommand = fullCommand;
      }
    }
  }
  return decideReceiptSkips(facts);
}

/** `--receipt <file>`: the canonical statement in <file>, its signature in <file>.sig. */
function readReceiptFiles(path: string): LoadedReceipt {
  if (!existsSync(path) || !existsSync(`${path}.sig`)) return { ok: false, reason: `no receipt at ${path} (with ${path}.sig)` };
  try {
    return { ok: true, canonical: readFileSync(path, "utf8").replace(/\r?\n$/, ""), signature: readFileSync(`${path}.sig`, "utf8") };
  } catch {
    return { ok: false, reason: `the receipt at ${path} could not be read` };
  }
}

/** The tests a `diffci observe` report narrowed to, the ones it marked always-run, or why CI runs everything. */
export function testsFromObservation(report: unknown): { tests: string[]; alwaysRun: string[]; base?: string } | { fullSuiteReason: string; base?: string } {
  const r = report as { status?: string; commitRange?: { baseSha?: string }; payload?: { pathRedaction?: unknown }; nonInterference?: { worktreeUnchanged?: boolean };
    result?: { mode?: string; blindSpot?: unknown; selectedTests?: unknown; selectionReasons?: Record<string, { reason?: string }>; fallbackReasons?: string[] } } | undefined;
  const base = typeof r?.commitRange?.baseSha === "string" ? r.commitRange.baseSha : undefined;
  const result = r?.status === "OBSERVED" ? r.result : undefined;
  const narrowable = Boolean(result && result.mode === "SELECTIVE" && !result.blindSpot && r?.nonInterference?.worktreeUnchanged !== false
    && Array.isArray(result.selectedTests) && (result.selectedTests as unknown[]).every((t) => typeof t === "string") && !r?.payload?.pathRedaction);
  if (!narrowable) return { fullSuiteReason: result?.fallbackReasons?.[0] ?? "DiffCI could not narrow this change", ...(base ? { base } : {}) };
  const reasons = result!.selectionReasons ?? {};
  return {
    tests: result!.selectedTests as string[],
    alwaysRun: Object.entries(reasons).filter(([, why]) => why?.reason === "ALWAYS_RUN_POLICY").map(([test]) => test),
    ...(base ? { base } : {}),
  };
}
