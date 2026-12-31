import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bloodAdapter, isBloodSourcePath } from "./blood.js";
import { rustAdapter } from "./rust.js";
import { goAdapter } from "./go.js";
import { gradleAdapter } from "./gradle.js";
import { mavenAdapter, mavenPomDeclaresModuleUnder } from "./maven.js";
import { pythonAdapter } from "./python.js";
import { vueAdapter } from "./vue.js";
import { zigAdapter } from "./zig.js";
import type { RepositoryAdapter } from "./types.js";

export const REPOSITORY_ADAPTERS: readonly RepositoryAdapter[] = [vueAdapter, goAdapter, mavenAdapter, gradleAdapter, pythonAdapter, rustAdapter, zigAdapter, bloodAdapter];

/** Never follows symlinks or scans dependency/build output directories. */
export function adapterFiles(root: string, exclusions: readonly string[] = []): string[] {
  const ignored = new Set([".git", "node_modules", "vendor", ".next", "dist", "build", "coverage", "tmp", "temp"]);
  const files: string[] = [];
  let mavenTargets: string[] = [];
  // Blood compiles every directory of a package, whatever its name (`compiler/drive/build/`): inside one, the
  // Blood files of an otherwise ignored directory are source. "output" lists only those files. A workspace's
  // members can be packages in such a directory too (`pkg/build/`), so below a root workspace.blood look in all of them.
  function walk(dir: string, prefix: string, blood: "none" | "package" | "output" = "none"): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (blood === "none" && entries.some(entry => (entry.name === "package.blood" || (!prefix && entry.name === "workspace.blood")) && entry.isFile())) blood = "package";
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (exclusions.some((excluded) => path === excluded || path.startsWith(`${excluded}/`))) continue;
      // Cargo writes to `target/`, never `build/`: beside a Cargo.toml, `build/` is source (a build
      // script's modules, Storytold's `crates/text/build/web_fonts.rs`), and `target/` is output.
      const cargo = (entry.name === "target" || entry.name === "build") && existsSync(join(dir, "Cargo.toml"));
      if (entry.name === "target" && entry.isDirectory() && !cargo && entries.some(sibling => sibling.name === "pom.xml" && sibling.isFile())) {
        mavenTargets.push(path);
        continue;
      }
      if (entry.isDirectory() && (entry.name === "build" ? cargo : !ignored.has(entry.name) && !cargo)) walk(join(dir, entry.name), path, blood);
      else if (entry.isDirectory() && blood !== "none" && !entry.name.startsWith(".") && entry.name !== "node_modules") walk(join(dir, entry.name), path, "output");
      else if (entry.isFile() && (blood !== "output" || isBloodSourcePath(entry.name))) files.push(path);
    }
  }
  walk(root, "");
  // `target/` beside a pom.xml is build output unless a POM of the reactor declares a module there. Any POM can,
  // not only the adjacent one (#545), so decide after the walk. A module found this way can declare more.
  for (let read = 0; mavenTargets.length && read < files.length; read++) {
    const pom = files[read]!;
    if (pom !== "pom.xml" && !pom.endsWith("/pom.xml")) continue;
    const pomPath = join(root, pom);
    const source = readFileSync(pomPath, "utf8");
    const modules = mavenTargets.filter(target => mavenPomDeclaresModuleUnder(join(root, target), dirname(pomPath), source));
    if (!modules.length) continue;
    mavenTargets = mavenTargets.filter(target => !modules.includes(target));
    for (const target of modules) walk(join(root, target), target);
    // A POM read earlier can declare a module under a target/ directory that was only found now.
    read = -1;
  }
  return files.sort();
}
