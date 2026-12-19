import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { DependencyGraphResult } from "@diffci.com/core/repo/types";

import { DEPLOY_PLAN_SCHEMA, formatDeployPlan, planDeployTargets, type DeployEnvironment, type DeployPlan } from "./deploy-plan.js";
import { observe } from "./observe.js";
import { observerIdentity } from "./package-identity.js";
import { planPipeline } from "./pipeline-plan.js";

export const DEPLOY_PLAN_USAGE = `Usage: diffci deploy-plan [--repo <path>] [--base <sha> [--head <sha>]] [--environment production|preview]
                         [--previous-key <config-path>=<key> ...] [--previous-key-from-image <config-path>=<image> ...]
                         [--format text|json] [--out <file>]

Lists the deploy targets (Wrangler configs and Dockerfiles) and, for each, whether the change calls for deploy,
reuse or skip. A target's build key hashes everything its build reads (for a Dockerfile: the Dockerfile, its ignore
file and the context files its COPY and ADD sources name); with an unchanged key the previous artifact can be promoted
(reuse), and on a preview (--environment preview) there is nothing to deploy (skip). The production path is never
skipped, only reused. A target DiffCI does not model (a custom build command, an entry that is build output, an
unresolved import in the closure, an undeclared Docker build argument, ADD from a URL) always deploys, and so does
every target when the change cannot be analysed (Wrangler targets also when DiffCI fell back to the full suite).
diffci.json "deployTargets" declares a Dockerfile's build context and the build arguments that do not change it. --previous-key names the key published with the last
artifact; an equal key reuses it even when files changed. The build key is in the JSON output for publishing.
--previous-key-from-image reads that key from a local image's diffci.build-key label (docker image inspect); an image
or label it cannot read gives no key, and the target is planned from its files as without one.
The command only plans; it never deploys, builds or changes anything.`;

function git(repoPath: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repoPath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024, windowsHide: true });
}

/** The label `docker build --label diffci.build-key=<key>` puts on an image (docs/using-diffci.md). */
export const BUILD_KEY_LABEL = "diffci.build-key";

type Run = (file: string, args: string[], options: { encoding: "utf8"; stdio: ["ignore", "pipe", "ignore"]; timeout: number; windowsHide: true }) => string;

/**
 * The build key a local image carries in its `diffci.build-key` label, or undefined when there is no Docker, no
 * such image, no label or not a key. Undefined only means "no published key": the target is then planned from
 * its files, so a read that fails can never make a target reuse or skip.
 */
export function imageBuildKey(image: string, run: Run = execFileSync as unknown as Run): string | undefined {
  if (!image || image.startsWith("-") || /\s/.test(image)) return undefined;
  try {
    const label = run("docker", ["image", "inspect", "--format", `{{ index .Config.Labels "${BUILD_KEY_LABEL}" }}`, "--", image], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000, windowsHide: true,
    }).trim();
    return /^[0-9a-f]{64}$/.test(label) ? label : undefined;
  } catch {
    return undefined;
  }
}

export interface DeployPlanFlags {
  repo?: string;
  base?: string;
  head?: string;
  environment?: string;
  format?: string;
  out?: string;
  previousKeys: string[];
  previousKeyImages: string[];
}

/** `--previous-key` repeats, which the shared flag parser does not support, so the command reads its own arguments. */
export function parseDeployPlanArgs(args: readonly string[]): { flags: DeployPlanFlags } | { error: string } {
  const flags: DeployPlanFlags = { previousKeys: [], previousKeyImages: [] };
  const known = new Set(["repo", "base", "head", "environment", "format", "out", "previous-key", "previous-key-from-image"]);
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    const inline = /^--([a-z-]+)=(.*)$/s.exec(argument);
    const name = inline ? inline[1]! : argument.startsWith("--") ? argument.slice(2) : undefined;
    if (name === undefined || !known.has(name)) return { error: `Unsupported deploy-plan argument: ${argument}` };
    const value = inline ? inline[2]! : args[++index];
    if (value === undefined) return { error: `--${name} needs a value` };
    if (name === "previous-key") flags.previousKeys.push(value);
    else if (name === "previous-key-from-image") flags.previousKeyImages.push(value);
    else (flags as unknown as Record<string, string>)[name] = value;
  }
  return { flags };
}

export async function runDeployPlanCommand(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) { console.log(DEPLOY_PLAN_USAGE); return 0; }
  const parsed = parseDeployPlanArgs(args);
  if ("error" in parsed) { console.error(`${parsed.error}\n${DEPLOY_PLAN_USAGE}`); return 2; }
  const { flags } = parsed;
  const format = flags.format ?? "text";
  const environment = flags.environment ?? "production";
  if (!["text", "json"].includes(format) || !["production", "preview"].includes(environment)) { console.error(DEPLOY_PLAN_USAGE); return 2; }
  const previousKeys: Record<string, string> = {};
  // An image reference never holds "=", so the last one splits it.
  for (const entry of flags.previousKeyImages) {
    const at = entry.lastIndexOf("=");
    if (at <= 0 || at === entry.length - 1) { console.error(`--previous-key-from-image expects <config-path>=<image>, got ${entry}`); return 2; }
    const key = imageBuildKey(entry.slice(at + 1));
    if (key) previousKeys[entry.slice(0, at)] = key;
    else console.error(`diffci deploy-plan: no ${BUILD_KEY_LABEL} label could be read from ${entry.slice(at + 1)}; ${entry.slice(0, at)} is planned from its files.`);
  }
  // An explicit --previous-key wins over a label.
  for (const entry of flags.previousKeys) {
    const at = entry.lastIndexOf("=");
    if (at <= 0 || at === entry.length - 1) { console.error(`--previous-key expects <config-path>=<key>, got ${entry}`); return 2; }
    previousKeys[entry.slice(0, at)] = entry.slice(at + 1);
  }
  const repoPath = resolve(flags.repo ?? process.cwd());
  const identity = observerIdentity();

  let graph: DependencyGraphResult | undefined;
  let plan: DeployPlan;
  const temporary = mkdtempSync(join(tmpdir(), "diffci-deploy-plan-"));
  try {
    const observation = await observe({
      repoPath, env: process.env as Record<string, string | undefined>, version: identity.version, engineSha: identity.sha,
      baseOverride: flags.base, headOverride: flags.head ?? (flags.base ? git(repoPath, ["rev-parse", "HEAD"]).trim() : undefined),
      reportPath: join(temporary, "observation.json"), onGraph: (result) => { graph = result; },
    });
    const range = observation.commitRange;
    const result = observation.status === "OBSERVED" ? observation.result : undefined;
    const pipeline = await planPipeline({
      repoPath, ...(range ? { range: { baseSha: range.baseSha, headSha: range.headSha } } : {}), ...(graph ? { graph } : {}),
      ...(result ? { result } : {}), ...(observation.reason ? { analysisReason: observation.reason } : {}),
      environment: environment as DeployEnvironment, previousKeys,
    });
    plan = {
      schema: DEPLOY_PLAN_SCHEMA,
      mode: "observe",
      environment: environment as DeployEnvironment,
      ...(range ? { range: { base_sha: range.baseSha, head_sha: range.headSha } } : {}),
      analysis: { status: observation.status, ...(observation.reason ? { reason: observation.reason } : {}), ...(result?.mode ? { mode: result.mode } : {}), fallback_reasons: result?.fallbackReasons ?? [] },
      targets: pipeline.deploy.targets,
    };
  } catch (error) {
    // Never fail a build over the plan: with no analysis every target deploys, as before.
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`diffci deploy-plan: ${reason}; every target deploys.`);
    let files: string[] = [];
    try { files = git(repoPath, ["ls-files", "-z"]).split("\0").filter(Boolean); } catch { /* no repository: no targets */ }
    plan = {
      schema: DEPLOY_PLAN_SCHEMA, mode: "observe", environment: environment as DeployEnvironment,
      analysis: { status: "ERROR", reason, fallback_reasons: [] },
      targets: planDeployTargets({ files, readHead: () => undefined, blobAtHead: () => undefined, blobAtBase: () => undefined, unresolved: [], blanket: `the change could not be analysed (${reason})`, environment: environment as DeployEnvironment, previousKeys }),
    };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  if (format === "json") {
    const text = `${JSON.stringify(plan, null, 2)}\n`;
    if (flags.out) writeFileSync(resolve(flags.out), text, "utf8"); else process.stdout.write(text);
  } else {
    console.log(formatDeployPlan(plan));
    if (flags.out) writeFileSync(resolve(flags.out), `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  }
  return 0;
}
