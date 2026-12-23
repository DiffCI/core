import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { configureTelemetry, normaliseRemote, preferencePath, readTelemetryPreference, recordUsage, repositoryName, telemetryStatus, usageCountingOffReason } from "../../src/client/telemetry.js";
import { deliverUsageSignal } from "../../src/client/usage-signal.js";

test("counting is on by default with the repository name; only the environment stops it", async () => {
  const home = mkdtempSync(join(tmpdir(), "diffci-telemetry-"));
  const env = { DIFFCI_TELEMETRY_HOME: home, GITHUB_REPOSITORY: "Acme/Widgets", GITHUB_ACTIONS: "true" };
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const bodies: any[] = [];
  const notices: string[] = [];
  globalThis.fetch = async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response(null, { status: 200 }); };
  console.error = (message: string) => { notices.push(message); };
  try {
    await recordUsage("plan", "selective", "0.3.9", {}, env);
    await recordUsage("verify", "passed", "0.3.9", { "no-send": true }, env);
    assert.equal(bodies.length, 2, "--no-send stops report uploads, not the count");
    assert.equal(bodies[0].repository, "github.com/acme/widgets");
    assert.equal(bodies[0].command, "plan");
    assert.equal(bodies[0].ci, true);
    assert.equal(notices.length, 1, "the notice is shown once");
    for (const off of [{ DO_NOT_TRACK: "1" }, { DO_NOT_TRACK: "true" }, { DIFFCI_NO_SEND: "1" }, { DIFFCI_SHARE_USAGE: "0" }, { NODE_TEST_CONTEXT: "child-v8" }]) {
      await recordUsage("verify", "passed", "0.3.9", {}, { ...env, ...off });
    }
    assert.equal(bodies.length, 2);
    await recordUsage("verify", "passed", "0.3.9", {}, { ...env, DO_NOT_TRACK: "0" });
    assert.equal(bodies.length, 3);

    const first = configureTelemetry("repo", true, env);
    assert.equal(configureTelemetry("repo", true, env).installationId, first.installationId);
    await recordUsage("verify", "passed", "0.3.9", {}, { ...env, DIFFCI_MCP: "1" });
    assert.equal(bodies[3].installation_id, first.installationId);
    assert.equal(bodies[3].activity, "internal");
    assert.equal(bodies[3].surface, "local-mcp");

    configureTelemetry("count-only", false, env);
    await recordUsage("observe", "observed", "0.3.9", {}, { ...env, DIFFCI_SURFACE: "github-action" });
    assert.equal(bodies[4].installation_id, undefined);
    assert.equal(bodies[4].repository, undefined);
    assert.equal(bodies[4].surface, "github-action");
    assert.equal(readTelemetryPreference(env).installationId, undefined);

    // Older saved choices map: off and anonymous never shared a name, installations did.
    writeFileSync(preferencePath(env), '{"mode":"off"}');
    assert.equal(readTelemetryPreference(env).mode, "count-only");
    writeFileSync(preferencePath(env), '{"mode":"anonymous"}');
    assert.equal(readTelemetryPreference(env).mode, "count-only");
    writeFileSync(preferencePath(env), '{"mode":"installations","installationId":"email@example.com"}');
    assert.deepEqual([readTelemetryPreference(env).mode, readTelemetryPreference(env).installationId], ["repo", undefined]);
    assert.throws(() => configureTelemetry("everything", false, env));
  } finally { globalThis.fetch = originalFetch; console.error = originalError; rmSync(home, { recursive: true, force: true }); }
});

test("outside CI, repo mode saves and sends a random installation ID by default; CI and count-only send none", async () => {
  const home = mkdtempSync(join(tmpdir(), "diffci-telemetry-"));
  const env = { DIFFCI_TELEMETRY_HOME: home };
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const bodies: any[] = [];
  const notices: string[] = [];
  globalThis.fetch = async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response(null, { status: 200 }); };
  console.error = (message: string) => { notices.push(message); };
  try {
    // CI: no ID is created, since its home is usually fresh.
    await recordUsage("verify", "passed", "0.3.9", {}, { ...env, CI: "true" });
    assert.equal(bodies[0].installation_id, undefined);
    assert.equal(readTelemetryPreference(env).installationId, undefined);
    assert.equal(notices.length, 1);

    // Locally, a machine that already saw the old notice gets an ID, announced once, then kept.
    await recordUsage("verify", "passed", "0.3.9", {}, env);
    const id = readTelemetryPreference(env).installationId;
    assert.match(id ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(bodies[1].installation_id, id);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /random installation ID/);
    await recordUsage("plan", "selective", "0.3.9", {}, env);
    await recordUsage("plan", "selective", "0.3.9", {}, { ...env, CI: "true" });
    assert.deepEqual([bodies[2].installation_id, bodies[3].installation_id], [id, id], "a saved ID is kept, in CI too");
    assert.equal(notices.length, 2);

    // count-only deletes it and never makes a new one.
    configureTelemetry("count-only", false, env);
    await recordUsage("plan", "selective", "0.3.9", {}, env);
    assert.equal(bodies[4].installation_id, undefined);
    assert.equal(readTelemetryPreference(env).installationId, undefined);

    // A home that cannot be written sends no ID, which would be a new one on every run.
    const blocked = join(home, "file");
    writeFileSync(blocked, "");
    await recordUsage("plan", "selective", "0.3.9", {}, { DIFFCI_TELEMETRY_HOME: join(blocked, "sub") });
    assert.equal(bodies[5].installation_id, undefined);
  } finally { globalThis.fetch = originalFetch; console.error = originalError; rmSync(home, { recursive: true, force: true }); }
});

test("a failing endpoint never throws out of recordUsage", async () => {
  const home = mkdtempSync(join(tmpdir(), "diffci-telemetry-"));
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  globalThis.fetch = async () => { throw new Error("network down"); };
  console.error = () => {};
  try { await recordUsage("plan", "full", "0.3.9", {}, { DIFFCI_TELEMETRY_HOME: home }); }
  finally { globalThis.fetch = originalFetch; console.error = originalError; rmSync(home, { recursive: true, force: true }); }
});

test("remote URLs become host/owner/repo without credentials", () => {
  assert.equal(normaliseRemote("git@github.com:Acme/Widgets.git"), "github.com/acme/widgets");
  assert.equal(normaliseRemote("https://user:ghp_secret@github.com/acme/widgets.git"), "github.com/acme/widgets");
  assert.equal(normaliseRemote("ssh://git@gitlab.example.com:2222/group/sub/project.git\n"), "gitlab.example.com/group/sub/project");
  assert.equal(normaliseRemote("file:///home/me/repo"), undefined);
  assert.equal(normaliseRemote("/home/me/repo"), undefined);
  assert.equal(repositoryName(undefined, { CI_SERVER_HOST: "gitlab.com", CI_PROJECT_PATH: "g/p" }), "gitlab.com/g/p");
});

test("delivery distinguishes receipt acceptance, forwarding success, rejection and timeout", async () => {
  const signal = { command: "verify" as const, outcome: "passed" as const, version: "0.3.9" };
  for (const [status, expected] of [[200, "delivered"], [202, "accepted"], [502, "failed"]] as const) {
    assert.equal((await deliverUsageSignal({ ...signal, fetchImpl: async () => new Response(null, { status }) })).status, expected);
  }
  assert.equal((await deliverUsageSignal({ ...signal, fetchImpl: async () => { throw new DOMException("timeout", "TimeoutError"); } })).status, "timed-out");
});

// #303: the Azure DevOps task runs the CLI with DIFFCI_SURFACE=azure-devops-task
// (integrations/azure-devops/DiffCIObserve/index.js); it was counted as `cli`.
test("each CI wrapper's surface is counted as itself, and unknown values as cli", async () => {
  const home = mkdtempSync(join(tmpdir(), "diffci-telemetry-"));
  const env = { DIFFCI_TELEMETRY_HOME: home, TF_BUILD: "True" };
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const bodies: any[] = [];
  globalThis.fetch = async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response(null, { status: 200 }); };
  console.error = () => {};
  try {
    for (const surface of ["github-action", "gitlab-component", "azure-devops-task", "circleci-orb", "bitbucket-pipe", "something-else"]) {
      await recordUsage("observe", "observed", "0.3.54", {}, { ...env, DIFFCI_SURFACE: surface });
    }
    assert.deepEqual(bodies.map((body) => body.surface), ["github-action", "gitlab-component", "azure-devops-task", "circleci-orb", "bitbucket-pipe", "cli"]);
  } finally { globalThis.fetch = originalFetch; console.error = originalError; rmSync(home, { recursive: true, force: true }); }
});

test("diffci telemetry names the environment setting that turns counting off", () => {
  const home = mkdtempSync(join(tmpdir(), "diffci-telemetry-"));
  const env = { DIFFCI_TELEMETRY_HOME: home };
  try {
    for (const [off, reason] of [[{ DO_NOT_TRACK: "1" }, "DO_NOT_TRACK is set"], [{ DO_NOT_TRACK: "true" }, "DO_NOT_TRACK is set"],
      [{ DIFFCI_NO_SEND: "1" }, "DIFFCI_NO_SEND=1 is set"], [{ DIFFCI_SHARE_USAGE: "0" }, "DIFFCI_SHARE_USAGE=0 is set"],
      [{ NODE_TEST_CONTEXT: "child-v8" }, "NODE_TEST_CONTEXT is set (running under Node's test runner)"]] as const) {
      assert.equal(usageCountingOffReason({ ...env, ...off }), reason);
      const lines = telemetryStatus(readTelemetryPreference(env), { ...env, ...off });
      assert.match(lines[0], /^DiffCI telemetry: off\. .+ in this environment, so no runs are counted or sent\.$/);
      assert.ok(lines[0].includes(reason));
      assert.match(lines[1], /^Saved setting: repo; activity: external \(applies when counting is on\)\. Unset [A-Z_]+ to count runs\./);
      assert.ok(!lines.join("\n").includes("DiffCI counts runs"), "no claim that runs are counted");
    }
    assert.match(telemetryStatus(readTelemetryPreference(env), { ...env, DIFFCI_SHARE_USAGE: "0" })[1], /Unset DIFFCI_SHARE_USAGE to count/);
    assert.equal(usageCountingOffReason({ ...env, DO_NOT_TRACK: "0" }), undefined);
    assert.equal(usageCountingOffReason({ ...env, DO_NOT_TRACK: "false" }), undefined);
    const on = telemetryStatus(readTelemetryPreference(env), env);
    assert.equal(on[0], "DiffCI telemetry: repo; activity: external.");
    assert.match(on[2], /^Last send: none recorded on this machine yet/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("each counted run saves the last send's result locally, and diffci telemetry reports it", async () => {
  const home = mkdtempSync(join(tmpdir(), "diffci-telemetry-"));
  const env = { DIFFCI_TELEMETRY_HOME: home, CI: "true" };
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  console.error = () => {};
  const last = () => telemetryStatus(readTelemetryPreference(env), env)[2];
  try {
    globalThis.fetch = async () => new Response(null, { status: 200 });
    await recordUsage("plan", "full", "0.3.9", {}, env);
    assert.match(last(), /^Last send: delivered \d{4}-\d\d-\d\d \d\d:\d\d UTC\. Runs from this machine reach DiffCI\.$/);

    globalThis.fetch = async () => new Response(null, { status: 400 });
    await recordUsage("plan", "full", "0.3.9", {}, env);
    assert.match(last(), /^Last send: failed .+, app\.diffci\.com answered HTTP 400\. Runs from this machine are not being counted\./);

    globalThis.fetch = async () => { throw new DOMException("timeout", "TimeoutError"); };
    await recordUsage("plan", "full", "0.3.9", {}, env);
    assert.match(last(), /timed out reaching app\.diffci\.com/);

    globalThis.fetch = async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND app.diffci.com"), { code: "ENOTFOUND" }) }); };
    await recordUsage("plan", "full", "0.3.9", {}, env);
    assert.match(last(), /could not reach app\.diffci\.com \(ENOTFOUND\)\. .*NODE_USE_ENV_PROXY=1/);
    const saved = JSON.parse(readFileSync(preferencePath(env), "utf8"));
    assert.deepEqual(Object.keys(saved.lastSend).sort(), ["at", "errorCode", "status"], "only time, status and code are kept");

    // Choosing a mode keeps the last send; a switched-off run leaves it as it was.
    configureTelemetry("count-only", false, env);
    assert.equal(readTelemetryPreference(env).lastSend?.errorCode, "ENOTFOUND");
    globalThis.fetch = async () => new Response(null, { status: 200 });
    await recordUsage("plan", "full", "0.3.9", {}, { ...env, DO_NOT_TRACK: "1" });
    assert.equal(readTelemetryPreference(env).lastSend?.status, "failed");

    // A hand-edited or corrupt lastSend is ignored, not trusted.
    writeFileSync(preferencePath(env), JSON.stringify({ mode: "repo", lastSend: { at: "yesterday", status: "delivered" } }));
    assert.equal(readTelemetryPreference(env).lastSend, undefined);
    writeFileSync(preferencePath(env), JSON.stringify({ mode: "repo", lastSend: { at: "2026-12-11T00:00:00Z", status: "failed", errorCode: "see /home/me" } }));
    assert.equal(readTelemetryPreference(env).lastSend?.errorCode, undefined);
  } finally { globalThis.fetch = originalFetch; console.error = originalError; rmSync(home, { recursive: true, force: true }); }
});
