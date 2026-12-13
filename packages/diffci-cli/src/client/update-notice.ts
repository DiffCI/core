import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { preferencePath } from "./telemetry.js";

/**
 * "A newer DiffCI is available" notice. Interactive local runs only, the same gates as the feedback prompts plus
 * DO_NOT_TRACK and DIFFCI_NO_SEND; at most one lookup a day per machine (~/.diffci/update-check.json, next to
 * telemetry.json). The lookup is one anonymous GET of the package's `latest` dist-tag from the public npm registry:
 * no repository, installation ID or other data is sent. A failed or slow lookup is silent and never changes a
 * command's outcome.
 */
export const PACKAGE_NAME = "@diffci.com/diffci";
export const REGISTRY_LATEST_URL = "https://registry.npmjs.org/@diffci.com%2Fdiffci/latest";
const INTERVAL_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 1500;
type Flags = Record<string, string | boolean>;
type Fetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export interface UpdateCheckState { checkedAt: number; latestVersion?: string }

function statePath(env: NodeJS.ProcessEnv): string {
  return join(dirname(preferencePath(env)), "update-check.json");
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function readUpdateCheckState(env: NodeJS.ProcessEnv): UpdateCheckState | undefined {
  try {
    const value = JSON.parse(readFileSync(statePath(env), "utf8")) as Record<string, unknown>;
    if (typeof value.checkedAt !== "number") return undefined;
    return { checkedAt: value.checkedAt, ...(typeof value.latestVersion === "string" && SEMVER.test(value.latestVersion) ? { latestVersion: value.latestVersion } : {}) };
  } catch { return undefined; }
}

function writeUpdateCheckState(env: NodeJS.ProcessEnv, state: UpdateCheckState): void {
  try {
    const path = statePath(env);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch { /* A read-only home only means the check may repeat. */ }
}

/** True when `latest` is a higher release than `current`; pre-releases and unparsable versions never count. */
export function isNewerVersion(latest: string, current: string): boolean {
  const a = SEMVER.exec(latest);
  const b = SEMVER.exec(current.replace(/[-+].*$/, ""));
  if (!a || !b) return false;
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/** Whether this run may look up the latest version: interactive, not CI/MCP/--json/--quiet, opted in, and not checked in the last day. */
export function shouldCheckForUpdate(flags: Flags, env: NodeJS.ProcessEnv, interactive: boolean, now = Date.now()): boolean {
  if (!interactive || flags.json === true || flags.quiet === true) return false;
  if (env.CI || env.GITHUB_ACTIONS || env.DIFFCI_MCP === "1" || env.DIFFCI_NO_FEEDBACK_PROMPT === "1" || env.NODE_TEST_CONTEXT) return false;
  const doNotTrack = env.DO_NOT_TRACK;
  if (doNotTrack !== undefined && doNotTrack !== "" && doNotTrack !== "0" && doNotTrack.toLowerCase() !== "false") return false;
  if (env.DIFFCI_NO_SEND === "1") return false;
  const last = readUpdateCheckState(env)?.checkedAt;
  return !(typeof last === "number" && now - last >= 0 && now - last < INTERVAL_MS);
}

/** The registry's `latest` version, or undefined on any failure or after the timeout. Never throws. */
export async function fetchLatestVersion(fetchImpl: Fetch = globalThis.fetch as unknown as Fetch, timeoutMs = TIMEOUT_MS): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const lookup = (async () => {
      const response = await fetchImpl(REGISTRY_LATEST_URL, { signal: controller.signal, headers: { accept: "application/json" } });
      if (!response.ok) return undefined;
      const version = (await response.json() as { version?: unknown }).version;
      return typeof version === "string" && SEMVER.test(version) ? version : undefined;
    })();
    // Also bounds a fetch implementation that ignores the abort signal.
    const timeout = new Promise<undefined>((resolve) => { controller.signal.addEventListener("abort", () => resolve(undefined)); });
    return await Promise.race([lookup, timeout]);
  } catch { return undefined; } finally { clearTimeout(timer); }
}

export function formatUpdateNotice(latest: string, current: string): string {
  return `DiffCI ${latest} is available (this is ${current}): npx ${PACKAGE_NAME}@latest <command>, or npm i -g ${PACKAGE_NAME}@latest. `
    + "Checked daily; DIFFCI_NO_FEEDBACK_PROMPT=1 hides it.";
}

/**
 * Starts the daily lookup when this run qualifies and resolves to the notice line, or undefined. Start it before the
 * command runs and await it after, so the lookup overlaps the command's own work. The check time is saved whether or
 * not the lookup succeeds, so an offline machine pays the timeout at most once a day.
 */
export async function checkForUpdate(options: {
  flags: Flags; env: NodeJS.ProcessEnv; interactive: boolean; currentVersion: string; now?: number; fetchImpl?: Fetch; timeoutMs?: number;
}): Promise<string | undefined> {
  try {
    const now = options.now ?? Date.now();
    if (!shouldCheckForUpdate(options.flags, options.env, options.interactive, now)) return undefined;
    const previous = readUpdateCheckState(options.env);
    // Save the time before the lookup, so concurrent runs do not all look it up.
    writeUpdateCheckState(options.env, { checkedAt: now, ...(previous?.latestVersion ? { latestVersion: previous.latestVersion } : {}) });
    const fetched = await fetchLatestVersion(options.fetchImpl, options.timeoutMs);
    if (fetched) writeUpdateCheckState(options.env, { checkedAt: now, latestVersion: fetched });
    const latest = fetched ?? previous?.latestVersion;
    return latest && isNewerVersion(latest, options.currentVersion) ? formatUpdateNotice(latest, options.currentVersion) : undefined;
  } catch { return undefined; }
}
