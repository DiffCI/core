// SPDX-License-Identifier: MIT
/** Platform suffixes React Native projects resolve an import through, out-of-tree platforms included (#597). */
const KNOWN_PLATFORMS = ["android", "harmony", "ios", "macos", "native", "tvos", "visionos", "web", "windows"];

const JEST_CONFIG = /(?:^|\/)(?:package\.json|jest[\w.-]*\.(?:[cm]?[jt]s|json))$/;

/**
 * Matches a platform suffix and the extension after it: `.native.js` in `src/size.native.js`. Jest's
 * `haste.platforms` can add names of its own, such as `tizen`. A `platforms` list that belongs to something else
 * only adds a suffix to look for, which can select extra tests and never too few.
 */
export function platformFilePattern(files: Iterable<string>, read: (path: string) => string | undefined): RegExp {
  const platforms = new Set(KNOWN_PLATFORMS);
  for (const file of files) {
    if (!JEST_CONFIG.test(file) || file.split("/").includes("node_modules")) continue;
    for (const list of read(file)?.matchAll(/["']?\bplatforms["']?\s*:\s*\[([^\]]*)\]/g) ?? []) {
      for (const name of list[1]!.matchAll(/["'`]([\w-]+)["'`]/g)) platforms.add(name[1]!);
    }
  }
  return new RegExp(`\\.(?:${[...platforms].join("|")})(\\.[^./]+)$`);
}
