// SPDX-License-Identifier: MIT
/**
 * Node version and package-manager configuration files (issue #142).
 *
 * A change to only one of these files falls back to the full suite, which is right: nothing can prove
 * which tests would notice. The reason used to be `Unknown changed file: <path>`, which reads like a gap
 * in DiffCI rather than a decision, so a user could not tell the two apart. Each now names what the file
 * controls.
 *
 * This file: releases, update bots, JVM builds, environment, package managers, Python packaging and coverage.
 * The other topics are in tool-config-tooling.test.ts and tool-config-editor-and-ci.test.ts.
 */
import { testReasons } from "./tool-config-fixture.js";

testReasons([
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
]);
