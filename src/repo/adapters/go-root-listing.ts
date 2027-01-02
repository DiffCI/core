import { posix } from "node:path";

/** `"."`, `".."`, `"../.."` or `"../"`, alone or followed by a segment with a wildcard, and the character before it. */
const PARENT_PATH = /(\S)\s*(["`])((?:\.\.?\/)*\.\.?\/?|(?:\.\.?\/)*[^"`/\n]*[*?[][^"`\n]*)\2/g;
const LISTS = /(?<!\bfunc\s*\([^()]*\)\s*)\b(?:Walk|WalkDir|ReadDir|Readdir|Readdirnames|Glob|DirFS)\s*\(/;
/** Ways to find the repository's root, or its files, that need no parent path. */
const FINDS_ROOT = [/["`]ls-files["`]/, /--show-toplevel/];
/** Called with a string that is text here, not a folder to open. */
const COMPARES_TEXT = /\bstrings\s*\.\s*\w+\s*\([^()"`]*$/;
/** The rest of a `Join` whose next parts go up further or name a folder: `, "..", "testdata"`. */
const NAMES_FOLDER = /^(?:\s*,\s*["`]\.\.["`])*\s*,\s*["`][\w-]+["`/.]/;

/**
 * Whether the Go file `path` may list the whole repository, and so read a file there without naming it or its
 * folder (#626): `filepath.WalkDir("../..", …)`, a helper called with `"../.."`, `git ls-files`. Errs towards
 * true. A parent path that is plain data, such as a table of targets in a file that lists nothing, is not one.
 */
export function mayListGoRepository(path: string, content: string): boolean {
  const code = content.replace(/^[ \t]*\/\/.*$/gm, "");
  if (FINDS_ROOT.some((pattern) => pattern.test(code))) return true;
  if (/["`]go\.mod["`]/.test(code) && /\bGetwd\s*\(/.test(code)) return true;
  const lists = LISTS.test(code);
  // The source file's own path, climbed or listed. A logger that only prints its caller does neither.
  if (/\bruntime\s*\.\s*Caller\s*\(/.test(code) && (lists || /\bDir\s*\([^()]*\bDir\s*\(/.test(code))) return true;
  const depth = path.split("/").length - 1;
  for (const match of code.matchAll(PARENT_PATH)) {
    const [text, before, , value] = match;
    const rest = code.slice(match.index + text.length);
    // `Join("..", "testdata")` is that folder, which a reader search finds by name.
    if ((before === "(" || before === ",") && NAMES_FOLDER.test(rest)) continue;
    // A map's key, or text to compare with.
    if (/^\s*:(?!=)/.test(rest) || COMPARES_TEXT.test(code.slice(Math.max(0, match.index - 200), match.index + 1))) continue;
    const fixed = value!.replace(/(?:^|\/)[^/]*[*?[].*$/, "");
    const climbs = posix.normalize(fixed || ".").split("/").filter((segment) => segment === "..").length;
    // A later argument (`Join(dir, "..")`, `check(t, "..")`) starts from a folder unknown here.
    if (before === "," && climbs > 0) return true;
    if (climbs >= depth && (lists || before === "(" || before === "=")) return true;
  }
  return false;
}

/** Go files a test can run: every one except a program in a folder without tests. */
export function goFilesTestsMayRun(files: readonly string[], read: (path: string) => string | undefined): string[] {
  const go = files.filter((path) => path.endsWith(".go"));
  const tested = new Set(go.filter((path) => path.endsWith("_test.go")).map((path) => posix.dirname(path)));
  return go.filter((path) => tested.has(posix.dirname(path)) || !/^package\s+main\b/m.test(read(path) ?? ""));
}
