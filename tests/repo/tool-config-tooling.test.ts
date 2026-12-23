// SPDX-License-Identifier: MIT
/** Reasons for Git hook, tool version and web lint configuration changes; see tool-config-reasons.test.ts. */
import { testReasons } from "./tool-config-fixture.js";

testReasons([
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
]);
