// SPDX-License-Identifier: MIT
import { contribution, type AdapterContext, type AdapterContribution, type RepositoryAdapter } from "./types.js";

/**
 * Elixir (Mix + ExUnit) repositories, step 1 of #590: detect a single Mix project (`mix.exs`) and
 * discover its ExUnit test files (`test/**\/*_test.exs`). Static reading only; Elixir and Mix are
 * never executed.
 *
 * Not registered in REPOSITORY_ADAPTERS yet: registration waits until module dependency linking
 * and `mix test` command generation land. Every analyzed Mix project records a blocker so an
 * incomplete graph never looks like "nothing affected".
 */

const IGNORED_DIRS = new Set(["deps", "_build", ".elixir_ls"]);

function isIgnored(path: string): boolean {
  return path.split("/").slice(0, -1).some(segment => IGNORED_DIRS.has(segment));
}

function mixManifests(files: readonly string[]): string[] {
  return files
    .filter(file => (file === "mix.exs" || file.endsWith("/mix.exs")) && !isIgnored(file))
    .sort();
}

function isElixirSource(file: string): boolean {
  return /^lib\/.*\.ex$/.test(file) && !isIgnored(file);
}

function isExUnitTest(file: string): boolean {
  return /^test\/.*_test\.exs$/.test(file) && !isIgnored(file);
}

export function analyzeElixir(context: AdapterContext): AdapterContribution {
  const result = contribution(elixirAdapter);
  const manifests = mixManifests(context.files);

  if (!manifests.length) {
    result.blockers.push("Elixir analysis found no mix.exs");
    return result;
  }

  if (!manifests.includes("mix.exs")) {
    result.blockers.push(
      `Elixir Mix project outside the repository root (${manifests.join(", ")}) is not yet supported; full validation required`,
    );
    return result;
  }

  const sources = context.files.filter(isElixirSource).sort();
  const tests = context.files.filter(isExUnitTest).sort();

  result.sourcePaths.push(...new Set([...sources, ...tests]));
  result.testFiles.push(...tests);

  if (!tests.length) {
    result.blockers.push("Elixir Mix project contains no test/**/*_test.exs test files; full validation required");
    return result;
  }

  result.blockers.push("Elixir dependency analysis is not yet implemented; full validation required");
  return result;
}

/** Unregistered until dependency linking and `mix test` command planning land (#590). */
export const elixirAdapter: RepositoryAdapter = {
  id: "elixir",
  version: "1",
  kind: "language",
  detect: ({ files }) => mixManifests(files).length > 0,
  analyze: analyzeElixir,
};
