// SPDX-License-Identifier: MIT
/** Tool configuration changes that stay selective or combine with another change; see tool-config-reasons.test.ts. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { jestProject, planForChanges, TESTS } from "./tool-config-fixture.js";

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
