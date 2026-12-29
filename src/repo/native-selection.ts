// SPDX-License-Identifier: MIT
/**
 * Detects a repository whose own tooling already narrows tests by change. For such a repository DiffCI
 * does not compete at the test layer: the planner hands test selection to the repository's tool (see
 * `ExecutionPlan.testSelection`) and keeps the checks, result reuse and red-build decisions.
 *
 * Orchestrators (Nx, Turborepo, Lerna) select and cache by design, but only count when a script that
 * gates or runs tests calls one (`test`, `ci`, `check`, `verify`, `validate`, `prepush`): a repository that
 * keeps `turbo.json` or `nx.json` for builds while its tests run plain `vitest run` has nobody narrowing them,
 * so DiffCI's own selection applies. moon (#449) counts only in a moon workspace (`.moon/workspace.yml`), from a
 * gating script or from a CI workflow step, since moon is often called only from CI. Bazel (#116) counts only in a
 * Bazel workspace whose scripts or CI run `bazel test` at the root and run no other test runner. A test runner (Vitest, Jest) only
 * narrows when asked, and a plain `vitest run` or `jest` runs everything, so it counts only when a gating
 * script passes a change-based flag (`--changed`, `related`, `--onlyChanged`, `--changedSince`,
 * `--findRelatedTests`). Otherwise nobody narrows and DiffCI's own selection applies. Static read only.
 */
import { parse } from "yaml";
import { TEST_RUNNERS } from "./workflow-test-steps.js";

export type NativeSelectionTool = "nx" | "turbo" | "lerna" | "moon" | "bazel" | "vitest" | "jest" | "repository";

export interface NativeTestSelection {
  tool: NativeSelectionTool;
  /** Why the tool counts, e.g. `script test: turbo run test`, `script test: vitest --changed`. */
  evidence: string;
  /** The one command CI runs the tool's tests with, when it is safe to run anywhere (Bazel only). */
  fullCommand?: string;
}

export interface NativeSelectionInput {
  scripts: Readonly<Record<string, string>>;
  dependencies: readonly string[];
  devDependencies: readonly string[];
  /** `.moon/workspace.yml` exists (#449). A moon command counts only in a moon workspace. */
  moonWorkspace?: boolean;
  /** `run:` commands of the repository's GitHub Actions workflows (workflow-test-steps.ts). moon is often
   * called only from CI, and moon workspaces are not always JavaScript. Bazel is read the same way. */
  workflowCommands?: ReadonlyArray<{ workflow: string; command: string; directory?: string }>;
  /** `MODULE.bazel`, `WORKSPACE` or `WORKSPACE.bazel` exists at the root (#116). */
  bazelWorkspace?: boolean;
  /** `.bazelci/presubmit.yml`, which Bazel's own CI reads instead of GitHub Actions workflows. */
  bazelCiConfig?: string;
}

const ORCHESTRATORS: ReadonlyArray<{ tool: NativeSelectionTool; command: RegExp }> = [
  { tool: "nx", command: /(?:^|[\s&|;(])nx\s/ },
  { tool: "turbo", command: /(?:^|[\s&|;(])turbo\b/ },
  { tool: "lerna", command: /(?:^|[\s&|;(])lerna\s/ },
  // `moon ci` runs the affected tasks, `moon check` a project's tasks through moon's cache, and `moon run`
  // narrows only with `--affected`. A plain `moon run app:build` selects nothing.
  { tool: "moon", command: /(?:^|[\s&|;(])moon\s+(?:ci\b|check\b|run\b[^&|;]*\s--affected\b)/ },
];

/** Whether one workflow command runs tests through moon: `moon ci`, `moon check`, or `moon run --affected` of
 * a test-like target (`:test`, `app:test-unit`, `web:ci`). A script's name says whether it gates tests; a
 * workflow step has no such name, so the command itself must. */
function moonWorkflowRunsTests(command: string): boolean {
  for (const segment of command.split(/&&|\|\||;|\|/)) {
    if (/(?:^|[\s(])moon\s+(?:ci|check)\b/.test(segment)) return true;
    if (/(?:^|[\s(])moon\s+run\b/.test(segment) && /\s--affected\b/.test(segment)
      && /(?:^|\s)[\w./-]*:(?:test|ci|check|verify|validate)(?=$|[\s:._-])/.test(segment)) return true;
  }
  return false;
}

/** `bazel test` or `bazel coverage`, through bazelisk or a checked-in wrapper, after any startup options. `-[\w-]+`
 * covers `--name` too: a separate optional dash would make each option match two ways (CodeQL js/redos). */
const BAZEL_TEST = /(?:^|[\s(/])bazel(?:isk|w)?(?:\.exe)?\s+(?:-[\w-]+(?:=\S+)?\s+)*(?:test|coverage)(?=$|\s)/;
/** Whether a command segment runs `bazel test` or `bazel coverage`. */
export const bazelTestCommand = (segment: string): boolean => BAZEL_TEST.test(segment);
const NPM_PLACEHOLDER = /no test specified/;

const shellSegments = (text: string): string[] => text.replace(/\\\r?\n/g, " ").split(/&&|\|\||;|\||\r?\n/).map((segment) => segment.trim()).filter((segment) => segment !== "" && !segment.startsWith("#"));

/** Whether a command runs tests through Bazel, and whether it runs some outside it, package scripts followed. */
function bazelTestUse(text: string, scripts: Readonly<Record<string, string>>, seen: Set<string> = new Set()): { bazel?: string; other: boolean } {
  let bazel: string | undefined;
  let other = false;
  for (const segment of shellSegments(text)) {
    if (bazelTestCommand(segment)) { bazel ??= segment; continue; }
    // Installing a runner runs nothing, and make, just and bazel itself run tests only when asked to.
    if (/\b(?:install|add)\b/.test(segment)) continue;
    const named = segment.replace(/\b(?:make|just)\b(?!.*\btest)/g, " ").replace(/\bbazel(?:isk|w)?\b/g, " ");
    if (TEST_RUNNERS.test(named)) { other = true; continue; }
    const script = /\b(?:npm|pnpm|yarn|bun)\s+(?:(?:run|run-script)\s+)?([\w:.-]+)/.exec(segment)?.[1];
    const body = script === undefined ? undefined : scripts[script === "t" ? "test" : script];
    if (script === undefined || typeof body !== "string" || seen.has(script)) continue;
    seen.add(script);
    const inner = bazelTestUse(body, scripts, seen);
    bazel ??= inner.bazel;
    other ||= inner.other;
  }
  return { ...(bazel === undefined ? {} : { bazel }), other };
}

/** Bazel test options that mean the same on any machine. `--config=ci` or a remote cache may need CI's own setup. */
const PORTABLE_BAZEL_WORD = /^(?:--(?:test_output|test_tag_filters|build_tag_filters|test_size_filters|test_timeout_filters|test_lang_filters|compilation_mode)=[\w,.-]+|--(?:build_tests_only|keep_going|verbose_failures)|--|-k|-?(?:@@?[\w.~+-]*)?\/\/[\w./:@+=-]*|-?:[\w.-]+)$/;

function portableBazelTest(segment: string): string | undefined {
  const words = segment.split(/\s+/);
  if (!/^(?:bazel|bazelisk|\.\/bazelw?|(?:\.\/)?tools\/bazel)$/.test(words[0]!) || words[1] !== "test") return undefined;
  const rest = words.slice(2);
  return rest.some((word) => /^(?:@|\/\/|:)/.test(word)) && rest.every((word) => PORTABLE_BAZEL_WORD.test(word)) ? words.join(" ") : undefined;
}

/** The first `.bazelci/presubmit.yml` task that tests targets of the root workspace. Unreadable YAML has none. */
function bazelCiTestTask(content: string | undefined): string | undefined {
  let document: unknown;
  try { document = parse(content ?? ""); } catch { return undefined; }
  const { tasks, platforms } = (document ?? {}) as { tasks?: unknown; platforms?: unknown };
  for (const group of [tasks, platforms]) {
    if (!group || typeof group !== "object") continue;
    for (const [name, task] of Object.entries(group as Record<string, unknown>)) {
      const { test_targets: targets, working_directory: directory } = (task ?? {}) as { test_targets?: unknown; working_directory?: unknown };
      if (Array.isArray(targets) && targets.length > 0 && (directory === undefined || directory === ".")) return name;
    }
  }
  return undefined;
}

/**
 * Bazel reruns only the tests whose inputs changed, so DiffCI selects none where Bazel runs them all (#116).
 * A workspace marker alone is not enough: many repositories keep Bazel files beside a suite that plain
 * `go test` or `vitest` runs, which nobody narrows. So a gating script, a workflow step or
 * Bazel's own CI must run `bazel test` at the root, and neither the workflows nor the `test` script may run another runner.
 */
function detectBazel(input: NativeSelectionInput): NativeTestSelection | undefined {
  if (!input.bazelWorkspace) return undefined;
  const scripts = Object.fromEntries(Object.entries(input.scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const testScript = scripts.test !== undefined && !NPM_PLACEHOLDER.test(scripts.test) ? bazelTestUse(scripts.test, scripts, new Set(["test"])) : undefined;
  // A `test` script DiffCI cannot see running Bazel may run anything.
  if (testScript && (testScript.other || !testScript.bazel)) return undefined;
  let found: string | undefined;
  for (const [script, body] of Object.entries(scripts)) {
    if (!found && TEST_GATING_SCRIPT.test(script) && bazelTestUse(body, scripts, new Set([script])).bazel) found = `script ${script}: ${body.trim().slice(0, 120)}`;
  }
  const commands = new Set<string>();
  for (const { workflow, command, directory } of input.workflowCommands ?? []) {
    const use = bazelTestUse(command, scripts);
    if (use.other) return undefined;
    // An example or a nested module with its own workspace says nothing about the root's tests.
    if (!use.bazel || (directory !== undefined && !/^\.?\/?$/.test(directory)) || /(?:^|[\s;&(])(?:cd|pushd)\s/.test(command)) continue;
    found ??= `workflow ${workflow}: ${use.bazel.slice(0, 120)}`;
    for (const segment of shellSegments(command)) if (bazelTestCommand(segment)) commands.add(segment);
  }
  const task = found ? undefined : bazelCiTestTask(input.bazelCiConfig);
  if (task !== undefined) found = `.bazelci/presubmit.yml: test_targets of ${task}`;
  if (!found) return undefined;
  const fullCommand = commands.size === 1 ? portableBazelTest([...commands][0]!) : undefined;
  return { tool: "bazel", evidence: found, ...(fullCommand ? { fullCommand } : {}) };
}

const RUNNER_SELECTORS: ReadonlyArray<{ tool: NativeSelectionTool; pattern: RegExp }> = [
  { tool: "vitest", pattern: /\bvitest\b[^&|;]*(?:--changed\b|\brelated\b)/ },
  { tool: "jest", pattern: /\bjest\b[^&|;]*(?:--onlyChanged\b|--changedSince\b|--findRelatedTests\b)/ },
];

/** Scripts that gate or run tests; a selector in `dev` or `start` gates nothing. */
const GATING_SCRIPT = /^(?:pre|post)?(?:test|ci|check|verify|validate|lint|build|prepush|prepublish)(?:$|[:._-])/i;

/** Scripts that run or gate tests. Narrower than GATING_SCRIPT: a build or lint script that calls an orchestrator narrows no tests. */
const TEST_GATING_SCRIPT = /^(?:pre|post)?(?:test|ci|check|verify|validate|prepush|prepublish)(?:$|[:._-])/i;

export function detectNativeTestSelection(input: NativeSelectionInput): NativeTestSelection | undefined {
  for (const { tool, command } of ORCHESTRATORS) {
    // `.moon/workspace.yml` alone narrows nothing, and `moon` outside a moon workspace is some other tool.
    if (tool === "moon" && !input.moonWorkspace) continue;
    for (const [script, body] of Object.entries(input.scripts)) {
      if (typeof body === "string" && TEST_GATING_SCRIPT.test(script) && command.test(body)) return { tool, evidence: `script ${script}: ${body.trim().slice(0, 120)}` };
    }
    if (tool !== "moon") continue;
    for (const { workflow, command: run } of input.workflowCommands ?? []) {
      for (const line of run.split(/\r?\n/)) {
        if (moonWorkflowRunsTests(line)) return { tool, evidence: `workflow ${workflow}: ${line.trim().slice(0, 120)}` };
      }
    }
  }
  const bazel = detectBazel(input);
  if (bazel) return bazel;
  for (const [script, body] of Object.entries(input.scripts)) {
    // A malformed workspace script must not throw before a lockfile change can fall back.
    if (typeof body !== "string" || !GATING_SCRIPT.test(script)) continue;
    for (const segment of body.split(/&&|\|\||;|\|/)) {
      for (const { tool, pattern } of RUNNER_SELECTORS) {
        if (pattern.test(segment)) return { tool, evidence: `script ${script}: ${segment.trim().slice(0, 120)}` };
      }
    }
  }
  return undefined;
}
