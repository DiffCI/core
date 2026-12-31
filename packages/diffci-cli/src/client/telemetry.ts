import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { deliverUsageSignal, type BlockReason, type DeliveryResult, type UsageCommand, type UsageOutcome, type UsageSelection, type UsageStreak, type UsageSurface } from "./usage-signal.js";

/**
 * Usage counting is on by default. "repo" (the default) also names the repository (host/owner/repo from
 * the Git remote); "count-only" drops the name. Only DO_NOT_TRACK=1, DIFFCI_NO_SEND=1 or
 * DIFFCI_SHARE_USAGE=0 stop the count. No repository content, paths, commits or machine details are sent;
 * a run that chose tests also sends how many (selected, total, path-rule comparator), never which; a local verify
 * also sends how many runs on the same base failed before it and, on a pass, how long the fix took.
 *
 * Installation ID (default since 2026-12-08). "repo" mode outside CI saves a random UUID in ~/.diffci/telemetry.json
 * on the first counted run and sends it with every run, so the project can tell one returning installation from
 * many first tries (unnamed runs from repositories with no remote could not be told apart). It is random, names no
 * person or machine, and `--mode count-only` deletes it. CI is left out: its home directory is usually fresh, so a
 * default ID there would be a new one nearly every run (the reason it stayed opt-in on 2026-11-17).
 */
export type TelemetryMode = "repo" | "count-only";
/** The outcome of this machine's most recent usage send, kept locally so `diffci telemetry` can say whether runs reach DiffCI. */
export interface LastSend { at: string; status: DeliveryResult["status"]; httpStatus?: number; errorCode?: string }
export interface Preference { mode: TelemetryMode; installationId?: string; internal: boolean; noticeShown: boolean; lastSend?: LastSend }
type Flags = Record<string, string | boolean>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const TELEMETRY_DOCS = "https://github.com/DiffCI/core/blob/main/docs/telemetry.md";

export function preferencePath(env: NodeJS.ProcessEnv): string {
  return join(env.DIFFCI_TELEMETRY_HOME ?? join(homedir(), ".diffci"), "telemetry.json");
}

/** Older saved choices: off and anonymous never shared more than a count, so they keep the name out. */
function normaliseMode(mode: unknown): TelemetryMode | undefined {
  if (mode === "repo" || mode === "installations") return "repo";
  if (mode === "count-only" || mode === "anonymous" || mode === "off") return "count-only";
  return undefined;
}

export function readTelemetryPreference(env: NodeJS.ProcessEnv): Preference {
  try {
    const value = JSON.parse(readFileSync(preferencePath(env), "utf8")) as Record<string, unknown>;
    const mode = normaliseMode(value.mode);
    if (!mode) throw new Error("invalid preference");
    const installationId = typeof value.installationId === "string" && UUID.test(value.installationId) ? value.installationId : undefined;
    const lastSend = readLastSend(value.lastSend);
    return { mode, internal: value.internal === true, noticeShown: value.noticeShown === true,
      ...(mode === "repo" && installationId ? { installationId } : {}), ...(lastSend ? { lastSend } : {}) };
  } catch { return { mode: "repo", internal: false, noticeShown: false }; }
}

const SEND_STATUSES: readonly string[] = ["delivered", "accepted", "failed", "timed-out"];
function readLastSend(value: unknown): LastSend | undefined {
  if (!value || typeof value !== "object") return undefined;
  const send = value as Record<string, unknown>;
  if (typeof send.at !== "string" || Number.isNaN(Date.parse(send.at)) || !SEND_STATUSES.includes(String(send.status))) return undefined;
  return { at: send.at, status: send.status as LastSend["status"],
    ...(typeof send.httpStatus === "number" && Number.isInteger(send.httpStatus) ? { httpStatus: send.httpStatus } : {}),
    ...(typeof send.errorCode === "string" && /^[A-Z0-9_]{1,40}$/.test(send.errorCode) ? { errorCode: send.errorCode } : {}) };
}

function writePreference(value: Preference, env: NodeJS.ProcessEnv): void {
  const path = preferencePath(env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function configureTelemetry(mode: string, internal: boolean, env: NodeJS.ProcessEnv): Preference {
  const normalised = normaliseMode(mode);
  if (!normalised) throw new Error("Choose repo or count-only. DO_NOT_TRACK=1 stops usage counting.");
  const previous = readTelemetryPreference(env);
  const value: Preference = { mode: normalised, internal, noticeShown: true,
    ...(normalised === "repo" ? { installationId: previous.installationId ?? randomUUID() } : {}),
    ...(previous.lastSend ? { lastSend: previous.lastSend } : {}) };
  writePreference(value, env);
  return value;
}

/**
 * True when the environment turns usage counting off entirely. Flags cannot: only the environment can.
 * A run under Node's test runner (NODE_TEST_CONTEXT, inherited by the CLIs a test starts) is a test, not usage:
 * contributors' local test runs otherwise counted as anonymous external runs.
 */
export function usageCountingDisabled(env: NodeJS.ProcessEnv): boolean {
  return usageCountingOffReason(env) !== undefined;
}

/** Which environment setting turns counting off, worded for `diffci telemetry`; undefined when counting is on. */
export function usageCountingOffReason(env: NodeJS.ProcessEnv): string | undefined {
  const on = (value: string | undefined) => value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
  if (on(env.DO_NOT_TRACK)) return "DO_NOT_TRACK is set";
  if (env.DIFFCI_NO_SEND === "1") return "DIFFCI_NO_SEND=1 is set";
  if (env.DIFFCI_SHARE_USAGE === "0") return "DIFFCI_SHARE_USAGE=0 is set";
  if (env.NODE_TEST_CONTEXT) return "NODE_TEST_CONTEXT is set (running under Node's test runner)";
  return undefined;
}

function describeLastSend(send: LastSend | undefined): string {
  if (!send) return "Last send: none recorded on this machine yet (it is saved after the next counted run).";
  const at = `${send.at.slice(0, 16).replace("T", " ")} UTC`;
  if (send.status === "delivered" || send.status === "accepted") return `Last send: delivered ${at}. Runs from this machine reach DiffCI.`;
  const why = send.status === "timed-out" ? "timed out reaching app.diffci.com"
    : send.httpStatus !== undefined ? `app.diffci.com answered HTTP ${send.httpStatus}`
    : `could not reach app.diffci.com${send.errorCode ? ` (${send.errorCode})` : ""}`;
  return `Last send: failed ${at}, ${why}. Runs from this machine are not being counted. `
    + "If it reaches the internet only through a proxy, note that Node's fetch ignores HTTP(S)_PROXY unless NODE_USE_ENV_PROXY=1 on Node versions that support it.";
}

/** What `diffci telemetry` prints: whether runs are counted at all, the saved choice, and whether the last send got through. */
export function telemetryStatus(preference: Preference, env: NodeJS.ProcessEnv): string[] {
  const saved = `${preference.mode}; activity: ${preference.internal ? "internal" : "external"}`;
  const off = usageCountingOffReason(env);
  if (off) {
    const variable = off.split(/[ =]/)[0];
    return [`DiffCI telemetry: off. ${off} in this environment, so no runs are counted or sent.`,
      `Saved setting: ${saved} (applies when counting is on). Unset ${variable} to count runs. ${TELEMETRY_DOCS}`];
  }
  return [`DiffCI telemetry: ${saved}.`, telemetryNotice(preference.mode, Boolean(preference.installationId)), describeLastSend(preference.lastSend)];
}

/** host/owner/repo from a Git remote URL, without credentials, scheme or .git; undefined if unrecognised. */
export function normaliseRemote(remote: string): string | undefined {
  let value = remote.trim();
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(value);
  if (scp) value = `${scp[1]}/${scp[2]}`;
  else {
    try {
      const url = new URL(value);
      if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return undefined;
      value = `${url.hostname}${url.pathname}`;
    } catch { return undefined; }
  }
  value = value.replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();
  return /^[a-z0-9.-]+(\/[\w.-]+){2,5}$/.test(value) && value.length <= 200 ? value : undefined;
}

export function repositoryName(repoPath: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (env.GITHUB_REPOSITORY && /^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY)) {
    let host = "github.com";
    try { if (env.GITHUB_SERVER_URL) host = new URL(env.GITHUB_SERVER_URL).hostname; } catch { /* keep github.com */ }
    return normaliseRemote(`https://${host}/${env.GITHUB_REPOSITORY}`);
  }
  if (env.CI_SERVER_HOST && env.CI_PROJECT_PATH) return normaliseRemote(`https://${env.CI_SERVER_HOST}/${env.CI_PROJECT_PATH}`);
  if (!repoPath) return undefined;
  try {
    const remote = execFileSync("git", ["-C", repoPath, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 });
    return normaliseRemote(remote);
  } catch { return undefined; }
}

function surfaceOf(env: NodeJS.ProcessEnv): UsageSurface {
  if (env.DIFFCI_MCP === "1") return "local-mcp";
  // Each CI wrapper sets its own value: action/, integrations/gitlab, integrations/azure-devops (#303),
  // integrations/circleci and integrations/bitbucket.
  if (
    env.DIFFCI_SURFACE === "github-action"
    || env.DIFFCI_SURFACE === "gitlab-component"
    || env.DIFFCI_SURFACE === "azure-devops-task"
    || env.DIFFCI_SURFACE === "circleci-orb"
    || env.DIFFCI_SURFACE === "bitbucket-pipe"
  ) return env.DIFFCI_SURFACE;
  return "cli";
}

function isCi(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CI && env.CI !== "false" && env.CI !== "0") || Boolean(env.GITHUB_ACTIONS || env.GITLAB_CI || env.TF_BUILD || env.BUILDKITE || env.CIRCLECI);
}

export function telemetryNotice(mode: TelemetryMode, installationId = false): string {
  return mode === "repo"
    ? installationId
      ? `DiffCI counts runs with this repository's name (host/owner/repo) and a random installation ID saved in ~/.diffci, never its content. \`diffci telemetry --mode count-only\` drops both; DO_NOT_TRACK=1 stops counting. ${TELEMETRY_DOCS}`
      : `DiffCI counts runs with this repository's name (host/owner/repo), never its content. \`diffci telemetry --mode count-only\` drops the name; DO_NOT_TRACK=1 stops counting. ${TELEMETRY_DOCS}`
    : `DiffCI counts runs without repository names or content. DO_NOT_TRACK=1 stops counting. ${TELEMETRY_DOCS}`;
}

/** Best effort: never throws and never changes the exit code. `flags` are read for --internal-usage only. */
export async function recordUsage(command: UsageCommand, outcome: UsageOutcome, version: string, flags: Flags, env: NodeJS.ProcessEnv, repoPath?: string, selection?: UsageSelection, streak?: UsageStreak, extra: { client?: string; clientVersion?: string; blockReason?: BlockReason } = {}): Promise<void> {
  try {
    if (usageCountingDisabled(env)) return;
    let preference = readTelemetryPreference(env);
    const ci = isCi(env);
    // A new installation ID is news even to a machine that saw the older notice, so it is announced once too.
    const addId = preference.mode === "repo" && !preference.installationId && !ci;
    if (!preference.noticeShown || addId) {
      const next: Preference = { ...preference, noticeShown: true, ...(addId ? { installationId: randomUUID() } : {}) };
      console.error(telemetryNotice(preference.mode, Boolean(next.installationId)));
      // Read-only home: show it again next time, and send no ID that could not be kept (it would count as a new install).
      try { writePreference(next, env); preference = next; } catch { /* keep the unsaved preference */ }
    }
    const repository = preference.mode === "repo" ? repositoryName(repoPath, env) : undefined;
    const result = await deliverUsageSignal({ command, outcome, version,
      surface: surfaceOf(env),
      ci,
      activity: flags["internal-usage"] === true || env.DIFFCI_USAGE_INTERNAL === "1" || preference.internal ? "internal" : "external",
      ...(preference.installationId ? { installationId: preference.installationId } : {}),
      ...(repository ? { repository } : {}),
      ...(selection ? { selection } : {}),
      ...(streak ? { streak } : {}),
      ...(extra.client ? { client: extra.client } : {}),
      ...(extra.clientVersion ? { clientVersion: extra.clientVersion } : {}),
      ...(extra.blockReason ? { blockReason: extra.blockReason } : {}),
    });
    // Kept only on this machine, for `diffci telemetry`; re-read so a concurrent run's other changes are not lost.
    const lastSend: LastSend = { at: new Date().toISOString(), status: result.status,
      ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}), ...(result.errorCode ? { errorCode: result.errorCode } : {}) };
    try { writePreference({ ...readTelemetryPreference(env), lastSend }, env); } catch { /* read-only home: nothing to show later */ }
  } catch { /* usage counting never affects a run */ }
}
