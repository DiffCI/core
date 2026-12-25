// SPDX-License-Identifier: MIT
import { workspaceOwner, type WorkspaceRepository } from "./turbo-checks.js";

/**
 * Checks a repository runs through Nx (#111, 2026-12-24), as turbo-checks.ts does for Turborepo. `nx run-many -t
 * lint` covers every project; `nx affected -t lint --base=<base>` covers the ones Nx finds affected, dependents
 * and uncommitted files included. Nx also follows a task's `{workspaceRoot}/...` inputs, so those need no care.
 *
 * What Nx cannot attribute is a file in no project, unless a task declares it as an input: a root ESLint config
 * every project loads usually is not. So the whole check runs for a change outside every project, and where the
 * root itself is a project, whose task may cover files that belong to the others.
 */
/** `run-many` options `affected` takes with the same meaning. Any other (`--projects`, `--all`) stays as written. */
const NX_OPTION = /^(?:--(?:targets?|exclude|parallel|maxParallel|configuration|output-style|outputStyle)=[\w:.,@/*-]+|--(?:parallel|verbose|nxBail|nx-bail|skip-nx-cache|skipNxCache|no-cloud)|-t|-c|--targets?|--exclude|--configuration)$/;
const NX_VALUE = /^[\w:.,@/*-]+$/;

/** The options of a script body that is one plain `nx run-many`, for `nx affected`. */
export function plainNxRunMany(body: string): string[] | undefined {
  const words = body.trim().split(/\s+/);
  if (words[0] !== "nx" || words[1] !== "run-many") return undefined;
  const rest = words.slice(2);
  if (!rest.some((word) => /^(?:-t|--targets?(?:=.*)?)$/.test(word))) return undefined;
  return rest.every((word) => word.startsWith("-") ? NX_OPTION.test(word) : NX_VALUE.test(word)) ? rest : undefined;
}

/** Why `nx affected` could miss something this change reaches, or undefined when it cannot. */
export function nxAffectedBlocker(changedPaths: readonly string[], repository: WorkspaceRepository): string | undefined {
  if (!repository.files.includes("nx.json")) return "there is no nx.json";
  if (repository.files.includes("project.json")) return "the repository root is an Nx project";
  try {
    if ((JSON.parse(repository.read("package.json") ?? "") as { nx?: unknown }).nx !== undefined) return "the repository root is an Nx project";
  } catch { return "package.json could not be read"; }
  const owner = workspaceOwner(repository, "project.json");
  const outside = changedPaths.find((path) => owner(path) === undefined);
  return outside === undefined ? undefined : `${outside} is outside every Nx project`;
}

/** Nx's own count from its run summary. */
export function nxCacheHits(output: string): { cached: number; total: number } | undefined {
  const plain = output.replace(/\u001b\[[0-9;]*m/g, "");
  const hits = /^Nx read the output from the cache instead of running the command for (\d+) out of (\d+) tasks\./m.exec(plain);
  if (hits) return { cached: Number(hits[1]), total: Number(hits[2]) };
  // Without that line the cache answered none; the total is the projects and the tasks they depend on.
  const ran = /^\s*NX\s+Successfully ran targets? .+? for (?:project \S+|(\d+) projects?)(?: and (\d+) tasks? (?:it|they) depends? on)?\s*$/m.exec(plain);
  // Several targets per project make the project count smaller than the task count.
  if (!ran || /Successfully ran targets /.test(plain)) return undefined;
  return { cached: 0, total: Number(ran[1] ?? 1) + Number(ran[2] ?? 0) };
}
