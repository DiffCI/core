// SPDX-License-Identifier: MIT
import { contribution, type AdapterContext, type AdapterContribution, type RepositoryAdapter } from "./types.js";

/**
 * Dart and Flutter repositories, step 1 of #588: detect a single package (`pubspec.yaml`) and discover
 * its test files (`test/**\/*_test.dart`). Static reading only; Dart, Flutter, pub and build_runner are
 * never executed.
 *
 * Not registered in REPOSITORY_ADAPTERS yet: registration waits until the import graph (`import`,
 * `export`, `part`) and `dart test` / `flutter test` command generation land. Every analyzed package
 * records a blocker so an incomplete graph never looks like "nothing affected".
 */

const IGNORED_DIRS = new Set([".dart_tool", "build", ".pub-cache"]);

function isIgnored(path: string): boolean {
  return path.split("/").slice(0, -1).some(segment => IGNORED_DIRS.has(segment));
}

function pubspecs(files: readonly string[]): string[] {
  return files
    .filter(file => (file === "pubspec.yaml" || file.endsWith("/pubspec.yaml")) && !isIgnored(file))
    .sort();
}

function isDartSource(file: string): boolean {
  return /^lib\/.*\.dart$/.test(file);
}

/** `integration_test/` needs a device, so it is never a test file here; a `test/` file without the
 * `_test.dart` suffix is a helper or fixture a test imports, not a suite of its own. */
function isDartTest(file: string): boolean {
  return /^test\/.*_test\.dart$/.test(file);
}

export function analyzeDart(context: AdapterContext): AdapterContribution {
  const result = contribution(dartAdapter);
  const manifests = pubspecs(context.files);

  if (!manifests.length) {
    result.blockers.push("Dart analysis found no pubspec.yaml");
    return result;
  }

  if (!manifests.includes("pubspec.yaml")) {
    result.blockers.push(
      `Dart package outside the repository root (${manifests.join(", ")}) is not yet supported; full validation required`,
    );
    return result;
  }

  const nested = manifests.filter(manifest => manifest !== "pubspec.yaml");
  if (nested.length) {
    result.blockers.push(
      `Dart package below the repository root (${nested.join(", ")}) is not yet supported; full validation required`,
    );
  }

  const sources = context.files.filter(isDartSource).sort();
  const tests = context.files.filter(isDartTest).sort();

  result.sourcePaths.push(...new Set([...sources, ...tests]));
  result.testFiles.push(...tests);

  if (!tests.length) {
    result.blockers.push("Dart package contains no test/**/*_test.dart test files; full validation required");
    return result;
  }

  result.blockers.push("Dart dependency analysis is not yet implemented; full validation required");
  return result;
}

/** Unregistered until import linking and `dart test` / `flutter test` command planning land (#588). */
export const dartAdapter: RepositoryAdapter = {
  id: "dart",
  version: "1",
  kind: "language",
  detect: ({ files }) => pubspecs(files).length > 0,
  analyze: analyzeDart,
};
