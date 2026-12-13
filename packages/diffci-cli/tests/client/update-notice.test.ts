import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkForUpdate, fetchLatestVersion, isNewerVersion, readUpdateCheckState, REGISTRY_LATEST_URL, shouldCheckForUpdate } from "../../src/client/update-notice.js";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 11, 13);

function withHome(run: (env: NodeJS.ProcessEnv) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), "diffci-update-"));
    try { await run({ DIFFCI_TELEMETRY_HOME: home }); } finally { rmSync(home, { recursive: true, force: true }); }
  };
}

function registry(version: unknown, calls: string[] = []) {
  return async (url: string) => { calls.push(url); return { ok: true, json: async () => ({ version }) }; };
}

test("compares release versions and ignores pre-releases", () => {
  assert.equal(isNewerVersion("0.3.95", "0.3.94"), true);
  assert.equal(isNewerVersion("0.4.0", "0.3.99"), true);
  assert.equal(isNewerVersion("0.3.10", "0.3.9"), true);
  assert.equal(isNewerVersion("0.3.94", "0.3.94"), false);
  assert.equal(isNewerVersion("0.3.93", "0.3.94"), false);
  assert.equal(isNewerVersion("0.4.0-rc.1", "0.3.94"), false);
  assert.equal(isNewerVersion("0.3.95", "0.3.95-dev"), false);
  assert.equal(isNewerVersion("garbage", "0.3.94"), false);
});

test("CI, MCP, --json, --quiet, non-TTY and opt-outs never look up the version", withHome((env) => {
  assert.equal(shouldCheckForUpdate({}, env, true, now), true);
  assert.equal(shouldCheckForUpdate({}, env, false, now), false);
  assert.equal(shouldCheckForUpdate({ json: true }, env, true, now), false);
  assert.equal(shouldCheckForUpdate({ quiet: true }, env, true, now), false);
  for (const extra of [{ CI: "true" }, { GITHUB_ACTIONS: "true" }, { DIFFCI_MCP: "1" }, { DIFFCI_NO_FEEDBACK_PROMPT: "1" },
    { DO_NOT_TRACK: "1" }, { DO_NOT_TRACK: "true" }, { DIFFCI_NO_SEND: "1" }, { NODE_TEST_CONTEXT: "child" }]) {
    assert.equal(shouldCheckForUpdate({}, { ...env, ...extra }, true, now), false, JSON.stringify(extra));
  }
  assert.equal(shouldCheckForUpdate({}, { ...env, DO_NOT_TRACK: "0" }, true, now), true);
}));

test("suppressed runs make no request", withHome(async (env) => {
  const calls: string[] = [];
  const line = await checkForUpdate({ flags: { quiet: true }, env, interactive: true, currentVersion: "0.3.80", now, fetchImpl: registry("0.3.95", calls) });
  assert.equal(line, undefined);
  assert.deepEqual(calls, []);
  assert.equal(await checkForUpdate({ flags: {}, env: { ...env, CI: "1" }, interactive: true, currentVersion: "0.3.80", now, fetchImpl: registry("0.3.95", calls) }), undefined);
  assert.deepEqual(calls, []);
  assert.equal(readUpdateCheckState(env), undefined);
}));

test("prints the upgrade command when older, and looks up at most once a day", withHome(async (env) => {
  const calls: string[] = [];
  const first = await checkForUpdate({ flags: {}, env, interactive: true, currentVersion: "0.3.80", now, fetchImpl: registry("0.3.95", calls) });
  assert.match(first ?? "", /DiffCI 0\.3\.95 is available \(this is 0\.3\.80\)/);
  assert.match(first ?? "", /npx @diffci\.com\/diffci@latest/);
  assert.match(first ?? "", /npm i -g @diffci\.com\/diffci@latest/);
  assert.equal(first?.includes("\n"), false);
  assert.deepEqual(calls, [REGISTRY_LATEST_URL]);
  assert.deepEqual(readUpdateCheckState(env), { checkedAt: now, latestVersion: "0.3.95" });

  assert.equal(await checkForUpdate({ flags: {}, env, interactive: true, currentVersion: "0.3.80", now: now + DAY - 1, fetchImpl: registry("0.3.95", calls) }), undefined);
  assert.equal(calls.length, 1);

  const next = await checkForUpdate({ flags: {}, env, interactive: true, currentVersion: "0.3.80", now: now + DAY, fetchImpl: registry("0.3.96", calls) });
  assert.match(next ?? "", /0\.3\.96/);
  assert.equal(calls.length, 2);
}));

test("says nothing when the running version is current", withHome(async (env) => {
  assert.equal(await checkForUpdate({ flags: {}, env, interactive: true, currentVersion: "0.3.95", now, fetchImpl: registry("0.3.95") }), undefined);
  assert.equal(readUpdateCheckState(env)?.latestVersion, "0.3.95");
}));

test("offline or failing lookups are silent, never throw, and still wait a day", withHome(async (env) => {
  let calls = 0;
  const offline = async () => { calls += 1; throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }); };
  assert.equal(await checkForUpdate({ flags: {}, env, interactive: true, currentVersion: "0.3.80", now, fetchImpl: offline }), undefined);
  assert.equal(calls, 1);
  assert.deepEqual(readUpdateCheckState(env), { checkedAt: now });
  assert.equal(await checkForUpdate({ flags: {}, env, interactive: true, currentVersion: "0.3.80", now: now + 60_000, fetchImpl: offline }), undefined);
  assert.equal(calls, 1);

  const notOk = async () => ({ ok: false, json: async () => ({}) });
  assert.equal(await fetchLatestVersion(notOk), undefined);
  assert.equal(await fetchLatestVersion(registry({ not: "a version" })), undefined);
}));

test("a hung registry is cut off by the timeout", async () => {
  const hung = () => new Promise<never>(() => { /* never settles, ignores the abort signal */ });
  const started = Date.now();
  assert.equal(await fetchLatestVersion(hung, 50), undefined);
  assert.ok(Date.now() - started < 1000);
});

test("a failed lookup falls back to the last known latest version", withHome(async (env) => {
  writeFileSync(join(env.DIFFCI_TELEMETRY_HOME!, "update-check.json"), JSON.stringify({ checkedAt: now - 2 * DAY, latestVersion: "0.3.95" }));
  const offline = async () => { throw new Error("offline"); };
  const line = await checkForUpdate({ flags: {}, env, interactive: true, currentVersion: "0.3.80", now, fetchImpl: offline });
  assert.match(line ?? "", /0\.3\.95/);
  assert.deepEqual(readUpdateCheckState(env), { checkedAt: now, latestVersion: "0.3.95" });
}));

test("an unreadable cache file is treated as never checked", withHome((env) => {
  writeFileSync(join(env.DIFFCI_TELEMETRY_HOME!, "update-check.json"), "{not json");
  assert.equal(shouldCheckForUpdate({}, env, true, now), true);
}));
