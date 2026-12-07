import { isMap, isScalar, isSeq, parseDocument, Scalar, type Document, YAMLMap, YAMLSeq } from "yaml";

import { isSecurityJob, type PlannedJob } from "./plan-steps.js";

/**
 * `diffci verify-workflow --wire-steps` (DiffCI/core#349, docs/design/pipeline-impact.md phase 2).
 *
 * WHY. `diffci plan --steps --format github-output` says per job whether it can be skipped or narrowed, but a
 * workflow only acts on that if every job is wired to the plan's outputs. Wiring 17 jobs by hand (DentalPresence)
 * is slow and easy to get wrong, and a wrong `if:` silently skips a job.
 *
 * WHAT. Rewrites one workflow the way examples/github-actions-step-plan.yml is written: a `diffci` job that
 * plans (observe mode, continue-on-error), every job DiffCI can decide `needs` it and runs unless its output
 * is exactly 'false', and every step that does work DiffCI plans is followed by a step that runs the narrowed
 * command when there is one. A last `diffci-report` job (`if: always()`) compares the plan with how each
 * wired job ended, so observe mode records the misses that would have happened (`plan --steps --report`).
 * Comments and the layout of the rest of the file are kept.
 *
 * LEFT AS WRITTEN (always runs, no `needs: diffci`): a security job, a job calling a reusable workflow, a job
 * with a step DiffCI does not recognise or no step it plans, a job whose own `if:` calls a status function
 * (success(), failure(), always(), cancelled(): GitHub then drops its implicit success(), so ANDing conditions
 * could change when it runs), and a job an unwired job needs (GitHub would skip the unwired job). Any other
 * own `if:` is kept and ANDed in: it already ran only after success(), which the wired condition restates.
 * The wired jobs keep their original `needs`: each must still have succeeded, as before.
 */

export const DIFFCI_JOB = "diffci";
/** Runs last, whatever happened, and compares the plan with how each wired job ended (the observe report). */
export const REPORT_JOB = "diffci-report";

export interface WireOptions {
  /** The CLI version the plan step pins, like the DiffCI GitHub Action. */
  cliVersion: string;
}

export interface WireResult {
  text: string;
  wired: string[];
  left: Array<{ job: string; reason: string }>;
}

const WORK = new Set(["run", "narrowed", "skip"]);
const CHECKOUT = /^actions\/checkout@/;
/** GitHub drops its implicit success() from a condition that calls one of these, so it cannot be ANDed safely. */
const STATUS_FUNCTION = /\b(?:success|failure|always|cancelled)\s*\(/;

const unwrap = (condition: string): string => condition.trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1");
const plain = (node: unknown): unknown => (node && typeof node === "object" && "toJSON" in node ? (node as { toJSON(): unknown }).toJSON() : node);

/** Wires one workflow's text to the step plan's outputs. `jobs` is the step plan of this workflow. */
export function wireWorkflow(text: string, jobs: readonly PlannedJob[], options: WireOptions): WireResult {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(`the workflow is not valid YAML: ${doc.errors[0]!.message}`);
  const jobsNode = doc.get("jobs");
  if (!isMap(jobsNode)) throw new Error("the workflow has no jobs map");
  for (const id of [DIFFCI_JOB, REPORT_JOB]) if (jobsNode.has(id)) throw new Error(`the workflow already has a "${id}" job; it looks wired already`);

  const planned = new Map(jobs.map((job) => [job.job, job]));
  const left = new Map<string, string>();
  const needsOf = new Map<string, string[]>();
  for (const pair of jobsNode.items) {
    const id = String(plain(pair.key));
    const node = pair.value;
    const value = (plain(node) ?? {}) as { name?: unknown; uses?: unknown; if?: unknown; needs?: unknown };
    needsOf.set(id, typeof value.needs === "string" ? [value.needs] : Array.isArray(value.needs) ? value.needs.map(String) : []);
    const job = planned.get(id);
    const reason = !isMap(node) ? "is not a job map"
      : !job ? "is not in the step plan"
      : typeof value.uses === "string" ? `calls the reusable workflow ${value.uses}, which DiffCI does not read`
      : isSecurityJob(id, value.name) || job.steps.some((step) => step.reason.startsWith("security action")) ? "security jobs always run"
      : value.if !== undefined && (typeof value.if !== "string" || STATUS_FUNCTION.test(value.if))
        ? "its own if: uses a status function (success, failure, always, cancelled); wire it by hand so the two conditions combine as you intend"
      : job.steps.find((step) => step.decision === "unrecognised") ? `step ${job.steps.find((step) => step.decision === "unrecognised")!.index}: ${job.steps.find((step) => step.decision === "unrecognised")!.reason}`
      : !job.steps.some((step) => WORK.has(step.decision)) ? "has no step DiffCI plans"
      : undefined;
    if (reason) left.set(id, reason);
  }
  // A job an unwired job needs must always run: if the plan skipped it, GitHub would skip the unwired job too.
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, needs] of needsOf) {
      if (!left.has(id)) continue;
      for (const need of needs) {
        if (needsOf.has(need) && !left.has(need)) { left.set(need, `${id} needs it and is not wired, so it always runs`); changed = true; }
      }
    }
  }

  const wired = [...needsOf.keys()].filter((id) => !left.has(id));
  // Nothing to wire: hand back the file unchanged, with why each job always runs.
  if (wired.length === 0) return { text, wired, left: [...left].map(([job, reason]) => ({ job, reason })) };

  // When every wired job has the same own condition (an overflow or event switch), the plan and report jobs
  // take it too: they exist only for those jobs, and must not run (and spend minutes) when all of them are off.
  const conditions = wired.map((id) => plain((jobsNode.get(id, true) as unknown as YAMLMap).get("if", true)));
  const shared = typeof conditions[0] === "string" && conditions.every((condition) => condition === conditions[0])
    ? unwrap(conditions[0]) : undefined;

  const outputs: Array<[string, string]> = [];
  for (const id of wired) {
    const job = planned.get(id)!;
    const node = jobsNode.get(id, true) as unknown as YAMLMap;
    const own = needsOf.get(id)!;
    const succeeded = own.map((need) => ` && needs.${need}.result == 'success'`).join("");
    // An own condition without a status function runs only after success() (GitHub adds it), which the
    // needs checks above restate, so ANDing it in keeps when the job runs.
    const ifPair = node.items.find((pair) => plain(pair.key) === "if");
    const original = plain(ifPair?.value) as string | undefined;
    const kept = typeof original === "string" ? ` && (${unwrap(original)})` : "";
    // The comment explaining the original condition moves with it.
    // (When `if` is the job's first key, the parser keeps that comment on the job map instead.)
    let comment = isScalar(ifPair?.key) ? ifPair.key.commentBefore : undefined;
    if (!comment && ifPair && node.items[0] === ifPair && node.commentBefore) { comment = node.commentBefore; node.commentBefore = undefined; }
    node.delete("if");
    // needs and if first, where a reader looks for why a job ran.
    node.delete("needs");
    const ifKey = Object.assign(new Scalar("if"), comment ? { commentBefore: comment } : {});
    node.items.unshift(
      doc.createPair("needs", own.length ? doc.createNode([...own, DIFFCI_JOB], { flow: true }) : DIFFCI_JOB),
      doc.createPair(ifKey, `\${{ !cancelled() && needs.${DIFFCI_JOB}.outputs.${job.key} != 'false'${succeeded}${kept} }}`),
    );
    outputs.push([job.key, `\${{ steps.plan.outputs.${job.key}_should_run }}`], [`${job.key}_decision`, `\${{ steps.plan.outputs.${job.key} }}`]);

    const steps = node.get("steps", true);
    if (!isSeq(steps)) continue;
    const work = new Set(job.steps.filter((step) => WORK.has(step.decision)).map((step) => step.index));
    const items = [...steps.items];
    steps.items = [];
    items.forEach((item, i) => {
      steps.items.push(item);
      if (!work.has(i + 1) || !isMap(item)) return;
      // The plan numbers steps as they stand in the wired file, so count the narrowed steps added before this one.
      const position = steps.items.length;
      const output = `${job.key}_step_${position}`;
      outputs.push([output, `\${{ steps.plan.outputs.${output} }}`]);
      const original = item.get("if");
      const when = (test: string) => `\${{ ${original !== undefined ? `(${unwrap(String(original))}) && ` : ""}needs.${DIFFCI_JOB}.outputs.${output} ${test} '' }}`;
      const narrowed = new YAMLMap();
      narrowed.set("if", when("!="));
      const name = item.get("name");
      if (name !== undefined) narrowed.set("name", `${String(name)} (DiffCI narrowed)`);
      for (const key of ["env", "working-directory", "shell", "timeout-minutes", "continue-on-error"]) {
        const value = item.get(key, true);
        if (value !== undefined) narrowed.set(key, doc.createNode(plain(value)));
      }
      narrowed.set("run", `\${{ needs.${DIFFCI_JOB}.outputs.${output} }}`);
      item.set("if", when("=="));
      // `if` reads best first, as in the example.
      item.items.unshift(item.items.splice(item.items.findIndex((pair) => plain(pair.key) === "if"), 1)[0]!);
      steps.items.push(narrowed);
    });
  }

  outputs.push(["diffci_mode", "${{ steps.plan.outputs.diffci_mode }}"]);
  const diffci = planJob(doc, jobsNode, wired, planned, outputs, options);
  // A comment above the first job belongs to that job, not to the plan job put in front of it.
  const first = jobsNode.items[0]?.key;
  if (jobsNode.commentBefore && isScalar(first)) { first.commentBefore = jobsNode.commentBefore; jobsNode.commentBefore = undefined; }
  const report = reportJob(doc, wired, options);
  if (shared !== undefined) {
    diffci.items.unshift(doc.createPair("if", `\${{ ${shared} }}`));
    report.set("if", `\${{ always() && (${shared}) }}`);
  }
  jobsNode.items.unshift(doc.createPair(DIFFCI_JOB, diffci));
  jobsNode.items.push(doc.createPair(REPORT_JOB, report));
  return {
    text: doc.toString({ lineWidth: 0, flowCollectionPadding: false }),
    wired,
    left: [...left].map(([job, reason]) => ({ job, reason })),
  };
}

/** The `diffci` job: the first wired job's setup steps (no matrix values), then the plan step. */
function planJob(doc: Document, jobsNode: YAMLMap, wired: readonly string[], planned: Map<string, PlannedJob>,
  outputs: ReadonlyArray<[string, string]>, options: WireOptions): YAMLMap {
  const source = wired.find((id) => !(jobsNode.get(id, true) as unknown as YAMLMap).has("strategy")) ?? wired[0]!;
  const sourceNode = jobsNode.get(source, true) as unknown as YAMLMap;
  const runsOn = plain(sourceNode.get("runs-on", true));
  const sourceSteps = (plain(sourceNode.get("steps", true)) ?? []) as Array<Record<string, unknown>>;
  const plannedSteps = planned.get(source)!.steps;
  const setup: Array<Record<string, unknown>> = [];
  for (const [i, step] of sourceSteps.entries()) {
    if (plannedSteps.find((entry) => entry.index === i + 1)?.decision !== "setup") break;
    const copy: Record<string, unknown> = { ...step };
    delete copy.id;
    delete copy.if;
    if (copy.with && typeof copy.with === "object") {
      copy.with = Object.fromEntries(Object.entries(copy.with as Record<string, unknown>).filter(([, value]) => !String(value).includes("matrix.")));
    }
    if (typeof copy.uses === "string" && CHECKOUT.test(copy.uses)) {
      copy.with = { ...(copy.with as Record<string, unknown> | undefined), "fetch-depth": 0, "persist-credentials": false };
    }
    if (copy.with && Object.keys(copy.with as object).length === 0) delete copy.with;
    setup.push(copy);
  }
  if (!setup.some((step) => typeof step.uses === "string" && CHECKOUT.test(step.uses))) {
    throw new Error(`the first steps of ${source} do not check out the repository, so the plan job cannot copy them`);
  }
  const job = doc.createNode({
    "runs-on": typeof runsOn === "string" && !runsOn.includes("matrix.") ? runsOn : "ubuntu-latest",
    env: { DIFFCI_CLI_VERSION: Object.assign(new Scalar(options.cliVersion), { type: Scalar.QUOTE_DOUBLE }) },
    outputs: Object.fromEntries(outputs),
    steps: [
      ...setup,
      {
        name: "Plan jobs",
        id: "plan",
        "continue-on-error": true,
        env: {
          BASE_SHA: "${{ github.event.pull_request.base.sha || github.event.before }}",
          HEAD_SHA: "${{ github.event.pull_request.head.sha || github.sha }}",
        },
        run: 'npx --yes "@diffci.com/diffci@$DIFFCI_CLI_VERSION" plan --steps --format github-output --base "$BASE_SHA" --head "$HEAD_SHA"',
      },
    ],
  }) as YAMLMap;
  job.commentBefore = [
    " Generated by `diffci verify-workflow --wire-steps` (DiffCI/core#349). Observe mode: every job still runs and",
    " this job's log says which ones DiffCI would skip or narrow. Add `--mode enforce` to the plan step once that",
    " log matches how the jobs ended. A failed plan runs every job.",
  ].join("\n");
  for (const pair of job.items) if (isScalar(pair.key) && pair.key.value === "steps" && isSeq(pair.value)) (pair.value as YAMLSeq).flow = false;
  return job;
}

/** `diffci-report`: needs every wired job, runs whatever happened, and never fails the workflow. */
function reportJob(doc: Document, wired: readonly string[], options: WireOptions): YAMLMap {
  return doc.createNode({
    needs: doc.createNode([DIFFCI_JOB, ...wired], { flow: true }),
    if: "${{ always() }}",
    "runs-on": "ubuntu-latest",
    env: { DIFFCI_CLI_VERSION: Object.assign(new Scalar(options.cliVersion), { type: Scalar.QUOTE_DOUBLE }) },
    steps: [{
      name: "Compare the plan with how the jobs ended",
      "continue-on-error": true,
      env: { DIFFCI_NEEDS: "${{ toJSON(needs) }}" },
      run: 'npx --yes "@diffci.com/diffci@$DIFFCI_CLI_VERSION" plan --steps --report',
    }],
  }) as YAMLMap;
}
