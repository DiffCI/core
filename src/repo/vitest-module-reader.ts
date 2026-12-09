// SPDX-License-Identifier: MIT
// Reads the modules a Vitest config imports without executing them (#405): a `./sibling` file, or a
// workspace package's exported helper such as `@repo/test-config/vitest`.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, sep } from "node:path";
import { relativeModuleReader, type ConfigModuleReader } from "./test-discovery.js";
import { declaredWorkspaceRoots } from "./workspaces.js";

const MAX_ANCESTORS = 8;

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** The file a package's `exports` map gives for `subpath` (`.` or `./vitest`), for string and conditional targets. */
function exportTarget(exports: unknown, subpath: string): string | undefined {
  if (typeof exports === "string") return subpath === "." ? exports : undefined;
  if (!exports || typeof exports !== "object" || Array.isArray(exports)) return undefined;
  const entry = (exports as Record<string, unknown>)[subpath];
  const pick = (value: unknown): string | undefined => {
    if (typeof value === "string") return value;
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    for (const condition of ["import", "default", "node", "require"]) {
      const found = pick((value as Record<string, unknown>)[condition]);
      if (found) return found;
    }
    return undefined;
  };
  return pick(entry);
}

/** Resolves `./sibling` files and workspace packages' exported modules, relative to a config's directory. */
export function workspaceModuleReader(directory: string): ConfigModuleReader {
  const sibling = relativeModuleReader(directory);
  const packages = new Map<string, string>();
  let scanned = false;
  const scan = (): void => {
    scanned = true;
    let current = directory;
    for (let depth = 0; depth < MAX_ANCESTORS; depth += 1) {
      for (const root of declaredWorkspaceRoots(current)) {
        const name = readJson(join(current, root, "package.json"))?.name;
        if (typeof name === "string" && !packages.has(name)) packages.set(name, join(current, root));
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };
  return (specifier) => {
    if (specifier.startsWith(".")) return sibling(specifier);
    const match = /^((?:@[\w.-]+\/)?[\w.-]+)(\/[\w./-]+)?$/.exec(specifier);
    if (!match) return undefined;
    if (!scanned) scan();
    const packageDirectory = packages.get(match[1]!);
    if (!packageDirectory) return undefined;
    const target = exportTarget(readJson(join(packageDirectory, "package.json"))?.exports, match[2] ? `.${match[2]}` : ".");
    if (!target || !target.startsWith("./")) return undefined;
    const file = normalize(join(packageDirectory, target));
    const inside = relative(packageDirectory, file);
    if (inside.startsWith("..") || inside.split(sep).includes("node_modules") || !existsSync(file)) return undefined;
    try { return { source: readFileSync(file, "utf8") }; } catch { return undefined; }
  };
}
