import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";

import type { CheckChange } from "./gate-checks.js";

/** A `uses:` value changed by this range. Input values are intentionally never retained in receipts. */
export interface ChangedUsesReference {
  file: string;
  job?: string;
  step?: number;
  uses: string;
  inputs: string[];
}

export interface CiConfigCheck {
  id: "ci-config:actionlint" | "ci-config:uses";
  kind: "lint" | "script";
  command: string;
  reason: string;
  /** Internal rather than a shell command: resolves refs without interpolating their untrusted text. */
  uses?: ChangedUsesReference[];
}

type RecordValue = Record<string, unknown>;

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const ACTION = /(?:^|\/)action\.ya?ml$/i;

function isRecord(value: unknown): value is RecordValue {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseDocument(text: string | undefined): RecordValue | undefined {
  if (text === undefined) return undefined;
  try {
    const document = parse(text);
    return isRecord(document) ? document : undefined;
  } catch { return undefined; }
}

function inputNames(value: unknown): string[] {
  return isRecord(value) ? Object.keys(value).sort() : [];
}

function workflowReferences(document: RecordValue | undefined, file: string): ChangedUsesReference[] {
  if (!document || !isRecord(document.jobs)) return [];
  const result: ChangedUsesReference[] = [];
  for (const [job, value] of Object.entries(document.jobs)) {
    if (!isRecord(value)) continue;
    if (typeof value.uses === "string") result.push({ file, job, uses: value.uses, inputs: inputNames(value.with) });
    if (!Array.isArray(value.steps)) continue;
    value.steps.forEach((step, index) => {
      if (isRecord(step) && typeof step.uses === "string") result.push({ file, job, step: index + 1, uses: step.uses, inputs: inputNames(step.with) });
    });
  }
  return result;
}

function actionReferences(document: RecordValue | undefined, file: string): ChangedUsesReference[] {
  const runs = document && isRecord(document.runs) ? document.runs : undefined;
  if (!runs || !Array.isArray(runs.steps)) return [];
  const result: ChangedUsesReference[] = [];
  runs.steps.forEach((step, index) => {
    if (isRecord(step) && typeof step.uses === "string") result.push({ file, step: index + 1, uses: step.uses, inputs: inputNames(step.with) });
  });
  return result;
}

function references(path: string, text: string | undefined): ChangedUsesReference[] {
  const document = parseDocument(text);
  return WORKFLOW.test(path) ? workflowReferences(document, path)
    : ACTION.test(path) ? actionReferences(document, path)
      : [];
}

function referenceKey(reference: ChangedUsesReference): string {
  return `${reference.job ?? ""}\0${reference.step ?? 0}`;
}

function signature(reference: ChangedUsesReference): string {
  return `${reference.uses}\0${reference.inputs.join("\0")}`;
}

function git(repoPath: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repoPath, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
}

function changedPaths(repoPath: string, change: CheckChange): Array<{ path: string; deleted: boolean }> {
  const fields = git(repoPath, ["diff", "--name-status", "--no-renames", "-z", change.baseSha, change.headSha]).split("\0").filter(Boolean);
  const result: Array<{ path: string; deleted: boolean }> = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = fields[index]!;
    result.push({ path: fields[index + 1]!, deleted: status === "D" });
  }
  return result;
}

function readAt(repoPath: string, sha: string, path: string): string | undefined {
  try { return git(repoPath, ["show", `${sha}:${path}`]); } catch { return undefined; }
}

function readCurrent(repoPath: string, path: string): string | undefined {
  try { return readFileSync(join(repoPath, path), "utf8"); } catch { return undefined; }
}

/** `actionlint` is run through the regular command runner, so do not interpolate an unusual Git path. */
function actionlintSafePath(path: string): boolean {
  return /^[A-Za-z0-9_./-]+$/.test(path);
}

/**
 * The cheap local gates for a changed CI configuration. `actionlint` is genuinely optional: a missing
 * executable does not make a local verification fail when CI is the only place it is installed.
 */
export function discoverCiConfigChecks(
  repoPath: string,
  change: CheckChange | undefined,
  hasProgram: (name: string) => boolean,
): CiConfigCheck[] {
  if (!change) return [];
  let changed: Array<{ path: string; deleted: boolean }>;
  try { changed = changedPaths(repoPath, change); } catch { return []; }
  const workflows = changed.filter(({ path, deleted }) => !deleted && WORKFLOW.test(path) && existsSync(join(repoPath, path))).map(({ path }) => path);
  const collected: ChangedUsesReference[] = [];
  for (const { path, deleted } of changed) {
    if ((!WORKFLOW.test(path) && !ACTION.test(path)) || deleted) continue;
    const before = references(path, readAt(repoPath, change.baseSha, path));
    const after = references(path, readCurrent(repoPath, path));
    const previous = new Map(before.map((reference) => [referenceKey(reference), signature(reference)]));
    collected.push(...after.filter((reference) => previous.get(referenceKey(reference)) !== signature(reference)));
  }
  const checks: CiConfigCheck[] = [];
  // An unsafe path is intentionally left to CI rather than quoted for one shell and accidentally
  // expanded by another. This check is optional; safety of the developer's checkout comes first.
  if (workflows.length > 0 && workflows.every(actionlintSafePath) && hasProgram("actionlint")) {
    checks.push({
      id: "ci-config:actionlint",
      kind: "lint",
      command: `actionlint ${workflows.join(" ")}`,
      reason: `actionlint checks ${workflows.length} changed GitHub Actions workflow file(s)`,
    });
  }
  const changedReferences = Array.from(new Map(collected.map((reference) => [
    `${reference.file}\0${reference.job ?? ""}\0${reference.step ?? 0}\0${reference.uses}\0${reference.inputs.join("\0")}`,
    reference,
  ])).values());
  if (changedReferences.length > 0) {
    checks.push({
      id: "ci-config:uses",
      kind: "script",
      command: "diffci internal: resolve changed CI uses references",
      reason: `resolve ${changedReferences.length} changed GitHub Actions uses: reference(s) and their declared inputs`,
      uses: changedReferences,
    });
  }
  return checks;
}

export interface UsesResolution {
  ok: boolean;
  message: string;
  /** The caller's verification budget expired while a remote ref was being resolved. */
  timedOut?: boolean;
}

export type RemoteUsesResolver = (repository: string, ref: string, path: string | undefined, inputs: readonly string[], timeoutMs?: number) => UsesResolution;

function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.includes(`${sep}..${sep}`));
}

function localTarget(repoPath: string, uses: string): string | undefined {
  if (!uses.startsWith("./")) return undefined;
  const target = resolve(repoPath, uses.slice(2));
  return within(repoPath, target) ? target : undefined;
}

function declaredInputsText(text: string | undefined): RecordValue | undefined {
  const document = parseDocument(text);
  if (!document) return undefined;
  const workflowCall = isRecord(document.on) && isRecord(document.on.workflow_call) ? document.on.workflow_call
    : isRecord(document["true"]) && isRecord(document["true"].workflow_call) ? document["true"].workflow_call
      : undefined;
  if (workflowCall) return isRecord(workflowCall.inputs) ? workflowCall.inputs : {};
  return isRecord(document.inputs) ? document.inputs : {};
}

function declaredInputs(path: string): RecordValue | undefined {
  try { return declaredInputsText(readFileSync(path, "utf8")); } catch { return undefined; }
}

function inputMismatch(uses: string, inputs: readonly string[], declared: RecordValue): UsesResolution | undefined {
  const unknown = inputs.filter((name) => !Object.hasOwn(declared, name));
  if (unknown.length) return { ok: false, message: `${uses} receives undeclared input(s): ${unknown.join(", ")}` };
  const missing = Object.entries(declared).filter(([, value]) => isRecord(value) && value.required === true).map(([name]) => name).filter((name) => !inputs.includes(name));
  if (missing.length) return { ok: false, message: `${uses} is missing required input(s): ${missing.join(", ")}` };
  return undefined;
}

function resolveLocalUses(repoPath: string, reference: ChangedUsesReference): UsesResolution {
  const target = localTarget(repoPath, reference.uses);
  if (!target) return { ok: false, message: `${reference.uses} is not a repository-local action path` };
  const candidates = /\.ya?ml$/i.test(target)
    ? [target]
    : [join(target, "action.yml"), join(target, "action.yaml")];
  const manifest = candidates.find(existsSync);
  if (!manifest) return { ok: false, message: `${reference.uses} does not name an existing local action or reusable workflow` };
  const inputs = declaredInputs(manifest);
  if (!inputs) return { ok: false, message: `${reference.uses} has an unreadable action/workflow manifest` };
  const mismatch = inputMismatch(reference.uses, reference.inputs, inputs);
  if (mismatch) return mismatch;
  return { ok: true, message: `${reference.uses} and its declared inputs resolve locally` };
}

function remoteTarget(uses: string): { repository: string; path?: string; ref: string } | undefined {
  const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(\/[^\s@]+)?@([^\s@]+)$/.exec(uses);
  const path = match?.[2]?.slice(1);
  return match && (!path || /^[A-Za-z0-9_./-]+$/.test(path)) ? { repository: match[1]!, ...(path ? { path } : {}), ref: match[3]! } : undefined;
}

function commandTimedOut(result: ReturnType<typeof spawnSync>): boolean {
  return result.error?.name === "AbortError" || (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || result.signal === "SIGTERM";
}

function commandDetail(result: ReturnType<typeof spawnSync>): string {
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return result.error?.message || output.split(/\r?\n/).at(-1) || `git exited ${String(result.status)}`;
}

/**
 * Resolve a remote action/reusable-workflow ref and its target manifest without a shell. The partial
 * fetch reads only the needed metadata/blob where the server supports it; every child gets the remaining
 * verify budget, so this check cannot outlive `--timeout-ms`.
 */
export function resolveRemoteUses(repository: string, ref: string, path: string | undefined, inputs: readonly string[], timeoutMs = 20_000): UsesResolution {
  if (timeoutMs <= 0) return { ok: false, timedOut: true, message: `${repository}@${ref} was not resolved before the verification time limit` };
  const started = Date.now();
  const remaining = () => Math.max(0, Math.min(20_000, timeoutMs - (Date.now() - started)));
  const run = (args: string[]) => spawnSync("git", args, { encoding: "utf8", windowsHide: true, timeout: Math.max(1, remaining()), maxBuffer: 4 * 1024 * 1024 });
  const url = `https://github.com/${repository}.git`;
  // A listing names only branch tips and tags, so it cannot tell whether a commit exists: a pin to an older
  // commit, or to one behind an annotated tag, is missing from it. For a full SHA the fetch below decides.
  const pinned = /^[a-f0-9]{40}$/i.test(ref);
  if (!pinned) {
    const listed = run(["ls-remote", "--exit-code", "--refs", url, ref]);
    if (commandTimedOut(listed)) return { ok: false, timedOut: true, message: `${repository}@${ref} was not resolved before the verification time limit` };
    if (listed.status !== 0 || !listed.stdout?.trim()) return { ok: false, message: `${repository}@${ref} does not resolve (${commandDetail(listed)})` };
  }

  const temporary = mkdtempSync(join(tmpdir(), "diffci-ci-uses-"));
  try {
    const initialized = run(["init", "--bare", temporary]);
    if (commandTimedOut(initialized)) return { ok: false, timedOut: true, message: `${repository}@${ref} was not prepared before the verification time limit` };
    if (initialized.status !== 0) return { ok: false, message: `${repository}@${ref} could not be prepared (${commandDetail(initialized)})` };
    const fetched = run(["-C", temporary, "fetch", "--depth=1", "--filter=blob:limit=262144", url, ref]);
    if (commandTimedOut(fetched)) return { ok: false, timedOut: true, message: `${repository}@${ref} was not fetched before the verification time limit` };
    if (fetched.status !== 0) return { ok: false, message: `${repository}@${ref} ${pinned ? "does not resolve" : "could not be fetched"} (${commandDetail(fetched)})` };
    // A reusable workflow names its YAML file directly; a composite action names a directory whose
    // manifest is action.yml/action.yaml.
    const candidates = path
      ? /\.ya?ml$/i.test(path) ? [path] : [`${path}/action.yml`, `${path}/action.yaml`]
      : ["action.yml", "action.yaml"];
    let manifest: string | undefined;
    let target: string | undefined;
    for (const candidate of candidates) {
      if (remaining() <= 0) return { ok: false, timedOut: true, message: `${repository}@${ref} was not read before the verification time limit` };
      const shown = run(["-C", temporary, "show", `FETCH_HEAD:${candidate}`]);
      if (commandTimedOut(shown)) return { ok: false, timedOut: true, message: `${repository}@${ref} was not read before the verification time limit` };
      if (shown.status === 0) { manifest = shown.stdout ?? ""; target = candidate; break; }
    }
    if (manifest === undefined) return { ok: false, message: `${repository}@${ref} does not contain ${path ?? "action.yml or action.yaml"}` };
    const declared = declaredInputsText(manifest);
    if (!declared) return { ok: false, message: `${repository}@${ref}/${target} is not a readable action/workflow manifest` };
    const mismatch = inputMismatch(`${repository}${path ? `/${path}` : ""}@${ref}`, inputs, declared);
    if (mismatch) return mismatch;
    return { ok: true, message: `${repository}${path ? `/${path}` : ""}@${ref} and its declared inputs resolve` };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** Validates changed refs synchronously so it can be a normal verify gate check. */
export function validateChangedUses(
  repoPath: string,
  references: readonly ChangedUsesReference[],
  resolveRemote: RemoteUsesResolver = resolveRemoteUses,
  timeoutMs = 20_000,
): UsesResolution {
  const errors: string[] = [];
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (const reference of references) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, timedOut: true, message: "CI uses: references were not resolved before the verification time limit" };
    const result = reference.uses.startsWith("./")
      ? resolveLocalUses(repoPath, reference)
      : (() => {
          const remote = remoteTarget(reference.uses);
          return remote ? resolveRemote(remote.repository, remote.ref, remote.path, reference.inputs, remaining) : { ok: false, message: `${reference.uses} is not a supported GitHub action or reusable-workflow reference` };
        })();
    if (result.timedOut) return { ok: false, timedOut: true, message: `${reference.file}${reference.job ? `#${reference.job}` : ""}${reference.step ? ` step ${reference.step}` : ""}: ${result.message}` };
    if (!result.ok) errors.push(`${reference.file}${reference.job ? `#${reference.job}` : ""}${reference.step ? ` step ${reference.step}` : ""} (${reference.uses}): ${result.message}`);
  }
  return errors.length ? { ok: false, message: errors.join("\n") } : { ok: true, message: `resolved ${references.length} changed CI uses: reference(s)` };
}
