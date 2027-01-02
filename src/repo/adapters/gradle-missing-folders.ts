import { posix } from "node:path";
import { withoutSourceSets } from "./gradle-source-sets.js";

/**
 * A Java or Kotlin folder that `sourceSets` names and the repository does not hold (#623). Usually it is left over
 * from a folder that was deleted, but a build may also generate code there, from inputs DiffCI can't see. It
 * counts as empty only when nothing in the repository suggests the second; any doubt keeps full validation.
 */

/** Whether a file below `folder` could match one of these `.gitignore` rules, whose paths start at the same
 * directory. Unlike the matcher in gitignore.ts, a rule that can't be read counts as a match, and `!` rules are
 * not followed. */
function mayIgnore(rules: string, folder: string): boolean {
  const names = folder.split("/");
  return rules.split(/\r?\n/).map((line) => line.trim()).some((line) => {
    if (!line || /^[#!]/.test(line)) return false;
    if (line.includes("\\")) return true;
    const parts = line.replace(/\/+$/, "").replace(/^\//, "").split("/");
    const matches = (part: string, name: string) => new RegExp(`^${part.replace(/\[[^\]]*\]/g, "?").replace(/[.+^${}()|[\]]/g, "\\$&").replace(/\*+/g, ".*").replace(/\?/g, ".")}$`).test(name);
    // From the folder `at`: every name matches until the rule ends (a parent is ignored) or the folder does
    // (something in it is). `**` stands for any number of folders.
    const from = (at: number) => {
      const any = parts.indexOf("**");
      return (any === -1 ? parts : parts.slice(0, any)).every((part, index) => at + index >= names.length || matches(part, names[at + index]!));
    };
    // A rule without a slash holds at every depth, and may name the files themselves.
    if (parts.length === 1 && !/^\//.test(line)) return names.some((_, at) => from(at)) || ["Any.java", "Any.kt"].some((name) => matches(parts[0]!, name)) || /\.(?:java|kt)\b/.test(line);
    return parts[0] === "**" ? parts.length < 2 || mayIgnoreAnywhere(parts.slice(1), names, matches) : from(0);
  });
}

/** The rest of a `**` rule, at any depth of the folder. Past the folder's end it may name what is inside. */
function mayIgnoreAnywhere(parts: string[], names: string[], matches: (part: string, name: string) => boolean): boolean {
  const any = parts.indexOf("**");
  const head = any === -1 ? parts : parts.slice(0, any);
  return names.some((_, at) => head.every((part, index) => at + index >= names.length || matches(part, names[at + index]!)))
    // `**/*.java` starts below the folder.
    || head.length === 1 && (["Any.java", "Any.kt"].some((name) => matches(head[0]!, name)) || /\.(?:java|kt)\b/.test(head[0]!));
}

/** Names that say nothing about one folder: `src/main/java` is in most build files. */
const COMMON_NAME = /^(?:src|main|test|androidTest|debug|release|java|kotlin)$/;
/** Files that may run a generator or unpack sources, other than Gradle's own. */
const SCRIPT = /\.(?:sh|bash|zsh|ps1|bat|cmd|py|rb|pl|js|mjs|cjs|ts|groovy|mk|properties|ya?ml|json|toml|cmake)$|(?:^|\/)(?:Makefile|Justfile|Dockerfile|Jenkinsfile|Fastfile|CMakeLists\.txt|\.gitmodules)$/i;
const GRADLE_FILE = /\.gradle(?:\.kts)?$/;

/** Whether `folder`, relative to the repository, can count as empty. `local` is the same folder from its project. */
export function missingFolderIsEmpty(folder: string, local: string, files: readonly string[], read: (path: string) => string, exists: (path: string) => boolean): boolean {
  const names = local.split("/");
  // `exists`: an empty directory can be a submodule that was not fetched, or what a build left behind.
  if (names.length < 2 || names[0] !== "src" || names.some((name) => /^gen|gen(?:erated)?$|build|out(?:put)?s?$/i.test(name)) || exists(folder)) return false;
  // Without a name of its own, a mention elsewhere can't be told apart from another folder's.
  const own = names.find((name) => !COMMON_NAME.test(name));
  if (!own) return false;
  const tracked = new Set(files);
  for (let parent = posix.dirname(folder); ; parent = posix.dirname(parent)) {
    const rules = parent === "." ? ".gitignore" : `${parent}/.gitignore`;
    if (tracked.has(rules) && mayIgnore(read(rules), parent === "." ? folder : folder.slice(parent.length + 1))) return false;
    if (parent === ".") break;
  }
  const mention = new RegExp(`(?<![\\w-])${own.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`);
  return !files.some((file) => GRADLE_FILE.test(file) ? mention.test(withoutSourceSets(read(file))) : SCRIPT.test(file) && mention.test(read(file)));
}
