import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Companion checks for a verified change (issue #393): a dependency change without its lockfile, a Rails
 * migration without its schema dump. The rules are Core's `planner/companion-checks`; this reads the files at
 * the base and the head and applies the repository's `companions` setting.
 */
export interface CompanionFinding {
  code: string;
  files: string[];
  message: string;
  fix: string;
}

export interface CompanionEngine {
  companionFindings(input: {
    changedPaths: readonly string[];
    readBase: (path: string) => string | undefined;
    readHead: (path: string) => string | undefined;
    exists: (path: string) => boolean;
  }): CompanionFinding[];
}

export interface CompanionSettings {
  mode: "warn" | "off";
  ignore: string[];
}

function jsonFile(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** `diffci.json` `companions` (or the `diffci` key of package.json); the default is to warn about everything. */
export function readCompanionSettings(repoPath: string): CompanionSettings {
  const raw = jsonFile(join(repoPath, "diffci.json"))?.companions ?? (jsonFile(join(repoPath, "package.json"))?.diffci as Record<string, unknown> | undefined)?.companions;
  const config = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const ignore = Array.isArray(config.ignore) ? config.ignore.filter((code): code is string => typeof code === "string") : [];
  return { mode: config.mode === "off" ? "off" : "warn", ignore };
}

/** Engines pinned before the companion rules existed do not have them; the check then reports nothing. */
async function loadEngine(): Promise<CompanionEngine | undefined> {
  try {
    // The pinned Core may predate the module, so its types may not have it either; the guard below covers that.
    // @ts-ignore TS2307 until the pin includes planner/companion-checks
    const engine = await import("@diffci.com/core/planner/companion-checks") as Partial<CompanionEngine>;
    return typeof engine.companionFindings === "function" ? engine as CompanionEngine : undefined;
  } catch {
    return undefined;
  }
}

function gitShow(repoPath: string, ref: string, path: string): string | undefined {
  try {
    return execFileSync("git", ["show", `${ref}:${path}`], { cwd: repoPath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  } catch {
    return undefined;
  }
}

function gitHasFile(repoPath: string, ref: string, path: string): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}:${path}`], { cwd: repoPath, stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export interface CompanionChange {
  repoPath: string;
  baseSha: string;
  /** "worktree" reads the head from disk; a commit reads it from git. */
  head: "worktree" | { commit: string };
  changedPaths: readonly string[];
  /** Replaces the repository's own `companions` setting (tests). */
  settings?: CompanionSettings;
  /** Replaces the pinned Core engine (tests). */
  engine?: CompanionEngine;
}

/** The companion gaps in this change, minus the ones the repository ignores. Never throws. */
export async function collectCompanionFindings(change: CompanionChange): Promise<CompanionFinding[]> {
  try {
    const settings = change.settings ?? readCompanionSettings(change.repoPath);
    if (settings.mode === "off" || !change.changedPaths.length) return [];
    const engine = change.engine ?? await loadEngine();
    if (!engine) return [];
    const { repoPath, baseSha, head } = change;
    const cache = new Map<string, string | undefined>();
    const readHead = (path: string): string | undefined => {
      if (head === "worktree") {
        const absolute = join(repoPath, path);
        try { return existsSync(absolute) ? readFileSync(absolute, "utf8") : undefined; } catch { return undefined; }
      }
      const key = `head\0${path}`;
      if (!cache.has(key)) cache.set(key, gitShow(repoPath, head.commit, path));
      return cache.get(key);
    };
    const readBase = (path: string): string | undefined => {
      const key = `base\0${path}`;
      if (!cache.has(key)) cache.set(key, gitShow(repoPath, baseSha, path));
      return cache.get(key);
    };
    const exists = (path: string): boolean => head === "worktree" ? existsSync(join(repoPath, path)) : gitHasFile(repoPath, head.commit, path);
    const ignored = new Set(settings.ignore);
    return engine.companionFindings({ changedPaths: change.changedPaths, readBase, readHead, exists }).filter((finding) => !ignored.has(finding.code));
  } catch {
    return [];
  }
}

/** One summary line per finding. */
export function formatCompanionFinding(finding: CompanionFinding): string {
  return `  companion: ${finding.code}: ${finding.message}. ${finding.fix}`;
}
