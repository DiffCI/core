import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { parseImportRefs } from "@diffci.com/core/repo/import-refs";
import type { DependencyGraphResult } from "@diffci.com/core/repo/types";

import {
  DEPLOY_PLAN_SCHEMA, discoverDeployTargets, formatDeployPlan, parseWranglerBuild, planDeployTargets, walkEntryImports, wranglerEntry,
  type DeployEnvironment, type DeployPlan, type EntryImports,
} from "./deploy-plan.js";
import { observe } from "./observe.js";
import { observerIdentity } from "./package-identity.js";

export const DEPLOY_PLAN_USAGE = `Usage: diffci deploy-plan [--repo <path>] [--base <sha> [--head <sha>]] [--environment production|preview]
                         [--previous-key <config-path>=<key> ...] [--format text|json] [--out <file>]

Lists the deploy targets (Wrangler configs and Dockerfiles) and, for each, whether the change calls for deploy,
reuse or skip. A target's build key hashes everything its build reads (for a Dockerfile: the Dockerfile, its ignore
file and the context files its COPY and ADD sources name); with an unchanged key the previous artifact can be promoted
(reuse), and on a preview (--environment preview) there is nothing to deploy (skip). The production path is never
skipped, only reused. A target DiffCI does not model (a custom build command, an entry that is build output, an
unresolved import in the closure, an undeclared Docker build argument, ADD from a URL) always deploys, and so does
every target when the change cannot be analysed (Wrangler targets also when DiffCI fell back to the full suite).
diffci.json "deployTargets" declares a Dockerfile's build context and the build arguments that do not change it. --previous-key names the key published with the last
artifact; an equal key reuses it even when files changed. The build key is in the JSON output for publishing.
The command only plans; it never deploys, builds or changes anything.`;

function git(repoPath: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repoPath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024, windowsHide: true });
}

/** path -> blob id for every file of a commit. */
function blobs(repoPath: string, commit: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of git(repoPath, ["ls-tree", "-r", "-z", commit]).split("\0")) {
    const match = /^\d+ blob ([0-9a-f]+)\t(.*)$/s.exec(entry);
    if (match) map.set(match[2]!, match[1]!);
  }
  return map;
}

function showAt(repoPath: string, commit: string, path: string): string | undefined {
  try { return git(repoPath, ["show", `${commit}:${path}`]); } catch { return undefined; }
}

export interface DeployPlanFlags {
  repo?: string;
  base?: string;
  head?: string;
  environment?: string;
  format?: string;
  out?: string;
  previousKeys: string[];
}

/** `--previous-key` repeats, which the shared flag parser does not support, so the command reads its own arguments. */
export function parseDeployPlanArgs(args: readonly string[]): { flags: DeployPlanFlags } | { error: string } {
  const flags: DeployPlanFlags = { previousKeys: [] };
  const known = new Set(["repo", "base", "head", "environment", "format", "out", "previous-key"]);
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    const inline = /^--([a-z-]+)=(.*)$/s.exec(argument);
    const name = inline ? inline[1]! : argument.startsWith("--") ? argument.slice(2) : undefined;
    if (name === undefined || !known.has(name)) return { error: `Unsupported deploy-plan argument: ${argument}` };
    const value = inline ? inline[2]! : args[++index];
    if (value === undefined) return { error: `--${name} needs a value` };
    if (name === "previous-key") flags.previousKeys.push(value);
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
    const fallbackReasons = result?.fallbackReasons ?? [];
    const blanket = !range || !result || !graph
      ? `the change could not be analysed${observation.reason ? ` (${observation.reason})` : ""}`
      : result.mode !== "SELECTIVE"
        ? `DiffCI fell back to the full suite${fallbackReasons[0] ? ` (${fallbackReasons[0]})` : ""}, so every target deploys`
        : undefined;
    const base = range ? blobs(repoPath, range.baseSha) : new Map<string, string>();
    const head = range ? blobs(repoPath, range.headSha) : new Map<string, string>();
    const nodes = new Set(graph?.graph.nodes.map((node) => node.path) ?? []);
    const sources = graph;
    const dependenciesOf = (file: string) => (sources && nodes.has(file) ? sources.graph.transitiveDependenciesOf(file) : undefined);
    // A Worker entry the graph does not hold (nothing imports it) is walked through its own imports.
    const walked = new Map<string, EntryImports>();
    if (sources && range && !blanket) {
      const files = [...head.keys()];
      const readHead = (path: string) => showAt(repoPath, range.headSha, path);
      let localPackages: Set<string> | undefined;
      for (const target of discoverDeployTargets(files)) {
        if (target.kind !== "wrangler") continue;
        const entry = wranglerEntry(target.config, parseWranglerBuild(target.config, readHead(target.config) ?? ""));
        if (!entry || !head.has(entry) || nodes.has(entry) || walked.has(entry)) continue;
        localPackages ??= new Set(files.filter((file) => file === "package.json" || file.endsWith("/package.json")).flatMap((file) => {
          try { const name = (JSON.parse(readHead(file) ?? "{}") as { name?: unknown }).name; return typeof name === "string" ? [name] : []; } catch { return []; }
        }));
        walked.set(entry, await walkEntryImports(entry, {
          files, read: readHead, dependenciesOf, localPackages,
          importsOf: async (file, text) => parseImportRefs(join(repoPath, file), text, { languageVersion: 99 }).refs,
        }));
      }
    }
    plan = {
      schema: DEPLOY_PLAN_SCHEMA,
      mode: "observe",
      environment: environment as DeployEnvironment,
      ...(range ? { range: { base_sha: range.baseSha, head_sha: range.headSha } } : {}),
      analysis: { status: observation.status, ...(observation.reason ? { reason: observation.reason } : {}), ...(result?.mode ? { mode: result.mode } : {}), fallback_reasons: fallbackReasons },
      targets: planDeployTargets({
        files: [...head.keys()],
        ...(range ? { base: { files: [...base.keys()], read: (path: string) => showAt(repoPath, range.baseSha, path) } } : {}),
        readHead: (path) => (range ? showAt(repoPath, range.headSha, path) : undefined),
        blobAtHead: (path) => head.get(path),
        blobAtBase: (path) => base.get(path),
        ...(sources ? { graph: { dependenciesOf, entryImports: (entry: string) => walked.get(entry) } } : {}),
        unresolved: sources?.unresolved ?? [],
        ...(blanket ? { blanket } : {}),
        environment: environment as DeployEnvironment,
        previousKeys,
      }),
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
