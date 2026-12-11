import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { writeAgentStopHook, writeClaudePluginSettings } from "../../src/client/agent-setup.js";
import { decideStop } from "../../src/client/agent-stop.js";
import type { VerificationReport } from "../../src/client/verify.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = join(ROOT, "src", "client", "cli.ts");

function report(verification: VerificationReport["verification"], fields: Partial<VerificationReport> = {}): VerificationReport {
  return {
    schema: "diffci.verification.v1", schema_version: "1", produced_at: "", scope: "working-tree", verification, safe_to_continue: verification === "passed",
    reason: verification === "failed" ? "verification command failed with exit code 1" : "dependency impact", changed_files: 1, tests_available: 2, tests_selected: 1,
    selection: "selected", command: "node --test test/a.test.js",
    snapshot: { base_sha: "b", before_tree_sha: "t", unchanged: true }, analysis: { status: "OBSERVED", fallback_reasons: [] }, required_actions: [], ...fields,
  };
}

describe("agent stop decisions (2026-11-06)", () => {
  const failed = report("failed", { execution: { command: "", exitCode: 1, signal: null, timedOut: false, startedAt: "", finishedAt: "", wallMs: 1, stdoutTail: "", stderrTail: "", failingTests: ["a adds"] } });

  it("asks Claude Code, Codex and Copilot to continue with the failures, and Cursor through a follow-up", () => {
    for (const agent of ["claude", "codex", "copilot"] as const) {
      const decision = decideStop(agent, failed, 0, 3);
      const output = JSON.parse(decision.stdout);
      assert.equal(output.decision, "block");
      assert.match(output.reason, /attempt 1 of 3[\s\S]*Failing tests: a adds/);
      assert.equal(decision.failures, 1);
    }
    assert.match(JSON.parse(decideStop("cursor", failed, 1, 3).stdout).followup_message, /attempt 2 of 3/);
  });

  it("passes quietly, resetting the count, and never holds the agent when verification could not run", () => {
    assert.deepEqual(decideStop("claude", report("passed"), 2, 3), { stdout: "{}", failures: 0 });
    const blocked = decideStop("codex", report("blocked", { reason: "the working tree changed during DiffCI analysis" }), 1, 3);
    assert.match(JSON.parse(blocked.stdout).systemMessage, /could not verify/);
    assert.equal(JSON.parse(blocked.stdout).decision, undefined);
    assert.deepEqual(JSON.parse(decideStop("cursor", undefined, 0, 3).stdout), {});
    // Copilot documents only decision and reason for agentStop.
    assert.deepEqual(JSON.parse(decideStop("copilot", report("blocked"), 1, 3).stdout), {});
  });

  it("hands back to the person after the maximum attempts", () => {
    const decision = decideStop("claude", failed, 3, 3);
    assert.equal(JSON.parse(decision.stdout).decision, undefined);
    assert.match(JSON.parse(decision.stdout).systemMessage, /still fails after 3 attempt/);
  });
});

describe("Claude Code plugin settings (init --claude-plugin)", () => {
  it("adds the marketplace and plugin beside other settings, keeps a disabled plugin off, and is idempotent", () => {
    const dir = mkdtempSync(join(tmpdir(), "diffci-claude-plugin-"));
    try {
      const marketplace = { source: { source: "github", repo: "DiffCI/core" } };
      assert.match(writeClaudePluginSettings(dir), /wrote \.claude\/settings\.json \(DiffCI Claude Code plugin\)/);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, ".claude/settings.json"), "utf8")), {
        extraKnownMarketplaces: { "diffci-marketplace": marketplace },
        enabledPlugins: { "diffci@diffci-marketplace": true },
      });
      assert.match(writeClaudePluginSettings(dir), /kept .*current/);

      writeFileSync(join(dir, ".claude/settings.json"), JSON.stringify({
        permissions: { allow: ["Bash(ls)"] },
        enabledPlugins: { "other@team": true, "diffci@diffci-marketplace": false },
      }));
      assert.match(writeClaudePluginSettings(dir), /updated \.claude\/settings\.json/);
      const settings = JSON.parse(readFileSync(join(dir, ".claude/settings.json"), "utf8"));
      assert.deepEqual(settings.permissions, { allow: ["Bash(ls)"] });
      assert.deepEqual(settings.enabledPlugins, { "other@team": true, "diffci@diffci-marketplace": false });
      assert.deepEqual(settings.extraKnownMarketplaces, { "diffci-marketplace": marketplace });

      writeFileSync(join(dir, ".claude/settings.json"), "[]");
      assert.match(writeClaudePluginSettings(dir), /kept .*not a JSON object/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("agent stop hook files", () => {
  it("adds the hook beside other hooks, replaces only its own, and is idempotent", () => {
    const dir = mkdtempSync(join(tmpdir(), "diffci-agent-hooks-"));
    try {
      mkdirSync(join(dir, ".claude"));
      writeFileSync(join(dir, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, hooks: {
        Stop: [{ hooks: [{ type: "command", command: "./notify.sh" }, { type: "command", command: "npx --yes \"@diffci.com/diffci@0.3.1\" agent-stop --agent claude" }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./guard.sh" }] }],
      } }));
      assert.match(writeAgentStopHook(dir, "claude", "npx --no-install diffci"), /updated \.claude\/settings\.json/);
      const settings = JSON.parse(readFileSync(join(dir, ".claude/settings.json"), "utf8"));
      assert.deepEqual(settings.permissions, { allow: ["Bash(ls)"] });
      assert.deepEqual(settings.hooks.PreToolUse, [{ matcher: "Bash", hooks: [{ type: "command", command: "./guard.sh" }] }]);
      assert.deepEqual(settings.hooks.Stop, [
        { hooks: [{ type: "command", command: "./notify.sh" }] },
        { hooks: [{ type: "command", command: "npx --no-install diffci agent-stop --agent claude", timeout: 1200 }] },
      ]);
      assert.match(writeAgentStopHook(dir, "claude", "npx --no-install diffci"), /kept .*current/);

      assert.match(writeAgentStopHook(dir, "cursor", "npx --no-install diffci"), /wrote \.cursor\/hooks\.json/);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, ".cursor/hooks.json"), "utf8")), { version: 1, hooks: { stop: [{ command: "npx --no-install diffci agent-stop --agent cursor", loop_limit: 3 }] } });
      writeAgentStopHook(dir, "codex", "npx --no-install diffci");
      assert.equal(JSON.parse(readFileSync(join(dir, ".codex/hooks.json"), "utf8")).hooks.Stop[0].hooks[0].command, "npx --no-install diffci agent-stop --agent codex");

      // Copilot: agentStop in .github/hooks/diffci.json, with bash and powershell commands; other hooks kept.
      mkdirSync(join(dir, ".github/hooks"), { recursive: true });
      writeFileSync(join(dir, ".github/hooks/diffci.json"), JSON.stringify({ version: 1, hooks: {
        agentStop: [{ type: "command", bash: "./notify.sh" }, { type: "command", bash: "npx --yes \"@diffci.com/diffci@0.3.1\" agent-stop --agent copilot" }],
        sessionStart: [{ type: "command", bash: "./start.sh" }],
      } }));
      assert.match(writeAgentStopHook(dir, "copilot", "npx --no-install diffci"), /updated \.github\/hooks\/diffci\.json \(DiffCI stop hook\)/);
      const copilot = "npx --no-install diffci agent-stop --agent copilot";
      assert.deepEqual(JSON.parse(readFileSync(join(dir, ".github/hooks/diffci.json"), "utf8")), { version: 1, hooks: {
        agentStop: [{ type: "command", bash: "./notify.sh" }, { type: "command", bash: copilot, powershell: copilot, timeoutSec: 1200 }],
        sessionStart: [{ type: "command", bash: "./start.sh" }],
      } });
      assert.match(writeAgentStopHook(dir, "copilot", "npx --no-install diffci"), /kept .*current/);

      writeFileSync(join(dir, ".codex/hooks.json"), "{ broken");
      assert.match(writeAgentStopHook(dir, "codex", "npx --no-install diffci"), /kept .*not a JSON object/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("diffci agent-stop", () => {
  function fixture(): string {
    const dir = mkdtempSync(join(tmpdir(), "diffci-agent-stop-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init", "--quiet");
    git("config", "user.email", "test@diffci.local");
    git("config", "user.name", "Test");
    const write = (path: string, contents: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), contents); };
    write("package.json", JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }));
    write("tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowJs: true }, include: ["src", "test"] }));
    write("src/a.js", "export const a = () => 1;\n");
    write("test/a.test.js", "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../src/a.js'; test('a', () => assert.equal(a(), 1));\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "initial");
    return dir;
  }
  const env = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "NODE_TEST_CONTEXT" && !name.startsWith("GITHUB_") && name !== "CI"));
  const stop = (dir: string, agent: string, payload: object, extra: Record<string, string> = {}, preload?: string, timeout = 600_000) => spawnSync(process.execPath,
    [...(preload ? ["--require", preload] : []), "--import", "tsx", CLI, "agent-stop", "--agent", agent],
    { cwd: ROOT, encoding: "utf8", timeout, input: JSON.stringify(payload), env: { ...env(), DO_NOT_TRACK: "1", ...extra } });

  function usagePreload(dir: string): string {
    const preload = join(dir, "capture-usage.cjs");
    writeFileSync(preload, [
      'const { appendFileSync } = require("node:fs");',
      "globalThis.fetch = (_url, init) => {",
      '  appendFileSync(process.env.DIFFCI_USAGE_CAPTURE, String(init?.body) + "\\n");',
      "  return new Promise(() => {});",
      "};",
    ].join("\n"));
    return preload;
  }

  it("asks the agent to fix a failing change, gives up after the maximum, and passes once fixed", () => {
    const dir = fixture();
    try {
      writeFileSync(join(dir, "src/a.js"), "export const a = () => 2;\n");
      const payload = { session_id: "s1", cwd: join(dir, "src"), hook_event_name: "Stop", stop_hook_active: false };
      const first = stop(dir, "claude", payload, { DIFFCI_AGENT_HOOK_MAX: "2" });
      assert.equal(first.status, 0, first.stderr);
      const blocked = JSON.parse(first.stdout);
      assert.equal(blocked.decision, "block");
      assert.match(blocked.reason, /attempt 1 of 2/);

      assert.equal(JSON.parse(stop(dir, "claude", payload, { DIFFCI_AGENT_HOOK_MAX: "2" }).stdout).decision, "block");
      const handedBack = JSON.parse(stop(dir, "claude", payload, { DIFFCI_AGENT_HOOK_MAX: "2" }).stdout);
      assert.equal(handedBack.decision, undefined);
      assert.match(handedBack.systemMessage, /over to you/);

      writeFileSync(join(dir, "src/a.js"), "export const a = () => 1; // fixed\n");
      assert.equal(stop(dir, "claude", payload, { DIFFCI_AGENT_HOOK_MAX: "2" }).stdout.trim(), "{}");
      assert.equal(stop(dir, "cursor", { conversation_id: "c1", workspace_roots: [dir], loop_count: 0 }, { DIFFCI_AGENT_HOOK_MAX: "2" }).stdout.trim(), "{}");
      assert.equal(stop(dir, "codex", payload, { DIFFCI_AGENT_HOOK: "0" }).stdout.trim(), "{}");
      assert.equal(stop(dir, "copilot", { sessionId: "p1", cwd: dir, stopReason: "end_turn", stop_hook_active: false }).stdout.trim(), "{}");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts a hook verification by agent without delaying the hook, and honors usage opt-outs", () => {
    const dir = fixture();
    const telemetry = mkdtempSync(join(tmpdir(), "diffci-agent-usage-"));
    const capture = join(telemetry, "usage.jsonl");
    try {
      writeFileSync(join(dir, "src/a.js"), "export const a = () => 2;\n");
      const payload = { session_id: "usage", cwd: dir, hook_event_name: "Stop", stop_hook_active: false };
      const shared = { DO_NOT_TRACK: "0", DIFFCI_TELEMETRY_HOME: telemetry, DIFFCI_USAGE_CAPTURE: capture };
      // "Without delaying": the send never answers here, so a hook that waited on it would take its 3 s send timeout
      // or longer. Timed against the same run with counting off, not a wall-clock limit: under a loaded full suite the
      // run alone took over 15 s and failed three release pushes (2026-12-11).
      const quietStarted = Date.now();
      const quiet = stop(dir, "codex", payload, { ...shared, DO_NOT_TRACK: "1", DIFFCI_USAGE_CAPTURE: join(telemetry, "quiet.jsonl") }, usagePreload(telemetry), 300_000);
      const quietMs = Date.now() - quietStarted;
      assert.equal(quiet.status, 0, quiet.stderr);
      const countedStarted = Date.now();
      const counted = stop(dir, "codex", payload, shared, usagePreload(telemetry), 300_000);
      const countedMs = Date.now() - countedStarted;
      assert.equal(counted.status, 0, counted.stderr);
      assert.ok(countedMs < quietMs * 1.5 + 2_500, `counting usage delayed the hook: ${countedMs} ms against ${quietMs} ms without it`);
      const signals = readFileSync(capture, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(signals.length, 1);
      const [signal] = signals;
      assert.deepEqual({ command: signal.command, outcome: signal.outcome, client: signal.client },
        { command: "verify", outcome: "failed", client: "codex" });
      assert.equal(signal.mode, "selective");

      const suppressed = join(telemetry, "suppressed.jsonl");
      const optOuts: readonly Record<string, string>[] = [{ DO_NOT_TRACK: "1" }, { DO_NOT_TRACK: "0", DIFFCI_SHARE_USAGE: "0" }];
      for (const extra of optOuts) {
        const result = stop(dir, "codex", payload, { ...shared, ...extra, DIFFCI_USAGE_CAPTURE: suppressed }, usagePreload(telemetry), 300_000);
        assert.equal(result.status, 0, result.stderr);
      }
      assert.equal(existsSync(suppressed), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(telemetry, { recursive: true, force: true });
    }
  });
});
