// SPDX-License-Identifier: MIT
/**
 * Bounded inputs for reusing a gate check's pass (DiffCI/core#354).
 *
 * This is deliberately narrower than check selection. Selection can say "run" when a path
 * might affect a check; cross-tree reuse needs a finite, exact set whose contents can be
 * fingerprinted. An absent model therefore means "run it again", never "skip it".
 *
 * The first slice supports two cases only:
 *
 * - a static Node/tsx/bun repository script whose import closure and filesystem reads are
 *   already bounded by script-reads.ts; and
 * - an ESLint or Prettier command that the normal planner already narrowed to concrete files.
 *
 * Whole-program checks, dynamic scripts, ambiguous basename reads, and unrecognised flags have
 * no model. The caller hashes the returned paths against the verification snapshot tree; this
 * module performs no hashing and does not alter planning decisions.
 */

import { posix } from "node:path";

import { LOCKFILE } from "../repo/lockfiles.js";
import type { NarrowingInput } from "./check-narrowing.js";
import type { GateCheck } from "./pipeline-steps.js";
import { staticScriptReadInputs } from "./script-reads.js";

export const CHECK_INPUT_MODEL_SCHEMA = "diffci.check-inputs.v1" as const;

/** A finite check input description. Directory roots mean every tracked tree entry beneath them. */
export interface BoundedCheckInputs {
  schema: typeof CHECK_INPUT_MODEL_SCHEMA;
  kind: "script" | "per-file";
  /** Individual repository files the check reads. */
  files: string[];
  /** Directory roots the check walks or otherwise reads recursively. */
  directories: string[];
  /** Configuration, package manifests and lockfiles that affect the command. */
  configuration: string[];
}

const ESLINT_CONFIG = /^(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.(?:js|cjs|json|ya?ml))?|\.eslintignore)$/;
const PRETTIER_CONFIG = /^(?:\.prettierrc(?:\.(?:json5?|ya?ml|toml|[cm]?[jt]s))?|prettier\.config\.[cm]?[jt]s|\.prettierignore|\.editorconfig)$/;
const RELATIVE_CONFIG_REFERENCE = /(?:\b(?:from|require|import)\s*\(?\s*|["'`])(?:\.\.?(?:[/\\]))/;
const SAFE_PATH = /^[\w./@+-]+$/;

/** Whether a tree path is package/tool metadata that must invalidate a bounded check key. */
export function isCheckConfigurationPath(path: string): boolean {
  const base = posix.basename(path);
  return base === "package.json" || LOCKFILE.test(base) || ESLINT_CONFIG.test(base) || PRETTIER_CONFIG.test(base);
}

function unique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function normalPath(path: string): string | undefined {
  if (!SAFE_PATH.test(path) || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return undefined;
  const normalized = posix.normalize(path).replace(/^\.\//, "");
  return normalized === "." || normalized.startsWith("../") ? undefined : normalized;
}

function words(command: string): string[] | undefined {
  const out: string[] = [];
  for (const match of command.trim().matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    if (match[3] !== undefined && /["']/.test(match[3])) return undefined;
    const word = match[1] ?? match[2] ?? match[3]!;
    if (/[;&|`$()<>\\]/.test(word)) return undefined;
    out.push(word);
  }
  return out.length ? out : undefined;
}

interface NarrowedToolCommand {
  tool: "eslint" | "prettier";
  targets: string[];
  config?: string;
  ignore?: string;
}

/** Parse only the safe concrete form that Core creates for a NARROWED eslint/prettier leaf. */
function narrowedToolCommand(command: string): NarrowedToolCommand | undefined {
  const all = words(command);
  if (!all) return undefined;
  let index = 0;
  if (all[index] === "npx") {
    index += 1;
    if (all[index] === "--no-install") index += 1;
  }
  const tool = all[index];
  if (tool !== "eslint" && tool !== "prettier") return undefined;
  index += 1;
  const booleanFlags = tool === "eslint"
    ? new Set(["--cache", "--quiet", "--color", "--no-color", "--no-warn-ignored", "--no-error-on-unmatched-pattern", "--report-unused-disable-directives", "--pass-on-no-patterns"])
    : new Set(["--check", "-c", "--list-different", "-l", "--ignore-unknown", "-u", "--no-error-on-unmatched-pattern"]);
  const valueFlags = tool === "eslint"
    ? new Set(["--ext", "-c", "--config", "-f", "--format", "--ignore-path"])
    : new Set(["--config", "--ignore-path", "--log-level", "--end-of-line"]);
  const targets: string[] = [];
  let config: string | undefined;
  let ignore: string | undefined;
  let prettierCheck = false;
  for (; index < all.length; index += 1) {
    const token = all[index]!;
    if (!token.startsWith("-")) {
      targets.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const flag = equals < 0 ? token : token.slice(0, equals);
    if (booleanFlags.has(flag)) {
      if (tool === "prettier" && ["--check", "-c", "--list-different", "-l"].includes(flag)) prettierCheck = true;
      continue;
    }
    if (!valueFlags.has(flag)) return undefined;
    const value = equals < 0 ? all[++index] : token.slice(equals + 1);
    if (!value || value.startsWith("-")) return undefined;
    if (flag === "-c" || flag === "--config") config = value;
    if (flag === "--ignore-path") ignore = value;
  }
  if (targets.length === 0 || (tool === "prettier" && !prettierCheck)) return undefined;
  const normalizedTargets = targets.map(normalPath);
  if (normalizedTargets.some((path) => path === undefined)) return undefined;
  const normalizedConfig = config === undefined ? undefined : normalPath(config);
  const normalizedIgnore = ignore === undefined ? undefined : normalPath(ignore);
  if ((config !== undefined && !normalizedConfig) || (ignore !== undefined && !normalizedIgnore)) return undefined;
  return { tool, targets: normalizedTargets as string[], ...(normalizedConfig ? { config: normalizedConfig } : {}), ...(normalizedIgnore ? { ignore: normalizedIgnore } : {}) };
}

function configurationForTool(input: NarrowingInput, tool: NarrowedToolCommand["tool"], targets: readonly string[], explicit: readonly string[]): string[] | undefined {
  const files = input.files ?? [];
  const fileSet = new Set(files);
  if (explicit.some((path) => !fileSet.has(path))) return undefined;
  const configPattern = tool === "eslint" ? ESLINT_CONFIG : PRETTIER_CONFIG;
  const targetAffected = (config: string) => {
    const directory = posix.dirname(config);
    return directory === "." || targets.some((target) => target.startsWith(`${directory}/`));
  };
  const toolConfig = files.filter((path) => configPattern.test(posix.basename(path)) && targetAffected(path));
  // A relative import/extends can load arbitrary repository code. It will be representable in a
  // later model, but declining it now is safer than treating the direct config file as complete.
  if (toolConfig.some((path) => RELATIVE_CONFIG_REFERENCE.test(input.read(path) ?? ""))) return undefined;
  return unique([
    ...files.filter(isCheckConfigurationPath),
    ...explicit,
  ]);
}

function scriptInputs(check: GateCheck, input: NarrowingInput): BoundedCheckInputs | undefined {
  const reads = staticScriptReadInputs(check, input);
  if (!reads || !input.files) return undefined;
  const tracked = new Set(input.files);
  const files = new Set(reads.closure);
  const directories = new Set<string>();
  for (const path of reads.paths) {
    if (tracked.has(path)) files.add(path);
    else directories.add(path);
  }
  return {
    schema: CHECK_INPUT_MODEL_SCHEMA,
    kind: "script",
    files: unique(files),
    directories: unique(directories),
    // package.json changes a `npm run` script body even when the shell command remains stable;
    // all lockfiles cover the locally installed tools a static script imports or runs under.
    configuration: unique(input.files.filter(isCheckConfigurationPath)),
  };
}

function perFileInputs(check: GateCheck, input: NarrowingInput): BoundedCheckInputs | undefined {
  if (check.decision !== "NARROWED" || !input.files) return undefined;
  const parsed = narrowedToolCommand(check.command);
  if (!parsed) return undefined;
  const tracked = new Set(input.files);
  if (parsed.targets.some((path) => !tracked.has(path))) return undefined;
  const explicit = [parsed.config, parsed.ignore].filter((path): path is string => path !== undefined);
  const configuration = configurationForTool(input, parsed.tool, parsed.targets, explicit);
  if (!configuration) return undefined;
  return {
    schema: CHECK_INPUT_MODEL_SCHEMA,
    kind: "per-file",
    files: unique(parsed.targets),
    directories: [],
    configuration,
  };
}

/**
 * Return the finite inputs a check may use for an across-tree content key. `undefined` is the
 * intentional fail-closed answer for every other check kind.
 */
export function boundedCheckInputs(check: GateCheck, input: NarrowingInput): BoundedCheckInputs | undefined {
  return check.kind === "script" ? scriptInputs(check, input) : perFileInputs(check, input);
}
