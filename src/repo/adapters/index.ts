import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { rustAdapter } from "./rust.js";
import { goAdapter } from "./go.js";
import { gradleAdapter } from "./gradle.js";
import { mavenAdapter } from "./maven.js";
import { pythonAdapter } from "./python.js";
import { vueAdapter } from "./vue.js";
import { zigAdapter } from "./zig.js";
import type { RepositoryAdapter } from "./types.js";

export const REPOSITORY_ADAPTERS: readonly RepositoryAdapter[] = [vueAdapter, goAdapter, mavenAdapter, gradleAdapter, pythonAdapter, rustAdapter, zigAdapter];

/** Never follows symlinks or scans dependency/build output directories. */
export function adapterFiles(root: string, exclusions: readonly string[] = []): string[] {
  const ignored = new Set([".git", "node_modules", "vendor", ".next", "dist", "build", "coverage", "tmp", "temp"]);
  const files: string[] = [];
  function walk(dir: string, prefix: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (exclusions.some((excluded) => path === excluded || path.startsWith(`${excluded}/`))) continue;
      // Cargo writes to `target/`, never `build/`: beside a Cargo.toml, `build/` is source (a build
      // script's modules, Storytold's `crates/text/build/web_fonts.rs`), and `target/` is output.
      const cargo = (entry.name === "target" || entry.name === "build") && existsSync(join(dir, "Cargo.toml"));
      const mavenOutput = entry.name === "target" && existsSync(join(dir, "pom.xml"));
      if (entry.isDirectory() && (entry.name === "build" ? cargo : !ignored.has(entry.name) && !cargo && !mavenOutput)) walk(join(dir, entry.name), path);
      else if (entry.isFile()) files.push(path);
    }
  }
  walk(root, "");
  return files.sort();
}
