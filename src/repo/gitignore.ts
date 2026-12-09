/**
 * A deliberately small, fail-closed reader for `.gitignore` entries. It only answers whether a file
 * that is missing from the checkout is one the repository says is generated, so DiffCI can scope the
 * missing edge instead of treating it as an unknown hole. Unsupported positive patterns are skipped,
 * and an unsupported negative rule makes no path ignorable rather than guessing that a source file
 * is external. A supported negation re-includes a path even below an excluded directory, which Git
 * would not do; that only ever reports a generated file as not ignored, which keeps it fail-closed.
 */

interface IgnoreRules { rules: Array<{ pattern: RegExp; negated: boolean }>; unknownNegation: boolean }

function parseRules(text: string): IgnoreRules {
  const rules: IgnoreRules["rules"] = [];
  let unknownNegation = false;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    // Escapes and character classes have Git-specific rules. Refusing them is safer than a
    // partial translation that could misclassify a real first-party module as generated.
    if (!line || /[\\[\]]/.test(line)) { if (negated) unknownNegation = true; continue; }
    const directory = line.endsWith("/");
    if (directory) line = line.slice(0, -1);
    const anchored = line.startsWith("/") || line.includes("/");
    line = line.replace(/^\//, "");
    let source = "";
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index]!;
      if (char === "*" && line[index + 1] === "*") {
        if (line[index + 2] === "/") { source += "(?:.*/)?"; index += 2; }
        else { source += ".*"; index += 1; }
      } else if (char === "*") source += "[^/]*";
      else if (char === "?") source += "[^/]";
      // Backslashes were refused above; escaping them as well keeps this a complete escape on its own.
      else source += char.replace(/[.*+^${}()|\\]/g, "\\$&");
    }
    try {
      rules.push({ pattern: new RegExp(`${anchored ? "^" : "(?:^|.*/)"}${source}${directory ? "(?:/.*)?$" : "$"}`), negated });
    } catch { if (negated) unknownNegation = true; }
  }
  return { rules, unknownNegation };
}

/** Matches repository-relative paths against the root `.gitignore` only. */
export function rootGitIgnoreMatcher(read: (path: string) => string | undefined): (path: string) => boolean {
  const { rules, unknownNegation } = parseRules(read(".gitignore") ?? "");
  return (path) => {
    if (unknownNegation) return false;
    let ignored = false;
    for (const rule of rules) if (rule.pattern.test(path)) ignored = !rule.negated;
    return ignored;
  };
}

/**
 * Matches repository-relative paths against the root `.gitignore` and every nested `.gitignore` on the
 * path's ancestor directories, deeper files taking precedence as in Git. A nested file's patterns are
 * relative to its own directory. Files are read at most once.
 */
export function gitIgnoreMatcher(read: (path: string) => string | undefined): (path: string) => boolean {
  const cache = new Map<string, IgnoreRules>();
  const rulesFor = (directory: string): IgnoreRules => {
    let found = cache.get(directory);
    if (!found) {
      found = parseRules(read(directory ? `${directory}/.gitignore` : ".gitignore") ?? "");
      cache.set(directory, found);
    }
    return found;
  };
  return (path) => {
    const parts = path.split("/");
    let ignored = false;
    for (let depth = 0; depth < parts.length; depth += 1) {
      const directory = parts.slice(0, depth).join("/");
      const { rules, unknownNegation } = rulesFor(directory);
      if (unknownNegation) return false;
      const relativePath = parts.slice(depth).join("/");
      for (const rule of rules) if (rule.pattern.test(relativePath)) ignored = !rule.negated;
    }
    return ignored;
  };
}
