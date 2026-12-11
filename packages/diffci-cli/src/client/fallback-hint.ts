/**
 * How to narrow an "Unknown changed file" fallback (2026-12-11).
 *
 * WHY. A file no test reads (a CI example, a release pin, packaging metadata checked by a script) sends every
 * change to it to the full suite. DiffCI already finds who reads it (fallback_details); the fix is one line of
 * diffci.json, but nothing said so. On DiffCI Core every release version bump ran all 140 test files three
 * times on the way out because of one example YAML file.
 *
 * WHAT. One line naming the files and the two declarations, with the condition that makes each one true.
 * It never declares anything itself: "unknown file → full suite" stays the default.
 */
const PREFIX = "Unknown changed file: ";

export function unknownFileHint(fallbackReasons: readonly string[]): string | undefined {
  const paths = fallbackReasons.filter((reason) => reason.startsWith(PREFIX)).map((reason) => reason.slice(PREFIX.length));
  if (!paths.length) return undefined;
  const files = JSON.stringify(paths.slice(0, 3));
  return `  to narrow: if a test should cover ${paths.length === 1 ? "this file" : "these files"}, add to diffci.json ` +
    `"inputs": [{ "files": ${files}, "tests": ["<test file>"] }]; only if no test reads ${paths.length === 1 ? "it" : "them"}, ` +
    `"selectsNoTests": [{ "files": ${files}, "because": "<why>" }] (docs/using-diffci.md, diffci.json)`;
}
