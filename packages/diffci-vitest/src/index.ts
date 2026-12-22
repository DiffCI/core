// SPDX-License-Identifier: MIT
/**
 * Vitest plugin: run only the test files DiffCI's dependency graph selects for the uncommitted change
 * (#331, docs/design/vitest-plugin.md in DiffCI/core).
 *
 * Opt-in only: `diffciAffected({ enabled: true })` or `DIFFCI_AFFECTED=1`. Without it the plugin does nothing.
 * Trust rules:
 *   - a full plan (any Core fallback) changes nothing and prints the reason;
 *   - a selective plan drops only the files the plan names as skipped, so a file DiffCI does not know about
 *     still runs;
 *   - any error in the plugin prints the error and runs everything;
 *   - nothing leaves the machine.
 */
import { execFileSync } from "node:child_process";
import { relative, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { analyzeWorkingTree } from "@diffci.com/core";
import type { ExecutionPlan, TestImpact } from "@diffci.com/core";

export interface DiffciAffectedOptions {
  /** Turn the plugin on. Default: true when the environment variable DIFFCI_AFFECTED is "1" or "true". */
  enabled?: boolean;
  /** The commit to compare the working tree with. Default: HEAD, so the run covers uncommitted changes. */
  base?: string;
  /** Where messages go. Default: Vitest's logger. */
  log?: (message: string) => void;
}

/** The parts of a Vitest project the plugin uses; all are public Vitest API since 3.1. */
interface ProjectLike {
  name?: string;
  config: { root: string };
  globTestFiles(filters?: string[]): Promise<{ testFiles: string[]; typecheckTestFiles: string[] }>;
}

interface PluginContextLike {
  vitest: { config: { watch?: boolean; root: string; passWithNoTests?: boolean }; logger?: { log(...args: unknown[]): void } };
  project: ProjectLike;
}

/** What the plugin decided for this process. */
export type AffectedDecision =
  | { kind: "selective"; repoRoot: string; skipped: Set<string>; plan: ExecutionPlan; affected: TestImpact[] }
  | { kind: "full"; reason: string };

const WRAPPED = Symbol.for("diffci.vitest.wrapped");
const PREFIX = "[diffci]";

function isEnabledByEnv(): boolean {
  const value = (process.env.DIFFCI_AFFECTED ?? "").trim().toLowerCase();
  return value === "1" || value === "true";
}

function comparable(path: string): string {
  const slashed = path.replace(/\\/g, "/");
  return process.platform === "win32" ? slashed.toLowerCase() : slashed;
}

function gitRoot(cwd: string): string {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
  return realpathSync.native(resolve(root));
}

/** Plans the working tree once per repository root and base, however many projects ask. */
const decisions = new Map<string, Promise<AffectedDecision>>();

export function decide(root: string, base: string | undefined): Promise<AffectedDecision> {
  let repoRoot: string;
  try {
    repoRoot = gitRoot(root);
  } catch (error) {
    return Promise.resolve({ kind: "full", reason: `the project is not in a Git repository (${message(error)})` });
  }
  const key = `${comparable(repoRoot)}\0${base ?? ""}`;
  let pending = decisions.get(key);
  if (!pending) {
    pending = analyzeWorkingTree({ repoPath: repoRoot, ...(base ? { base } : {}), testSelection: "diffci" }).then(
      ({ plan, impact }): AffectedDecision => {
        if (plan.mode !== "SELECTIVE") {
          return { kind: "full", reason: plan.fallbackReasons.join("; ") || "DiffCI planned the full suite" };
        }
        if (plan.testSelection) {
          // Not expected with testSelection "diffci"; if Core still delegates, DiffCI has not narrowed anything.
          return { kind: "full", reason: plan.testSelection.reason };
        }
        return { kind: "selective", repoRoot, skipped: new Set(plan.skippedTests.map(comparable)), plan, affected: impact.affectedTests };
      },
      (error): AffectedDecision => ({ kind: "full", reason: `DiffCI could not plan this change, so every test runs (${message(error)})` }),
    );
    decisions.set(key, pending);
  }
  return pending;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Splits the files a project found into the ones to run and the ones the plan skipped. */
export function narrow(files: string[], decision: Extract<AffectedDecision, { kind: "selective" }>): { kept: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const file of files) {
    const path = comparable(relative(decision.repoRoot, file));
    (decision.skipped.has(path) ? dropped : kept).push(file);
  }
  return { kept, dropped };
}

function reasonFor(file: string, decision: Extract<AffectedDecision, { kind: "selective" }>): string {
  const path = comparable(relative(decision.repoRoot, file));
  const impact = decision.affected.find((test) => comparable(test.path) === path);
  const evidence = impact?.evidence[0];
  if (evidence) return evidence.message;
  if (impact?.reasons[0]) return impact.reasons[0];
  return "not in DiffCI's test list, so it runs";
}

const announced = new Set<string>();

function announceOnce(key: string, log: (message: string) => void, text: string): void {
  if (announced.has(key)) return;
  announced.add(key);
  log(text);
}

export function diffciAffected(options: DiffciAffectedOptions = {}) {
  return {
    name: "diffci:affected",
    async configureVitest(context: PluginContextLike): Promise<void> {
      const enabled = options.enabled ?? isEnabledByEnv();
      if (!enabled) return;
      const { vitest, project } = context;
      const log = options.log ?? ((text: string) => (vitest.logger ? vitest.logger.log(text) : console.log(text)));
      if (vitest.config.watch) {
        announceOnce("watch", log, `${PREFIX} watch mode is not supported yet; running Vitest as usual.`);
        return;
      }
      const decision = await decide(vitest.config.root ?? project.config.root, options.base);
      if (decision.kind === "full") {
        announceOnce(`full:${decision.reason}`, log, `${PREFIX} running every test: ${decision.reason}`);
        return;
      }
      const target = project as ProjectLike & { [WRAPPED]?: boolean };
      if (target[WRAPPED]) return;
      target[WRAPPED] = true;
      const original = target.globTestFiles.bind(target);
      target.globTestFiles = async (filters?: string[]) => {
        const found = await original(filters);
        const tests = narrow(found.testFiles, decision);
        const typecheck = narrow(found.typecheckTestFiles, decision);
        const label = project.name ? ` (${project.name})` : "";
        const total = found.testFiles.length + found.typecheckTestFiles.length;
        const kept = [...tests.kept, ...typecheck.kept];
        // A change that affects no test in this project is a pass, as with `vitest --changed`, not "no test files found".
        if (tests.dropped.length + typecheck.dropped.length > 0) vitest.config.passWithNoTests = true;
        const lines = [`${PREFIX}${label} running ${kept.length} of ${total} test files for this change`];
        for (const file of kept.slice(0, 20)) lines.push(`  ${relative(decision.repoRoot, file).replace(/\\/g, "/")}: ${reasonFor(file, decision)}`);
        if (kept.length > 20) lines.push(`  ...and ${kept.length - 20} more`);
        announceOnce(`project:${project.name ?? ""}:${project.config.root}`, log, lines.join("\n"));
        return { testFiles: tests.kept, typecheckTestFiles: typecheck.kept };
      };
    },
  };
}

export default diffciAffected;
