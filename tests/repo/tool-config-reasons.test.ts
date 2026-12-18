// SPDX-License-Identifier: MIT
/**
 * Node version and package-manager configuration files (issue #142).
 *
 * A change to only one of these files falls back to the full suite, which is right: nothing can prove
 * which tests would notice. The reason used to be `Unknown changed file: <path>`, which reads like a gap
 * in DiffCI rather than a decision, so a user could not tell the two apart. Each now names what the file
 * controls.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";

const TESTS = ["src/math.test.js", "src/text.test.js"];

function jestProject(toolFile: string, toolContent: string): Record<string, string> {
  return {
    "package.json": JSON.stringify({
      name: "tool-config-fixture",
      scripts: { test: "jest" },
      devDependencies: { jest: "29.7.0" },
    }),
    [toolFile]: toolContent,
    "src/math.js": "export const add = (a, b) => a + b;\n",
    "src/math.test.js": "import { add } from './math';\ntest('add', () => expect(add(1, 2)).toBe(3));\n",
    "src/text.js": "export const shout = (s) => s.toUpperCase();\n",
    "src/text.test.js": "import { shout } from './text';\ntest('shout', () => expect(shout('a')).toBe('A'));\n",
  };
}

async function planForChanges(files: Record<string, string>, changes: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "diffci-tool-config-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init"); git("config", "user.name", "Core Test"); git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgsign", "false");
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    git("add", "."); git("commit", "-m", "base"); const base = git("rev-parse", "HEAD");
    for (const [path, content] of Object.entries(changes)) writeFileSync(join(root, path), content);
    git("add", "."); git("commit", "-m", "change files"); const head = git("rev-parse", "HEAD");
    return (await analyzeCheckout({ repoPath: root, base, head })).plan;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const CASES: Array<{ file: string; before: string; after: string; reason: string }> = [
  // Release tooling (issue #492): Changesets and semantic-release configuration.
  ...[".changeset/config.json", "packages/app/.changeset/config.json"].map(file => ({
    file, before: '{"access":"restricted"}\n', after: '{"access":"public"}\n',
    reason: "Tool configuration changed: release tooling settings",
  })),
  ...[".releaserc", ".releaserc.json", ".releaserc.yml", ".releaserc.yaml"].map(file => ({
    file, before: '{"branches":["main"]}\n', after: '{"branches":["main","next"]}\n',
    reason: "Tool configuration changed: release tooling settings",
  })),
  ...[".releaserc.js", ".releaserc.ts", ".releaserc.cjs", ".releaserc.mjs",
    "release.config.js", "release.config.ts", "release.config.cjs", "release.config.mjs"].map(file => ({
    file, before: `${file.endsWith(".cjs") ? "module.exports =" : "export default"} { branches: ['main'] };\n`,
    after: `${file.endsWith(".cjs") ? "module.exports =" : "export default"} { branches: ['main', 'next'] };\n`,
    reason: "Tool configuration changed: release tooling settings",
  })),
  { file: "lerna.json", before: '{"version":"1.0.0"}\n', after: '{"version":"1.0.1"}\n', reason: "Tool configuration changed: monorepo task runner" },
  // Dependency update bots (issue #490): documented repository discovery paths.
  ...[
    "renovate.json", "renovate.jsonc", "renovate.json5",
    ".github/renovate.json", ".github/renovate.jsonc", ".github/renovate.json5",
    ".gitlab/renovate.json", ".gitlab/renovate.jsonc", ".gitlab/renovate.json5",
    ".renovaterc", ".renovaterc.json", ".renovaterc.jsonc", ".renovaterc.json5",
  ].map(file => ({
    file, before: '{"enabled":true}\n', after: '{"enabled":false}\n',
    reason: "Tool configuration changed: dependency update bot settings",
  })),
  ...[".github/dependabot.yml", ".github/dependabot.yaml"].map(file => ({
    file, before: "version: 2\nupdates: []\n", after: "version: 2\nupdates: []\n# updated\n",
    reason: "Tool configuration changed: dependency update bot settings",
  })),
  // JVM build settings (issue #493), including nested Gradle modules and Maven projects.
  ...["gradle.properties", "modules/app/gradle.properties"].map(file => ({
    file, before: "org.gradle.jvmargs=-Xmx1g\n", after: "org.gradle.jvmargs=-Xmx2g\n",
    reason: "Tool configuration changed: JVM build settings",
  })),
  ...[".mvn", "services/api/.mvn"].flatMap(dir => [
    { file: `${dir}/jvm.config`, before: "-Xmx1g\n", after: "-Xmx2g\n", reason: "Tool configuration changed: JVM build settings" },
    { file: `${dir}/maven.config`, before: "--fail-fast\n", after: "--fail-at-end\n", reason: "Tool configuration changed: JVM build settings" },
    { file: `${dir}/extensions.xml`, before: "<extensions/>\n", after: "<extensions><!-- updated --></extensions>\n", reason: "Tool configuration changed: JVM build settings" },
  ]),
  { file: ".browserslistrc", before: "last 1 Chrome version\n", after: "last 2 Chrome versions\n", reason: "Tool configuration changed: browser targets" },
  { file: ".swcrc", before: '{"jsc":{"target":"es2020"}}\n', after: '{"jsc":{"target":"es2022"}}\n', reason: "Tool configuration changed: compiler settings" },
  // Runtime environment files are loaded implicitly; copyable templates stay selective below.
  { file: ".env", before: "FEATURE_FLAG=before\n", after: "FEATURE_FLAG=after\n", reason: "Tool configuration changed: environment settings" },
  { file: ".env.test", before: "FEATURE_FLAG=before\n", after: "FEATURE_FLAG=after\n", reason: "Tool configuration changed: environment settings" },
  { file: ".env.local", before: "FEATURE_FLAG=before\n", after: "FEATURE_FLAG=after\n", reason: "Tool configuration changed: environment settings" },
  { file: ".nvmrc", before: "22\n", after: "24\n", reason: "Tool configuration changed: Node version" },
  { file: ".node-version", before: "22.5.0\n", after: "24.1.0\n", reason: "Tool configuration changed: Node version" },
  { file: ".npmrc", before: "save-exact=true\n", after: "save-exact=false\n", reason: "Tool configuration changed: package manager settings" },
  { file: ".yarnrc.yml", before: "nodeLinker: node-modules\n", after: "nodeLinker: pnp\n", reason: "Tool configuration changed: package manager settings" },
  { file: ".yarnrc", before: 'save-prefix "~"\n', after: 'save-prefix "^"\n', reason: "Tool configuration changed: package manager settings" },
  { file: "bunfig.toml", before: "[install]\nexact = false\n", after: "[install]\nexact = true\n", reason: "Tool configuration changed: package manager settings" },
  { file: ".pnpmfile.cjs", before: "module.exports = {};\n", after: "module.exports = { hooks: {} };\n", reason: "Tool configuration changed: package manager settings" },
  { file: "uv.toml", before: "offline = false\n", after: "offline = true\n", reason: "Tool configuration changed: Python packaging settings" },
  { file: "poetry.toml", before: "[virtualenvs]\nin-project = false\n", after: "[virtualenvs]\nin-project = true\n", reason: "Tool configuration changed: Python packaging settings" },
  { file: "pdm.toml", before: "[venv]\nin_project = false\n", after: "[venv]\nin_project = true\n", reason: "Tool configuration changed: Python packaging settings" },
  { file: "hatch.toml", before: '[dirs]\ncache = "cache-a"\n', after: '[dirs]\ncache = "cache-b"\n', reason: "Tool configuration changed: Python packaging settings" },
  { file: ".coveragerc", before: "[report]\nfail_under = 80\n", after: "[report]\nfail_under = 90\n", reason: "Tool configuration changed: coverage settings" },
  { file: ".c8rc", before: '{"all":false}\n', after: '{"all":true}\n', reason: "Tool configuration changed: coverage settings" },
  { file: ".c8rc.json", before: '{"all":false}\n', after: '{"all":true}\n', reason: "Tool configuration changed: coverage settings" },
  { file: ".nycrc", before: '{"all":false}\n', after: '{"all":true}\n', reason: "Tool configuration changed: coverage settings" },
  { file: ".nycrc.json", before: '{"all":false}\n', after: '{"all":true}\n', reason: "Tool configuration changed: coverage settings" },
  { file: ".nycrc.yml", before: "all: false\n", after: "all: true\n", reason: "Tool configuration changed: coverage settings" },
  { file: "codecov.yml", before: "coverage:\n  status: {}\n", after: "coverage:\n  status:\n    project: off\n", reason: "Tool configuration changed: coverage settings" },
  { file: ".codecov.yml", before: "coverage:\n  status: {}\n", after: "coverage:\n  status:\n    project: off\n", reason: "Tool configuration changed: coverage settings" },
  // Git hooks and commit tooling choose what runs before a commit or push (issue #338).
  { file: ".pre-commit-config.yaml", before: "repos: []\n", after: "repos: []\nfail_fast: true\n", reason: "Tool configuration changed: Git hook settings" },
  { file: ".pre-commit-config.yml", before: "repos: []\n", after: "repos: []\nfail_fast: true\n", reason: "Tool configuration changed: Git hook settings" },
  { file: "lefthook.yml", before: "pre-commit:\n  commands: {}\n", after: "pre-commit:\n  commands:\n    lint:\n      run: npm run lint\n", reason: "Tool configuration changed: Git hook settings" },
  { file: ".husky/pre-commit", before: "#!/usr/bin/env sh\nnpm test\n", after: "#!/usr/bin/env sh\nnpm run lint\n", reason: "Tool configuration changed: Git hook settings" },
  { file: ".lintstagedrc", before: "{}\n", after: "{\"*.ts\": \"eslint --fix\"}\n", reason: "Tool configuration changed: Git hook settings" },
  { file: "commitlint.config.js", before: "module.exports = {};\n", after: "module.exports = { extends: ['@commitlint/config-conventional'] };\n", reason: "Tool configuration changed: Git hook settings" },
  // Tool versions (issues #321 and #335): the language, Node, Python and Bun versions the suite runs on.
  { file: ".ruby-version", before: "3.3.0\n", after: "3.4.0\n", reason: "Tool configuration changed: tool versions" },
  { file: ".java-version", before: "21\n", after: "25\n", reason: "Tool configuration changed: tool versions" },
  { file: ".go-version", before: "1.23.0\n", after: "1.24.0\n", reason: "Tool configuration changed: tool versions" },
  { file: "rust-toolchain", before: "1.82.0\n", after: "1.83.0\n", reason: "Tool configuration changed: tool versions" },
  { file: "rust-toolchain.toml", before: "[toolchain]\nchannel = \"1.82.0\"\n", after: "[toolchain]\nchannel = \"1.83.0\"\n", reason: "Tool configuration changed: tool versions" },
  { file: ".python-version", before: "3.12.0\n", after: "3.13.0\n", reason: "Tool configuration changed: tool versions" },
  { file: ".tool-versions", before: "nodejs 22.5.0\n", after: "nodejs 24.1.0\n", reason: "Tool configuration changed: tool versions" },
  { file: "mise.toml", before: '[tools]\nnode = "22.5.0"\n', after: '[tools]\nnode = "24.1.0"\n', reason: "Tool configuration changed: tool versions" },
  { file: ".mise.toml", before: '[tools]\nnode = "22.5.0"\n', after: '[tools]\nnode = "24.1.0"\n', reason: "Tool configuration changed: tool versions" },
  // mise.local.toml is mise's machine-local override, so it picks the toolchain just as mise.toml does.
  { file: "mise.local.toml", before: '[tools]\nnode = "22.5.0"\n', after: '[tools]\nnode = "24.1.0"\n', reason: "Tool configuration changed: tool versions" },
  { file: ".mise.local.toml", before: '[tools]\nnode = "22.5.0"\n', after: '[tools]\nnode = "24.1.0"\n', reason: "Tool configuration changed: tool versions" },
  { file: ".bun-version", before: "1.1.0\n", after: "1.2.0\n", reason: "Tool configuration changed: Bun version" },
  { file: ".oxlintrc.json", before: '{ "rules": { "no-debugger": "error" } }\n', after: '{ "rules": { "no-debugger": "warn" } }\n', reason: "Tool configuration changed: Oxlint settings" },
  { file: "biome.json", before: '{}\n', after: '{"linter":{"enabled":true}}\n', reason: "Tool configuration changed: lint settings" },
  { file: "biome.jsonc", before: '{}\n', after: '{\n  // Format source files\n  "formatter": {"enabled": true}\n}\n', reason: "Tool configuration changed: lint settings" },
  { file: ".stylelintrc", before: '{}\n', after: '{"rules":{"block-no-empty":true}}\n', reason: "Tool configuration changed: lint settings" },
  { file: ".stylelintrc.json", before: '{}\n', after: '{"rules":{"block-no-empty":true}}\n', reason: "Tool configuration changed: lint settings" },
  { file: ".stylelintrc.yml", before: "rules: {}\n", after: "rules:\n  block-no-empty: true\n", reason: "Tool configuration changed: lint settings" },
  { file: "stylelint.config.js", before: "module.exports = {};\n", after: "module.exports = { rules: {} };\n", reason: "Tool configuration changed: lint settings" },
  { file: "stylelint.config.mjs", before: "export default {};\n", after: "export default { rules: {} };\n", reason: "Tool configuration changed: lint settings" },
  { file: "stylelint.config.cjs", before: "module.exports = {};\n", after: "module.exports = { rules: {} };\n", reason: "Tool configuration changed: lint settings" },
  { file: ".stylelintrc.yaml", before: "rules: {}\n", after: "rules:\n  block-no-empty: true\n", reason: "Tool configuration changed: lint settings" },
  { file: ".stylelintrc.js", before: "module.exports = {};\n", after: "module.exports = { rules: {} };\n", reason: "Tool configuration changed: lint settings" },
  { file: ".stylelintrc.mjs", before: "export default {};\n", after: "export default { rules: {} };\n", reason: "Tool configuration changed: lint settings" },
  { file: ".stylelintrc.cjs", before: "module.exports = {};\n", after: "module.exports = { rules: {} };\n", reason: "Tool configuration changed: lint settings" },
  { file: ".stylelintrc.ts", before: "export default {};\n", after: "export default { rules: {} };\n", reason: "Tool configuration changed: lint settings" },
  { file: "stylelint.config.ts", before: "export default {};\n", after: "export default { rules: {} };\n", reason: "Tool configuration changed: lint settings" },
  { file: "CODEOWNERS", before: "* @core\n", after: "* @core @docs\n", reason: "Tool configuration changed: code owners" },
  { file: ".github/CODEOWNERS", before: "* @core\n", after: "* @core @docs\n", reason: "Tool configuration changed: code owners" },
  { file: ".gitmodules", before: "[submodule \"vendor/lib\"]\n\tpath = vendor/lib\n\turl = https://example.invalid/lib.git\n", after: "[submodule \"vendor/lib\"]\n\tpath = vendor/lib\n\turl = https://example.invalid/lib.git\n\tbranch = main\n", reason: "Tool configuration changed: submodule settings" },
  { file: ".vscode/settings.json", before: "{}\n", after: "{\"editor.formatOnSave\": true}\n", reason: "Tool configuration changed: editor settings" },
  { file: "ruff.toml", before: "line-length = 88\n", after: "line-length = 100\n", reason: "Tool configuration changed: lint settings" },
  { file: ".ruff.toml", before: "line-length = 88\n", after: "line-length = 100\n", reason: "Tool configuration changed: lint settings" },
  { file: ".flake8", before: "max-line-length = 88\n", after: "max-line-length = 100\n", reason: "Tool configuration changed: lint settings" },
  { file: ".golangci.yml", before: 'version: "2"\nrun:\n  timeout: 1m\n', after: 'version: "2"\nrun:\n  timeout: 2m\n', reason: "Tool configuration changed: lint settings" },
  { file: ".golangci.yaml", before: 'version: "2"\nrun:\n  timeout: 1m\n', after: 'version: "2"\nrun:\n  timeout: 2m\n', reason: "Tool configuration changed: lint settings" },
  { file: ".golangci.toml", before: 'version = "2"\n[run]\ntimeout = "1m"\n', after: 'version = "2"\n[run]\ntimeout = "2m"\n', reason: "Tool configuration changed: lint settings" },
  { file: ".golangci.json", before: '{"version":"2","run":{"timeout":"1m"}}\n', after: '{"version":"2","run":{"timeout":"2m"}}\n', reason: "Tool configuration changed: lint settings" },
  { file: "pylintrc", before: "[FORMAT]\nmax-line-length = 88\n", after: "[FORMAT]\nmax-line-length = 100\n", reason: "Tool configuration changed: lint settings" },
  { file: ".pylintrc", before: "[FORMAT]\nmax-line-length = 88\n", after: "[FORMAT]\nmax-line-length = 100\n", reason: "Tool configuration changed: lint settings" },
  { file: "pylintrc.toml", before: "[tool.pylint.format]\nmax-line-length = 88\n", after: "[tool.pylint.format]\nmax-line-length = 100\n", reason: "Tool configuration changed: lint settings" },
  { file: ".pylintrc.toml", before: "[tool.pylint.format]\nmax-line-length = 88\n", after: "[tool.pylint.format]\nmax-line-length = 100\n", reason: "Tool configuration changed: lint settings" },
  { file: "mypy.ini", before: "[mypy]\nstrict = false\n", after: "[mypy]\nstrict = true\n", reason: "Tool configuration changed: type-check settings" },
  { file: "pyrightconfig.json", before: '{"typeCheckingMode":"basic"}\n', after: '{"typeCheckingMode":"strict"}\n', reason: "Tool configuration changed: type-check settings" },
  { file: ".editorconfig", before: "root = true\n", after: "root = true\n[*]\nindent_size = 2\n", reason: "Tool configuration changed: text and line-ending settings" },
  { file: ".gitattributes", before: "*.txt text\n", after: "*.txt text eol=lf\n", reason: "Tool configuration changed: text and line-ending settings" },
  { file: "turbo.json", before: '{"tasks":{"test":{"dependsOn":[]}}}\n', after: '{"tasks":{"test":{"dependsOn":["^build"]}}}\n', reason: "Tool configuration changed: monorepo task runner" },
  { file: "nx.json", before: '{"targetDefaults":{"test":{"dependsOn":[]}}}\n', after: '{"targetDefaults":{"test":{"dependsOn":["^build"]}}}\n', reason: "Tool configuration changed: monorepo task runner" },
  // Docker Compose loads all four conventional names from the project directory (issue #340).
  { file: "compose.yaml", before: "services: {}\n", after: "services:\n  app: {}\n", reason: "Configuration file(s) changed" },
  { file: "compose.yml", before: "services: {}\n", after: "services:\n  app: {}\n", reason: "Configuration file(s) changed" },
  { file: "docker-compose.yaml", before: "services: {}\n", after: "services:\n  app: {}\n", reason: "Configuration file(s) changed" },
  { file: "docker-compose.yml", before: "services: {}\n", after: "services:\n  app: {}\n", reason: "Configuration file(s) changed" },
  { file: "deploy/compose.yaml", before: "services: {}\n", after: "services:\n  app: {}\n", reason: "Configuration file(s) changed" },
  { file: "deploy/compose.yml", before: "services: {}\n", after: "services:\n  app: {}\n", reason: "Configuration file(s) changed" },
  { file: "deploy/docker-compose.yaml", before: "services: {}\n", after: "services:\n  app: {}\n", reason: "Configuration file(s) changed" },
  { file: "deploy/docker-compose.yml", before: "services: {}\n", after: "services:\n  app: {}\n", reason: "Configuration file(s) changed" },
  // Yarn Berry's binary and plugins (2026-11-23): `.yarnrc.yml` loads them by path, and nothing imports
  // them, so a change to only one of them used to select no tests and be marked safe.
  { file: ".yarn/releases/yarn-4.5.0.cjs", before: "// yarn 4.5.0\n", after: "// rewritten\n", reason: "Tool configuration changed: package manager" },
  { file: ".yarn/plugins/@yarnpkg/plugin-workspace-tools.cjs", before: "// v1\n", after: "// v2\n", reason: "Tool configuration changed: package manager" },
];

test("a change to only a Yarn editor SDK file selects no tests", async () => {
  // .yarn/sdks/ is for editors (TypeScript server, ESLint in VS Code); no install or test run loads it.
  const file = ".yarn/sdks/typescript/lib/tsserver.js";
  const plan = await planForChanges(jestProject(file, "// v1\n"), { [file]: "// v2\n" });
  assert.equal(plan.mode, "SELECTIVE");
  assert.deepEqual(plan.selectedTests, []);
  assert.deepEqual(plan.fallbackReasons, []);
});

for (const file of [".env.example", ".env.sample"]) {
  test(`a change to only ${file} stays selective`, async () => {
    const plan = await planForChanges(jestProject(file, "FEATURE_FLAG=before\n"), { [file]: "FEATURE_FLAG=after\n" });
    assert.equal(plan.mode, "SELECTIVE");
    assert.deepEqual(plan.selectedTests, []);
    assert.deepEqual(plan.fallbackReasons, []);
  });
}

for (const { file, before, after, reason } of CASES) {
  test(`a change to only ${file} runs every test and names what the file controls`, async () => {
    const plan = await planForChanges(jestProject(file, before), { [file]: after });
    assert.equal(plan.mode, "FULL");
    assert.equal(plan.safety.fallbackRequired, true);
    assert.deepEqual([...plan.selectedTests].sort(), TESTS);
    assert.deepEqual(plan.skippedTests, []);
    assert.ok(
      plan.fallbackReasons.some((text) => text.startsWith(reason) && text.includes(file)),
      plan.fallbackReasons.join("; "),
    );
    assert.ok(
      !plan.fallbackReasons.some((text) => text.includes(`Unknown changed file: ${file}`)),
      `still reported as unknown: ${plan.fallbackReasons.join("; ")}`,
    );
  });
}

for (const [file, reader, changedContent] of [
  [".changeset/config.json", "import { readFileSync } from 'node:fs';\nreadFileSync('.changeset/config.json', 'utf8');", '{"access":"public"}\n'],
  ["packages/app/.changeset/config.json", "import { readFileSync } from 'node:fs';\nreadFileSync('packages/app/.changeset/config.json', 'utf8');", '{"access":"public"}\n'],
  [".releaserc.json", "import { readFileSync } from 'node:fs';\nreadFileSync('.releaserc.json', 'utf8');", '{"branches":["main","next"]}\n'],
  ["release.config.js", "import '../release.config.js';", "export default { branches: ['main', 'next'] };\n"],
  ["renovate.json", "import { readFileSync } from 'node:fs';\nreadFileSync('renovate.json', 'utf8');", '{"enabled":false}\n'],
  [".github/dependabot.yml", "import { readFileSync } from 'node:fs';\nreadFileSync('.github/dependabot.yml', 'utf8');", "version: 2\nupdates: []\n"],
  [".github/dependabot.yaml", "import { readFileSync } from 'node:fs';\nreadFileSync('.github/dependabot.yaml', 'utf8');", "version: 2\nupdates: []\n"],
  ["configs/renovate.json", "import { readFileSync } from 'node:fs';\nreadFileSync('configs/renovate.json', 'utf8');", '{"enabled":false}\n'],
  ["dependabot.yml", "import { readFileSync } from 'node:fs';\nreadFileSync('dependabot.yml', 'utf8');", "version: 2\nupdates: []\n"],
  ["gradle.properties", "import { readFileSync } from 'node:fs';\nreadFileSync('gradle.properties', 'utf8');", "org.gradle.jvmargs=-Xmx2g\n"],
  ["modules/app/gradle.properties", "import { readFileSync } from 'node:fs';\nreadFileSync('modules/app/gradle.properties', 'utf8');", "org.gradle.jvmargs=-Xmx2g\n"],
  [".mvn/jvm.config", "import { readFileSync } from 'node:fs';\nreadFileSync('.mvn/jvm.config', 'utf8');", "-Xmx2g\n"],
  [".pre-commit-config.yaml", "import { readFileSync } from 'node:fs';\nreadFileSync('.pre-commit-config.yaml', 'utf8');", "repos: []\n"],
  [".pre-commit-config.yml", "import { readFileSync } from 'node:fs';\nreadFileSync('.pre-commit-config.yml', 'utf8');", "repos: []\n"],
  ["bunfig.toml", "import { readFileSync } from 'node:fs';\nreadFileSync('bunfig.toml', 'utf8');", "[install]\nexact = true\n"],
  [".pnpmfile.cjs", "import '../.pnpmfile.cjs';", "module.exports = { hooks: {} };\n"],
  ["biome.json", "import { readFileSync } from 'node:fs';\nreadFileSync('biome.json', 'utf8');", '{"linter":{"enabled":true}}\n'],
  ["stylelint.config.js", "import '../stylelint.config.js';", "module.exports = { rules: {} };\n"],
]) {
  test(`a resolved test reader of ${file} keeps the existing selective plan`, async () => {
    const files = jestProject(file, "");
    files["src/math.test.js"] = reader + "\n" + files["src/math.test.js"];
    const plan = await planForChanges(files, { [file]: changedContent });
    assert.equal(plan.mode, "SELECTIVE");
    assert.deepEqual(plan.selectedTests, ["src/math.test.js"]);
    assert.deepEqual(plan.fallbackReasons, []);
  });
}

test("a .yarnrc.yml change runs every test even when the npm lockfile change alone narrows", async () => {
  const files = jestProject(".yarnrc.yml", "nodeLinker: node-modules\n");
  const manifest = { ...JSON.parse(files["package.json"]), dependencies: { "math-lib": "^1" } };
  const lock = (version: string) => JSON.stringify({ lockfileVersion: 3, packages: {
    "": { dependencies: manifest.dependencies, devDependencies: manifest.devDependencies },
    "node_modules/math-lib": { version },
    "node_modules/jest": { version: "29.7.0", dev: true },
  } });
  files["package.json"] = JSON.stringify(manifest);
  files["package-lock.json"] = lock("1.0.0");
  files["src/math.js"] = "export { add } from 'math-lib';\n";
  const bump = { "package-lock.json": lock("1.0.1") };
  const lockOnly = await planForChanges(files, bump);
  assert.equal(lockOnly.mode, "SELECTIVE");
  assert.deepEqual(lockOnly.selectedTests, ["src/math.test.js"]);
  const combined = await planForChanges(files, { ...bump, ".yarnrc.yml": "nodeLinker: pnp\n" });
  assert.equal(combined.mode, "FULL");
  assert.deepEqual([...combined.selectedTests].sort(), TESTS);
});

// Issue #341: `.dockerignore` is recognized configuration, so the plan gives its one reason and no
// "Unknown changed file" line on top of it.
test(".dockerignore edit reports exactly one fallback reason", async () => {
  const plan = await planForChanges(
    jestProject(".dockerignore", "node_modules\n"),
    { ".dockerignore": "node_modules\ndist\n" },
  );
  assert.equal(plan.mode, "FULL");
  assert.deepEqual(plan.fallbackReasons, ["Configuration file(s) changed; full validation required: .dockerignore"]);
});
