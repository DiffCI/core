// SPDX-License-Identifier: MIT
/**
 * Runner configurations a package's scripts name: `jest --config ./test/jest-e2e.json` (NestJS's own template),
 * `vitest run --config vitest-unit.ts`. Such a file can have any name and sit in any folder, so nothing else shows that it decides which files are tests.
 *
 * Returns each configuration's path, relative to the package, with the scripts that name it. A path outside
 * the package, one built from a variable and inline JSON are left out.
 */
import { posix } from "node:path";

const NAMED_CONFIG = {
  jest: /\bjest\b[^&|;]*?\s(?:--config|-c)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"'&|;]+))/g,
  vitest: /\bvitest\b[^&|;]*?\s(?:--config|-c)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"'&|;]+))/g,
};

export function scriptConfigs(scripts: Record<string, unknown>, runner: keyof typeof NAMED_CONFIG): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [script, command] of Object.entries(scripts)) {
    if (typeof command !== "string") continue;
    for (const match of command.matchAll(NAMED_CONFIG[runner])) {
      const value = (match[1] ?? match[2] ?? match[3])!.replaceAll("\\", "/");
      if (!/\.(?:json|[cm]?[jt]s)$/.test(value) || /[${}%*?]/.test(value) || value.startsWith("/") || /^[A-Za-z]:/.test(value)) continue;
      const path = posix.normalize(value);
      if (path.startsWith("../")) continue;
      const names = found.get(path) ?? [];
      if (!names.includes(script)) names.push(script);
      found.set(path, names);
    }
  }
  return found;
}
