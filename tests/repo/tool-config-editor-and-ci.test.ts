// SPDX-License-Identifier: MIT
/** Reasons for code owner, editor, lint, type-check, task runner, Compose and Yarn changes; see tool-config-reasons.test.ts. */
import { testReasons } from "./tool-config-fixture.js";

testReasons([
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
]);
