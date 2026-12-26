// SPDX-License-Identifier: MIT
import { posix } from "node:path";
import { matchesGlob } from "@diffci.com/core/repo/test-discovery";
import { parse } from "yaml";

/**
 * Checks a repository runs through Turborepo (#115, 2026-12-24). `turbo run lint` covers every package, and
 * Turborepo itself can limit it to the packages a change reaches, dependents included: `--filter=...[<base>]`.
 * DiffCI adds only that filter, so Turborepo still decides what runs, in which order, and what its cache answers.
 *
 * The filter knows package boundaries and declared dependencies, nothing else. So the whole check runs when a
 * changed file is outside every workspace package (a root config every package may load), or when a turbo.json
 * has a root task (`//#lint`) or reads files outside its package, which the filter would not follow.
 */
export interface WorkspaceRepository {
  /** Every tracked path. */
  files: readonly string[];
  read: (path: string) => string | undefined;
  /** package.json `workspaces`. pnpm declares its own in pnpm-workspace.yaml. */
  workspaces?: unknown;
}

/** Task names and `--flag` or `--flag=value` options. Anything else, `--` included, is left as written. */
const TURBO_WORD = /^(?:[\w:.@/-]+(?:#[\w:.-]+)?|--?[\w-]+(?:=[\w./:@,-]+)?)$/;
/** Options that already choose packages, move the root, or run nothing. */
const TURBO_SCOPING = /^(?:-F|--(?:filter|affected|scope|since|include-dependencies|no-deps|cwd|root-turbo-json|dry|dry-run|graph|only|parallel|single-package|pkg-inference-root))(?:=|$)/;

/** The script body as `turbo run ...` words, when it is one plain Turborepo run of every package. */
export function plainTurboRun(body: string): string[] | undefined {
  const words = body.trim().split(/\s+/);
  if (words[0] !== "turbo") return undefined;
  const rest = words.slice(words[1] === "run" ? 2 : 1);
  if (rest.length === 0 || rest[0]!.startsWith("-") || rest.includes("--")) return undefined;
  // Without `run`, only a name that is no turbo command of its own is a task.
  if (words[1] !== "run" && /^(?:bin|boundaries|clone|config|daemon|devtools|docs|generate|gen|info|link|login|logout|ls|prune|query|scan|telemetry|unlink|watch)$/.test(rest[0]!)) return undefined;
  return rest.every((word) => TURBO_WORD.test(word) && !TURBO_SCOPING.test(word)) ? rest : undefined;
}

function workspacePatterns(repository: WorkspaceRepository): string[] {
  const pnpm = repository.read("pnpm-workspace.yaml");
  let declared: unknown = repository.workspaces;
  if (pnpm !== undefined) {
    try { declared = (parse(pnpm) as { packages?: unknown } | null)?.packages; } catch { return []; }
  } else if (declared && typeof declared === "object" && !Array.isArray(declared)) declared = (declared as { packages?: unknown }).packages;
  return Array.isArray(declared) ? declared.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.replace(/^(!?)\.\//, "$1").replace(/\/+$/, "")) : [];
}

/** Finds the workspace package that holds a path, or a directory with `marker` when one is named. */
export function workspaceOwner(repository: WorkspaceRepository, marker?: string): (path: string) => string | undefined {
  const patterns = workspacePatterns(repository);
  const included = patterns.filter((pattern) => !pattern.startsWith("!"));
  const excluded = patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1));
  const tracked = new Set(repository.files);
  const member = (directory: string) => (marker !== undefined && tracked.has(`${directory}/${marker}`)) || (tracked.has(`${directory}/package.json`)
    && included.some((pattern) => matchesGlob(directory, pattern)) && !excluded.some((pattern) => matchesGlob(directory, pattern)));
  return (path) => {
    let directory = posix.dirname(path);
    while (directory !== "." && !member(directory)) directory = posix.dirname(directory);
    return directory === "." ? undefined : directory;
  };
}

/** Why Turborepo's filter could miss something this change reaches, or undefined when it cannot. */
export function turboFilterBlocker(changedPaths: readonly string[], repository: WorkspaceRepository): string | undefined {
  const configs = repository.files.filter((path) => posix.basename(path) === "turbo.json" || posix.basename(path) === "turbo.jsonc");
  if (!configs.some((path) => path === "turbo.json" || path === "turbo.jsonc")) return "there is no root turbo.json";
  for (const path of configs) {
    const text = repository.read(path);
    if (text === undefined) return `${path} could not be read`;
    if (/["']\/\/#/.test(text)) return `${path} has a root task, which the package filter leaves out`;
    if (/\$TURBO_ROOT\$|["']!?\.\.\//.test(text)) return `${path} has a task that reads files outside its package`;
  }
  const owner = workspaceOwner(repository);
  const outside = changedPaths.find((path) => owner(path) === undefined);
  return outside === undefined ? undefined : `${outside} is outside every workspace package`;
}

/** Turborepo's own count from its run summary (`Cached:    2 cached, 3 total`), the last one printed. */
export function turboCacheHits(output: string): { cached: number; total: number } | undefined {
  const plain = output.replace(/\u001b\[[0-9;]*m/g, "");
  const summary = [...plain.matchAll(/^\s*Cached:\s+(\d+) cached, (\d+) total\s*$/gm)].at(-1);
  return summary ? { cached: Number(summary[1]), total: Number(summary[2]) } : undefined;
}
