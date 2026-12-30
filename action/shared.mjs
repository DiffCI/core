// SPDX-License-Identifier: MIT
// Text shared by the pull request comment (impact.mjs) and the merge gate check run (check-run.mjs).
// No dependencies, like the rest of action/.

const UNKNOWN_FILE_PREFIX = "Unknown changed file: ";
const USING_DIFFCI = "https://github.com/DiffCI/core/blob/main/docs/using-diffci.md";

/** Inline code outside a table, where a backslash or a `|` is shown as written. */
function code(text) {
  return `\`${String(text).replace(/`/g, "'")}\``;
}

/**
 * The closing attribution. "minimal" keeps the link to DiffCI and drops the request to star it; any other
 * value, including none, keeps the request. Set with the Action's `attribution` input.
 */
export function attributionTail(attribution) {
  const via = "Via [DiffCI](https://github.com/DiffCI/core), open source (MIT).";
  return attribution === "minimal" ? via : `${via} Helpful? [⭐ Star DiffCI/core](https://github.com/DiffCI/core) so others can find it.`;
}

/**
 * How to narrow an "Unknown changed file" fallback, for the pull request comment and the check run. It is
 * the same advice as fallback-hint.ts prints in the CLI, in markdown. It declares nothing: an unknown
 * file still means the full suite. Returns undefined when no reason is an unknown file.
 */
export function narrowHint(reasons) {
  const paths = (Array.isArray(reasons) ? reasons : [])
    .filter((reason) => typeof reason === "string" && reason.startsWith(UNKNOWN_FILE_PREFIX))
    .map((reason) => reason.slice(UNKNOWN_FILE_PREFIX.length));
  if (paths.length === 0) return undefined;
  const files = JSON.stringify(paths.slice(0, 3)).replace(/@/g, "@\u200b").replace(/\r?\n/g, " ").slice(0, 300);
  const one = paths.length === 1;
  return (
    `To narrow: if a test should cover ${one ? "this file" : "these files"}, add ${code(`"inputs": [{ "files": ${files}, "tests": ["<test file>"] }]`)} to \`diffci.json\`; ` +
    `only if no test reads ${one ? "it" : "them"}, add ${code(`"selectsNoTests": [{ "files": ${files}, "because": "<why>" }]`)}. [How](${USING_DIFFCI})`
  );
}
