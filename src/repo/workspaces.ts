// SPDX-License-Identifier: MIT
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { matchesGlob } from "./test-discovery.js";

/** What has been read during the current `sharingWorkspaces` call; undefined outside one. */
let shared: { roots: Map<string, string[]>; packages: Map<string, Map<string, string>> } | undefined;

/**
 * Reads each directory's workspaces once while `run` is running. Listing them walks the whole tree, and every
 * Vitest config and path project asks for them: that took 66 of Strapi's 72 seconds (#610). Only for synchronous
 * work, so nothing outlives the call and a later analysis sees the files as they are then.
 */
export function sharingWorkspaces<T>(run: () => T): T {
  if (shared) return run();
  shared = { roots: new Map(), packages: new Map() };
  try { return run(); } finally { shared = undefined; }
}

/** Read declared workspace membership without executing manifests or following symlinks. */
export function declaredWorkspaceRoots(repoPath: string): string[] {
  let roots = shared?.roots.get(repoPath);
  if (!roots) {
    roots = readWorkspaceRoots(repoPath);
    shared?.roots.set(repoPath, roots);
  }
  return [...roots];
}

/** Workspace package names of the repository at `repoPath`, with their directories. The first of two equal names wins. */
export function workspacePackageDirectories(repoPath: string): ReadonlyMap<string, string> {
  const known = shared?.packages.get(repoPath);
  if (known) return known;
  const packages = new Map<string, string>();
  for (const root of declaredWorkspaceRoots(repoPath)) {
    let name: unknown;
    try { name = JSON.parse(readFileSync(join(repoPath, root, "package.json"), "utf8"))?.name; } catch { continue; }
    if (typeof name === "string" && !packages.has(name)) packages.set(name, join(repoPath, root));
  }
  shared?.packages.set(repoPath, packages);
  return packages;
}

function readWorkspaceRoots(repoPath: string): string[] {
  let pkg;
  try { pkg = JSON.parse(readFileSync(join(repoPath, "package.json"), "utf8")); }
  catch { return []; }
  const declared = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
  let patterns: unknown = declared;
  const pnpm = join(repoPath, "pnpm-workspace.yaml");
  if (existsSync(pnpm)) patterns = parse(readFileSync(pnpm, "utf8"))?.packages;
  if (!Array.isArray(patterns) || patterns.some(p => typeof p !== "string" || p.startsWith("/") || p.includes("\\") || p.split("/").includes(".."))) return [];
  const candidates: string[] = [];
  const ignored = new Set(["node_modules", "dist", "build", "coverage", "tmp", "temp"]);
  function walk(root: string): void {
    for (const entry of readdirSync(join(repoPath, root), { withFileTypes: true })) {
      if (!entry.isDirectory() || ignored.has(entry.name) || entry.name.startsWith(".")) continue;
      const path = root ? `${root}/${entry.name}` : entry.name;
      if (existsSync(join(repoPath, path, "package.json"))) candidates.push(path);
      walk(path);
    }
  }
  walk("");
  return candidates.filter(path => patterns.some(p => !p.startsWith("!") && matchesGlob(path, p)) && !patterns.some(p => p.startsWith("!") && matchesGlob(path, p.slice(1)))).sort();
}
