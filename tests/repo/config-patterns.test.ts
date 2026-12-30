// SPDX-License-Identifier: MIT
/**
 * Every `CONFIG_PATTERNS` entry matches a real configuration file name (issue #100).
 *
 * `/^eslint\.rc/` matched no file ESLint reads (the legacy files are `.eslintrc*`, which `/^\.eslint/`
 * covers), and nothing noticed. `/^(npm|pnpm|yarn)-lock\./` was the same: npm and Yarn write no
 * `npm-lock.*` or `yarn-lock.*` file, and `pnpm-lock.yaml` has its own entry. This table pairs each entry with one real file name, in order, so a
 * pattern that no longer matches its example, or a new entry without one, fails here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { CONFIG_PATTERNS } from "../../src/git/git-diff.js";

const EXAMPLES = [
  "next.config.mjs",
  "tsconfig.json",
  "jsconfig.json",
  "tsconfig.base.json",
  "jsconfig.test.json",
  "eslint.config.js",
  ".eslintrc.json",
  "postcss.config.cjs",
  "tailwind.config.ts",
  ".prettierrc",
  "prettier.config.js",
  "vitest.config.ts",
  "vitest.workspace.ts",
  "jest.config.js",
  "babel.config.js",
  "playwright.config.ts",
  "webpack.config.js",
  "rollup.config.mjs",
  "esbuild.config.js",
  ".github/workflows/ci.yml",
  ".dockerignore",
  "Dockerfile.dev",
  "docker-compose.yml",
  "package.json",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "pyproject.toml",
  "setup.cfg",
  "pytest.ini",
  "tox.ini",
  "noxfile.py",
  "requirements-dev.txt",
  "Pipfile.lock",
  "uv.lock",
  ".python-version",
  ".nvmrc",
  ".node-version",
  ".npmrc",
  ".yarn/releases/yarn-4.5.0.cjs",
  ".mocharc.json",
  ".tool-versions",
  "mise.local.toml",
  ".bun-version",
  "native/build.zig",
  "build.zig.zon",
  ".zigversion",
  "pkg/csv/package.blood",
  "workspace.blood",
  "package.lock",
  "angular.json",
];

test("every CONFIG_PATTERNS entry has one real file name in the table", () => {
  assert.equal(EXAMPLES.length, CONFIG_PATTERNS.length);
});

CONFIG_PATTERNS.forEach((pattern, i) => {
  test(`${pattern} matches ${EXAMPLES[i]}`, () => {
    assert.match(EXAMPLES[i] ?? "", pattern);
  });
});

for (const name of ["eslint.rc", "npm-lock.json", "yarn-lock.yaml", "tsconfig-paths.json"]) {
  test(`no entry matches ${name}, which no tool reads`, () => {
    assert.ok(!CONFIG_PATTERNS.some((pattern) => pattern.test(name)));
  });
}

test("the Babel entry also matches every .babelrc form (#99)", () => {
  const babel = CONFIG_PATTERNS[EXAMPLES.indexOf("babel.config.js")];
  for (const name of ["babel.config.cjs", "babel.config.mjs", "babel.config.ts", ".babelrc", ".babelrc.json", ".babelrc.js", ".babelrc.cjs", ".babelrc.mjs"]) {
    assert.match(name, babel as RegExp);
  }
});
