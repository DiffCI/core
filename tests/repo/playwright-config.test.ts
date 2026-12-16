// SPDX-License-Identifier: MIT
/**
 * Specs named by playwright*.config.* (#496). Sentry's browser-integration-tests runs
 * `playwright test -c playwright.browser.config.ts` with `testDir: './suites'`, and the base config it
 * spreads sets `testMatch: /test.ts/`, so 583 `test.ts` specs matched no default glob.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { playwrightTestPatterns } from "../../src/repo/playwright-config.js";
import type { GitDelta } from "../../src/git/types.js";

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-playwright-config-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const BASE = `import type { PlaywrightTestConfig } from '@playwright/test';
import { devices } from '@playwright/test';
const config: PlaywrightTestConfig = {
  retries: 0,
  testMatch: /test.ts/,
  projects: [{ name: 'chromium', use: devices['Desktop Chrome'] }, { name: 'firefox', grep: /@firefox/i, use: devices['Desktop Firefox'] }],
  globalSetup: require.resolve('./playwright.setup.ts'),
};
export default config;
`;
const SPREAD = (dir: string) => `import type { PlaywrightTestConfig } from '@playwright/test';
import CorePlaywrightConfig from './playwright.config';
const config: PlaywrightTestConfig = { ...CorePlaywrightConfig, workers: process.env.CI ? 6 : undefined, testDir: '${dir}' };
export default config;
`;
const PACKAGE = JSON.stringify({ name: "browser-tests", private: true, scripts: { "test:all": "npx playwright test -c playwright.browser.config.ts" }, devDependencies: { "@playwright/test": "1.64.1" } });

test("reads testDir and a regular-expression testMatch through a spread of the base config", () => {
  const root = repo({ "playwright.config.ts": BASE, "playwright.browser.config.ts": SPREAD("./suites") });
  try {
    const patterns = playwrightTestPatterns(root);
    assert.ok(patterns.includes("suites/**/*test?ts*"), patterns.join(", "));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("reads string testMatch, an array, and project-level overrides", () => {
  const root = repo({
    "playwright.config.ts": `import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 'e2e', testMatch: ['**/*.e2e.ts', 'smoke/*.ts'], projects: [{ name: 'a' }, { name: 'b', testDir: 'other', testMatch: '*.pw.ts' }] });\n`,
  });
  try {
    assert.deepEqual(playwrightTestPatterns(root).sort(), ["e2e/**/*.e2e.ts", "e2e/smoke/*.ts", "other/**/*.pw.ts"].sort());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("adds nothing when a config cannot be read statically", () => {
  for (const config of [
    `export default { testDir: process.env.DIR };\n`,
    `const dir = './x'; export default { testDir: dir + '/y' };\n`,
    `export default { testMatch: /^suites\\/.*\\.ts$/ };\n`,
    `import base from 'some-package'; export default { ...base, testDir: './suites' };\n`,
  ]) {
    const root = repo({ "playwright.config.ts": config, "playwright.extra.config.ts": `export default { testDir: 'ok' };\n` });
    try { assert.deepEqual(playwrightTestPatterns(root), [], config); } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("the specs a config names are discovered, so the package is no longer a blind spot", async () => {
  const root = repo({
    "package.json": PACKAGE,
    "playwright.config.ts": BASE,
    "playwright.browser.config.ts": SPREAD("./suites"),
    "playwright.setup.ts": "export default function setup() {}\n",
    "utils/helper.ts": "export const helper = () => 1;\n",
    "suites/a/test.ts": "import { helper } from '../../utils/helper';\nhelper();\n",
    "suites/b/test.ts": "import { other } from '../../utils/other';\nother();\n",
    "utils/other.ts": "export const other = () => 2;\n",
    "suites/a/subject.js": "window.x = 1;\n",
  });
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.deepEqual(graph.profile.testFilePaths.filter((path) => path.startsWith("suites/")).sort(), ["suites/a/test.ts", "suites/b/test.ts"]);
    assert.equal(graph.profile.testUniverse?.blindSpot, false);
    const delta: GitDelta = {
      baseSha: "base", headSha: "head", files: [{ path: "utils/helper.ts", changeType: "modified" }], directories: [],
      summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
      analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
    };
    const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile);
    assert.ok(!impact.fallbackReasons.some((reason) => /no test files were discovered/.test(reason)), impact.fallbackReasons.join("; "));
    assert.ok(impact.affectedTests.some((entry) => entry.path === "suites/a/test.ts"));
    assert.ok(!impact.affectedTests.some((entry) => entry.path === "suites/b/test.ts"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a package whose playwright config cannot be read keeps the blind-spot fallback", async () => {
  const root = repo({
    "package.json": PACKAGE,
    "playwright.config.ts": "export default { testDir: process.env.SUITES };\n",
    "utils/helper.ts": "export const helper = () => 1;\n",
    "suites/a/test.ts": "import { helper } from '../../utils/helper';\nhelper();\n",
  });
  try {
    const graph = await buildDependencyGraph({ repoPath: root });
    assert.equal(graph.profile.testUniverse?.blindSpot, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
