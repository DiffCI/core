// SPDX-License-Identifier: MIT
/**
 * CI configuration changes have a blind spot that a full local test suite cannot close: a job which
 * does not run for `pull_request` can still fail only after the branch is merged.  This module records
 * that fact without changing test selection or turning it into a global fallback (#361).
 *
 * It deliberately understands only GitHub Actions' small, declarative surface.  Unknown expressions
 * remain unreported rather than guessed at; the normal workflow fallback still protects test selection.
 */
import { posix } from "node:path";
import { parse } from "yaml";

import type { ChangedFile, CiConfigFinding, CiUsesReference } from "./types.js";

type RecordValue = Record<string, unknown>;

const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const ACTION_MANIFEST = /(?:^|\/)action\.ya?ml$/i;

function isRecord(value: unknown): value is RecordValue {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseDocument(text: string | undefined): RecordValue | undefined {
  if (text === undefined) return undefined;
  try {
    const value = parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function jobs(document: RecordValue | undefined): RecordValue {
  return document && isRecord(document.jobs) ? document.jobs : {};
}

function inputNames(value: unknown): string[] {
  return isRecord(value) ? Object.keys(value).sort() : [];
}

function usesInWorkflow(document: RecordValue | undefined, file: string): CiUsesReference[] {
  const references: CiUsesReference[] = [];
  for (const [job, value] of Object.entries(jobs(document))) {
    if (!isRecord(value)) continue;
    if (typeof value.uses === "string") {
      references.push({ file, job, uses: value.uses, inputs: inputNames(value.with) });
    }
    if (!Array.isArray(value.steps)) continue;
    value.steps.forEach((step, index) => {
      if (!isRecord(step) || typeof step.uses !== "string") return;
      references.push({ file, job, step: index + 1, uses: step.uses, inputs: inputNames(step.with) });
    });
  }
  return references;
}

function usesInAction(document: RecordValue | undefined, file: string): CiUsesReference[] {
  const runs = document && isRecord(document.runs) ? document.runs : undefined;
  if (!runs || !Array.isArray(runs.steps)) return [];
  const references: CiUsesReference[] = [];
  runs.steps.forEach((step, index) => {
    if (!isRecord(step) || typeof step.uses !== "string") return;
    references.push({ file, step: index + 1, uses: step.uses, inputs: inputNames(step.with) });
  });
  return references;
}

function referenceLocation(reference: CiUsesReference): string {
  return `${reference.job ?? ""}\0${reference.step ?? 0}`;
}

function referenceSignature(reference: CiUsesReference): string {
  return `${reference.uses}\0${(reference.inputs ?? []).join("\0")}`;
}

function changedReferences(before: readonly CiUsesReference[], after: readonly CiUsesReference[]): CiUsesReference[] {
  const previous = new Map(before.map((reference) => [referenceLocation(reference), referenceSignature(reference)]));
  return after.filter((reference) => previous.get(referenceLocation(reference)) !== referenceSignature(reference));
}

interface TriggerInfo {
  known: boolean;
  events: string[];
  dispatch: boolean;
}

function triggerInfo(document: RecordValue | undefined): TriggerInfo {
  if (!document) return { known: false, events: [], dispatch: false };
  // YAML 1.1 parsers can make `on` a boolean key; yaml's default is 1.2, but accepting both costs
  // nothing and keeps reports correct for documents normalized by another tool.
  const raw = document.on ?? document["true"];
  if (typeof raw === "string") return { known: true, events: [raw], dispatch: raw === "workflow_dispatch" };
  if (Array.isArray(raw) && raw.every((event) => typeof event === "string")) {
    const events = raw as string[];
    return { known: true, events, dispatch: events.includes("workflow_dispatch") };
  }
  if (isRecord(raw)) {
    const events = Object.keys(raw);
    return { known: true, events, dispatch: events.includes("workflow_dispatch") };
  }
  return { known: false, events: [], dispatch: false };
}

function runsOnPullRequest(trigger: TriggerInfo): boolean {
  return trigger.events.includes("pull_request") || trigger.events.includes("pull_request_target");
}

function quoted(value: string): string {
  return value.replace(/^\s*\$\{\{\s*|\s*\}\}\s*$/g, "").trim();
}

/** A narrow proof that a job cannot run for a pull_request event. Unknown expressions remain unknown. */
function jobExclusion(value: unknown): string | undefined {
  if (value === false) return "if: false";
  if (typeof value !== "string") return undefined;
  const condition = quoted(value);
  if (/^false$/i.test(condition)) return "if: false";
  // An explicit PR alternative wins over a conservative fragment such as `push || pull_request`.
  if (/github\.event_name\s*(?:==|===)\s*['"]pull_request(?:_target)?['"]/i.test(condition)) return undefined;
  if (/github\.event_name\s*(?:==|===)\s*['"](?:push|schedule|workflow_dispatch|release|workflow_run)['"]/i.test(condition)
    || /github\.event_name\s*!={1,2}\s*['"]pull_request(?:_target)?['"]/i.test(condition)
    || /github\.ref\s*(?:==|===)\s*['"]refs\/heads\/[^'"]+['"]/i.test(condition)) return `if: ${condition}`;
  return undefined;
}

function sameValue(left: unknown, right: unknown): boolean {
  try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }
}

/** Jobs that the changed workflow definition can alter. A trigger change affects every job. */
function changedJobs(before: RecordValue | undefined, after: RecordValue | undefined): string[] {
  const beforeJobs = jobs(before);
  const afterJobs = jobs(after);
  if (!before || !after) return Object.keys(afterJobs).length ? Object.keys(afterJobs) : Object.keys(beforeJobs);
  const beforeTop = { ...before }; delete beforeTop.jobs; delete beforeTop.name;
  const afterTop = { ...after }; delete afterTop.jobs; delete afterTop.name;
  if (!sameValue(beforeTop, afterTop)) return [...new Set([...Object.keys(beforeJobs), ...Object.keys(afterJobs)])];
  return [...new Set([...Object.keys(beforeJobs), ...Object.keys(afterJobs)])]
    .filter((job) => !sameValue(beforeJobs[job], afterJobs[job]));
}

function workflowName(path: string): string {
  return path.replace(/^\.github\/workflows\//, "");
}

function dispatchCommand(path: string): string {
  return `gh workflow run ${workflowName(path)} --ref <branch>`;
}

function findingsForJobs(
  path: string,
  document: RecordValue | undefined,
  jobNames: readonly string[],
): CiConfigFinding[] {
  if (!document) return [];
  const trigger = triggerInfo(document);
  const noPrTrigger = trigger.known && !runsOnPullRequest(trigger);
  const triggerLabel = trigger.events.length === 1 ? trigger.events[0]! : trigger.events.join(", ") || "an unknown trigger";
  const suggestion = trigger.dispatch ? dispatchCommand(path) : undefined;
  const found: CiConfigFinding[] = [];
  for (const job of jobNames) {
    const value = jobs(document)[job];
    const exclusion = isRecord(value) ? jobExclusion(value.if) : undefined;
    if (!noPrTrigger && !exclusion) continue;
    const target = `job "${workflowName(path)} / ${job}"`;
    const reason = noPrTrigger
      ? `ci-config: ${target} runs only on ${triggerLabel}; this PR does not exercise it`
      : `ci-config: ${target} is skipped on pull_request (${exclusion}); this PR does not exercise it`;
    found.push({ workflow: path, job, trigger: noPrTrigger ? triggerLabel : exclusion!, message: reason, ...(suggestion ? { dispatch_command: suggestion } : {}) });
  }
  return found;
}

function localTarget(uses: string): string | undefined {
  if (!uses.startsWith("./")) return undefined;
  const path = posix.normalize(uses.slice(2));
  return path.startsWith("../") || path === ".." ? undefined : path;
}

function actionDirectory(path: string): string | undefined {
  return ACTION_MANIFEST.test(path) ? posix.dirname(path) : undefined;
}

function currentReferences(path: string, text: string | undefined): CiUsesReference[] {
  const document = parseDocument(text);
  return WORKFLOW_PATH.test(path) ? usesInWorkflow(document, path)
    : ACTION_MANIFEST.test(path) ? usesInAction(document, path)
      : [];
}

export interface CiConfigInspectionInput {
  changes: readonly ChangedFile[];
  /** Reads the path at either endpoint of the range. */
  read: (sha: string, path: string) => string | undefined;
  baseSha: string;
  headSha: string;
  /** Current workflow texts, used only to attribute a changed local action/reusable workflow to callers. */
  headWorkflows?: ReadonlyMap<string, string>;
}

export interface CiConfigInspection {
  findings: CiConfigFinding[];
  uses: CiUsesReference[];
}

/**
 * Inspect the parts of a GitHub Actions change a PR cannot exercise. This is reporting-only: callers
 * retain their normal full fallback for workflow changes.
 */
export function inspectCiConfigChanges(input: CiConfigInspectionInput): CiConfigInspection {
  const findings: CiConfigFinding[] = [];
  const uses: CiUsesReference[] = [];
  const changedLocalTargets = new Set<string>();
  const directFindingKeys = new Set<string>();

  const addFindings = (entries: readonly CiConfigFinding[]) => {
    for (const entry of entries) {
      const key = `${entry.workflow}\0${entry.job}\0${entry.trigger}`;
      if (directFindingKeys.has(key)) continue;
      directFindingKeys.add(key);
      findings.push(entry);
    }
  };

  for (const change of input.changes) {
    const beforePath = change.oldPath ?? change.path;
    const isWorkflow = WORKFLOW_PATH.test(change.path) || WORKFLOW_PATH.test(beforePath);
    const isAction = ACTION_MANIFEST.test(change.path) || ACTION_MANIFEST.test(beforePath);
    if (!isWorkflow && !isAction) continue;
    const before = change.changeType === "added" ? undefined : input.read(input.baseSha, beforePath);
    const after = change.changeType === "deleted" ? undefined : input.read(input.headSha, change.path);
    if (isWorkflow) {
      const beforeDocument = parseDocument(before);
      const afterDocument = parseDocument(after);
      const currentPath = WORKFLOW_PATH.test(change.path) ? change.path : beforePath;
      addFindings(findingsForJobs(currentPath, afterDocument ?? beforeDocument, changedJobs(beforeDocument, afterDocument)));
      uses.push(...changedReferences(usesInWorkflow(beforeDocument, currentPath), usesInWorkflow(afterDocument, currentPath)));
      // A reusable workflow can be called by another workflow at a local path.
      if (WORKFLOW_PATH.test(change.path)) changedLocalTargets.add(change.path);
    }
    if (isAction) {
      uses.push(...changedReferences(currentReferences(beforePath, before), currentReferences(change.path, after)));
      const target = actionDirectory(change.path) ?? actionDirectory(beforePath);
      if (target) changedLocalTargets.add(target);
    }
  }

  // When an action or reusable workflow changes, the PR runs neither its callers nor their jobs unless
  // their caller workflow is PR-triggered. Attribute the same named finding to those callers.
  if (changedLocalTargets.size > 0 && input.headWorkflows) {
    for (const [path, text] of input.headWorkflows) {
      const document = parseDocument(text);
      const callers = usesInWorkflow(document, path).filter((reference) => {
        const target = localTarget(reference.uses);
        return target !== undefined && [...changedLocalTargets].some((changed) => target === changed || target === `${changed}/action.yml` || target === `${changed}/action.yaml`);
      });
      addFindings(findingsForJobs(path, document, [...new Set(callers.flatMap((reference) => reference.job ? [reference.job] : []))]));
    }
  }

  const dedupedUses = Array.from(new Map(uses.map((reference) => [
    `${reference.file}\0${reference.job ?? ""}\0${reference.step ?? 0}\0${reference.uses}\0${(reference.inputs ?? []).join("\0")}`,
    reference,
  ])).values()).sort((left, right) => `${left.file}\0${left.job ?? ""}\0${left.step ?? 0}`.localeCompare(`${right.file}\0${right.job ?? ""}\0${right.step ?? 0}`));
  return { findings: findings.sort((left, right) => `${left.workflow}\0${left.job}`.localeCompare(`${right.workflow}\0${right.job}`)), uses: dedupedUses };
}
