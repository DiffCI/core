import { readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { ObservationEnvironment } from "./context.js";
import { preferencePath } from "./telemetry.js";

/**
 * Where the graph build keeps each file's parsed imports between runs, so an unchanged file is not parsed again.
 * Core keys every entry by the file's text, its parse options, the TypeScript version and the extractor's own
 * source, and treats a damaged file as empty, so a hit is what parsing would return. The commands therefore share
 * one version: a separate one each would only parse everything again.
 */
export const PARSE_CACHE_VERSION = "cli-1";

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function isInside(parent: string, path: string): boolean {
  const from = relative(parent, path);
  return from === "" || (!/^\.\.(?:[\\/]|$)/.test(from) && !isAbsolute(from));
}

/**
 * The cache directory for this checkout, or undefined to parse every file:
 * - in CI, where the home directory is usually fresh, and on a kept runner would be shared with other jobs;
 * - for a repository under the temporary directory, whose cache file no later run would read. `identity` is the
 *   path Core names the file after (importRefCacheIdentity): for a temporary worktree (`verify --staged`, the
 *   pre-push hook) that is the repository it belongs to, so it shares that one's cache.
 */
export function parseCacheDirectory(identity: string, env: ObservationEnvironment, temporaryRoot = tmpdir()): string | undefined {
  if (env.DIFFCI_PARSE_CACHE === "0") return undefined;
  if ((env.CI && env.CI !== "false") || env.TF_BUILD) return undefined;
  try {
    if (isInside(realpathSync.native(temporaryRoot), realpathSync.native(identity))) return undefined;
    return join(dirname(preferencePath(env)), "cache");
  } catch { return undefined; }
}

/** Removes cache files not written for 30 days: those of deleted checkouts and earlier versions. Never fails a run. */
export function pruneParseCache(directory: string, now = Date.now()): void {
  let names: string[];
  try { names = readdirSync(directory); } catch { return; }
  for (const name of names) {
    if (!/^import-refs-[0-9a-f]{32}\.json(?:\.[0-9a-f-]{36}\.tmp)?$/.test(name)) continue;
    const path = join(directory, name);
    try { if (now - statSync(path).mtimeMs > MAX_AGE_MS) rmSync(path); } catch { /* another run removed it, or it is in use */ }
  }
}
