// SPDX-License-Identifier: MIT
/** Bun versions and the bounds of the shared range grammar use stable numeric triples. */
export const numericVersion = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;

function matches([a, b, c]: number[], operator: string, parts: number[]): boolean {
  const [major, minor = 0, patch = 0] = parts;
  if (a !== major) return operator === ">=" && a > major;
  if (b < minor || (b === minor && c < patch)) return false;
  if (operator === ">=" || parts.length === 1) return true;
  if (operator === "^") return major > 0 || (b === minor && (minor > 0 || parts.length === 2 || c === patch));
  return b === minor && (operator === "~" || parts.length === 2 || c === patch);
}

/** Both readers already validate the resolved version. Prove that it satisfies the request
 * in this revision without guessing at tags, protocols or compound comparator sets. */
export function satisfiesRegistryRange(request: string, resolved: string, format: "yarn" | "bun"): boolean {
  if (request === resolved) return true;
  if (!/^\d+\.\d+\.\d+$/.test(resolved)) return false;
  if (request === "*") return true;
  if (request.length > 512 || request !== request.trim() || /[^\d.^~*>=| ]/.test(request)) return false;

  const alternatives = request.split("||");
  // Keep Yarn's existing partial versions for single plain, caret and tilde requests only.
  const requireTriple = format === "bun" || alternatives.length > 1 || request.startsWith(">=");
  if (requireTriple && !numericVersion.test(resolved)) return false;
  const version = resolved.split(".").map(Number);
  if (!version.every(Number.isSafeInteger)) return false;

  let matched = false;
  for (const alternative of alternatives) {
    const arm = alternative.trim();
    if (arm === "*") { matched = true; continue; }
    const match = /^(>= *|[~^]?)(\d+(?:\.\d+){0,2})$/.exec(arm);
    if (!match || (requireTriple && !numericVersion.test(match[2]))) return false;
    const parts = match[2].split(".").map(Number);
    if (!parts.every(Number.isSafeInteger)) return false;
    // A matching arm cannot excuse an empty or unsupported arm later in the request.
    if (matches(version, match[1].trim(), parts)) matched = true;
  }
  return matched;
}
