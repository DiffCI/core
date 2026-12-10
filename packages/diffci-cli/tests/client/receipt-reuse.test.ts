import { strict as assert } from "node:assert";
import { test } from "node:test";

import { assessReceipts, formatCoverage, lookupReceipts, minimalLocalReceipt, submitLocalReceipt, type CloudReceipt } from "../../src/client/receipt-reuse.js";
import type { VerificationReport } from "../../src/client/verify.js";

const TREE = "d".repeat(40);

function report(extra: Record<string, unknown> = {}): VerificationReport {
  return {
    schema: "diffci.verification.v1", schema_version: "1", produced_at: "2026-12-10T10:00:00.000Z", diffci_version: "0.3.85",
    scope: "working-tree", verification: "passed", safe_to_continue: true, reason: "", changed_files: 2, tests_available: 4, tests_selected: 3,
    selection: "selected",
    execution: { command: "node --test src/secret/thing.test.ts", exitCode: 0, signal: null, timedOut: false, startedAt: "", finishedAt: "", wallMs: 5, stdoutTail: "secret output", stderrTail: "" },
    checks: [{ id: "typecheck", command: "npm run typecheck", decision: "RUN", status: "passed", wall_ms: 10 }],
    snapshot: { base_sha: "b".repeat(40), before_tree_sha: TREE, after_tree_sha: TREE, unchanged: true, written_during_verification: ["private/path.ts"] },
    analysis: { status: "OBSERVED", fallback_reasons: ["Unknown changed file: private/path.ts"] }, required_actions: [],
    ...extra,
  } as unknown as VerificationReport;
}

function receipt(extra: Partial<CloudReceipt> = {}): CloudReceipt {
  return { id: "r1", scope: "working-tree", selection: "full", testsSelected: 10, diffciVersion: "0.3.85", nodeVersion: "24.16.0", checks: [], producedAt: "2026-12-10T10:00:00.000Z", ...extra };
}

function fakeFetch(responses: Array<{ status: number; body?: unknown } | Error>, seen: Array<{ url: string; init: RequestInit }> = []): typeof fetch {
  let i = 0;
  return (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), init });
    const next = responses[Math.min(i++, responses.length - 1)]!;
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

test("minimalLocalReceipt sends only what the lookup needs", () => {
  const sent = minimalLocalReceipt(report(), "24.16.0");
  const text = JSON.stringify(sent);
  assert.ok(!text.includes("secret"));
  assert.ok(!text.includes("private/path.ts"));
  assert.ok(!text.includes("stdoutTail"));
  assert.equal(sent.node_version, "24.16.0");
  assert.equal(sent.snapshot.after_tree_sha, TREE);
  assert.deepEqual(sent.checks, [{ id: "typecheck", status: "passed", command: "npm run typecheck" }]);
});

test("minimalLocalReceipt marks a run that reused an earlier pass", () => {
  const sent = minimalLocalReceipt(report({ reused_from: { produced_at: "2026-12-01T00:00:00Z", selection: "full", command: "npm test" } }));
  assert.deepEqual(sent.reused_from, { produced_at: "2026-12-01T00:00:00Z", selection: "full" });
});

test("submitLocalReceipt posts to the origin's local-receipts route with the bearer token and never echoes it", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const outcome = await submitLocalReceipt({ apiUrl: "https://diffci.example/v1/ingest/observations", token: "dci_secret_token", receipt: minimalLocalReceipt(report()),
    fetchImpl: fakeFetch([{ status: 201, body: { ok: true, duplicate: false } }], seen) });
  assert.ok(outcome.ok && outcome.value.duplicate === false);
  assert.equal(seen[0]!.url, "https://diffci.example/v1/ingest/local-receipts");
  assert.equal((seen[0]!.init.headers as Record<string, string>).Authorization, "Bearer dci_secret_token");
  assert.ok(!JSON.stringify(outcome).includes("dci_secret_token"));
});

test("a rejected submit is reported once without retrying and without the token", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const outcome = await submitLocalReceipt({ apiUrl: "https://diffci.example/x", token: "dci_secret_token", receipt: minimalLocalReceipt(report()),
    fetchImpl: fakeFetch([{ status: 401, body: { ok: false, rejection: "invalid_token", error: "This ingest token is not usable." } }], seen), sleep: async () => {} });
  assert.ok(!outcome.ok && outcome.kind === "rejected" && outcome.rejection === "invalid_token");
  assert.equal(seen.length, 1);
  assert.ok(!JSON.stringify(outcome).includes("dci_secret_token"));
});

test("a server error or network failure is retried once and reported as unreachable", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const outcome = await submitLocalReceipt({ apiUrl: "https://diffci.example/x", token: "t", receipt: minimalLocalReceipt(report()),
    fetchImpl: fakeFetch([{ status: 503, body: { error: "receipts_unavailable" } }, new Error("boom dci_secret")], seen), sleep: async () => {} });
  assert.ok(!outcome.ok && outcome.kind === "unreachable");
  assert.equal(seen.length, 2);
  assert.ok(!JSON.stringify(outcome).includes("dci_secret"));
});

test("plaintext http is refused except for loopback, and a missing token is misconfigured", async () => {
  const plain = await submitLocalReceipt({ apiUrl: "http://diffci.example/x", token: "t", receipt: minimalLocalReceipt(report()), fetchImpl: fakeFetch([{ status: 201 }]) });
  assert.ok(!plain.ok && plain.kind === "misconfigured");
  const loop = await submitLocalReceipt({ apiUrl: "http://localhost:8787/x", token: "t", receipt: minimalLocalReceipt(report()), fetchImpl: fakeFetch([{ status: 201 }]) });
  assert.ok(loop.ok);
  const none = await submitLocalReceipt({ apiUrl: "https://diffci.example/x", token: "", receipt: minimalLocalReceipt(report()), fetchImpl: fakeFetch([{ status: 201 }]) });
  assert.ok(!none.ok && none.kind === "misconfigured");
  const bad = await submitLocalReceipt({ apiUrl: "not a url", token: "t", receipt: minimalLocalReceipt(report()), fetchImpl: fakeFetch([{ status: 201 }]) });
  assert.ok(!bad.ok && bad.kind === "misconfigured");
});

test("lookupReceipts asks the by-tree route and rejects a malformed tree before any request", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const found = await lookupReceipts({ apiUrl: "https://diffci.example/v1/ingest/observations", token: "t", treeSha: TREE,
    fetchImpl: fakeFetch([{ status: 200, body: { ok: true, receipts: [receipt()] } }], seen) });
  assert.ok(found.ok && found.value.length === 1);
  assert.equal(seen[0]!.url, `https://diffci.example/v1/receipts/by-tree/${TREE}`);
  assert.equal(seen[0]!.init.method, "GET");
  const bad = await lookupReceipts({ apiUrl: "https://diffci.example/x", token: "t", treeSha: "xyz", fetchImpl: fakeFetch([{ status: 200 }], seen) });
  assert.ok(!bad.ok && bad.kind === "misconfigured");
  assert.equal(seen.length, 1);
});

const CURRENT = { diffciVersion: "0.3.85", nodeVersion: "24.16.0" };

test("assessReceipts: none, full, selective and version mismatch", () => {
  assert.equal(assessReceipts([], CURRENT).coverage, "none");
  assert.equal(assessReceipts([receipt({ selection: "selected" }), receipt({ selection: "full", id: "r2" })], CURRENT).coverage, "covered-full");
  const selective = assessReceipts([receipt({ selection: "selected" })], CURRENT);
  assert.equal(selective.coverage, "covered-selective");
  assert.ok(selective.notes.some((n) => n.includes("selective pass is not equal")));
  assert.equal(assessReceipts([receipt({ nodeVersion: "22.0.0" })], CURRENT).coverage, "version-mismatch");
  assert.equal(assessReceipts([receipt({ diffciVersion: "0.3.1" })], CURRENT).coverage, "version-mismatch");
});

test("assessReceipts ignores partial --paths receipts and always says nothing was skipped", () => {
  const onlyPaths = assessReceipts([receipt({ scope: "paths" })], CURRENT);
  assert.equal(onlyPaths.coverage, "none");
  assert.ok(onlyPaths.notes.some((n) => n.includes("Observe-only: nothing was skipped")));
});

test("formatCoverage names the tree, the verdict and what it does not establish", () => {
  const text = formatCoverage(TREE, assessReceipts([receipt()], CURRENT));
  assert.ok(text.includes("a full-suite local receipt passed for this tree"));
  assert.ok(text.includes(TREE));
  assert.ok(text.includes("not compared with this job's checks"));
});
