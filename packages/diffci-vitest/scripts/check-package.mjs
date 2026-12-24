#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Packs the plugin (or takes a tarball path), checks what is in it, installs it with npm into a throwaway Git
// repository next to real Vitest, and asserts which test files run. Needs the npm registry for Vitest itself.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const windows = process.platform === "win32";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function npm(args, options) {
  const quoted = args.map((arg) => (/[\s"&|<>^]/.test(arg) ? `"${arg}"` : arg));
  return execFileSync(windows ? `npm.cmd ${quoted.join(" ")}` : "npm", windows ? [] : args, { encoding: "utf8", shell: windows, stdio: ["ignore", "pipe", "pipe"], ...options });
}

const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "diffci-vitest-package-")));
try {
  assert(manifest.name === "@diffci.com/vitest", "package name must remain @diffci.com/vitest");
  assert(!manifest.private, "the published plugin must not be private");
  assert(manifest.publishConfig?.access === "public", "the plugin must declare public access");
  assert(manifest.repository?.url === "git+https://github.com/DiffCI/core.git", "npm provenance needs the public repository URL");
  assert(manifest.bundleDependencies?.includes("@diffci.com/core"), "the tarball must bundle Core, which is not on npm");
  assert(/^git\+https:\/\/github\.com\/DiffCI\/core\.git#[0-9a-f]{40}$/.test(manifest.dependencies?.["@diffci.com/core"] ?? ""), "Core must be pinned to a full public commit");

  let tarball = process.argv[2] ? resolve(process.argv[2]) : undefined;
  if (!tarball) {
    const packed = JSON.parse(npm(["pack", "--ignore-scripts", "--json", "--pack-destination", temp], { cwd: root }))[0];
    tarball = join(temp, packed.filename);
  }
  // Relative to its own directory: GNU tar on Windows reads "C:" as a host name.
  const files = new Set(execFileSync("tar", ["-tzf", tarball.slice(dirname(tarball).length + 1)], { cwd: dirname(tarball), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split(/\r?\n/).filter(Boolean).map((path) => path.replace(/^package\//, "")));
  for (const required of ["package.json", "README.md", "LICENSE", "dist/src/index.js", "dist/src/index.d.ts", "node_modules/@diffci.com/core/dist/index.js", "node_modules/@diffci.com/core/LICENSE"]) {
    assert(files.has(required), `the tarball is missing ${required}`);
  }
  for (const path of files) assert(!/^(src|tests|scripts|dist\/tests)\//.test(path) && path !== "package-lock.json", `${path} must not be in the tarball`);

  const versions = [manifest.devDependencies.vitest, manifest.devDependencies["vitest-min"].replace("npm:vitest@", "")].map((range) => range.replace(/^\^/, ""));
  for (const version of versions) {
    const repo = join(temp, `vitest-${version}`);
    const write = (path, content) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    };
    const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    write(".gitignore", "node_modules\nreport.json\n");
    write("package.json", `${JSON.stringify({ name: "fixture", private: true, type: "module" }, null, 2)}\n`);
    for (const name of ["a", "b"]) {
      write(`src/${name}.js`, `export const ${name} = () => 1;\n`);
      write(`tests/${name}.test.js`, `import { test, expect } from "vitest";\nimport { ${name} } from "../src/${name}.js";\ntest("${name}", () => expect(${name}()).toBe(1));\n`);
    }
    write("vitest.config.js", 'import { defineConfig } from "vitest/config";\nimport { diffciAffected } from "@diffci.com/vitest";\nexport default defineConfig({ plugins: [diffciAffected()] });\n');
    // npm must take Core from the tarball: a git program that does not exist makes any fetch from GitHub fail.
    npm(["install", "--save-dev", "--save-exact", "--no-audit", "--no-fund", tarball, `vitest@${version}`], { cwd: repo, env: { ...process.env, npm_config_git: "git-must-not-run" } });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("config", "core.autocrlf", "false");
    git("add", "-A");
    git("commit", "-q", "-m", "base");

    const run = (enabled) => {
      rmSync(join(repo, "report.json"), { force: true });
      const env = { ...process.env, CI: "1", NO_COLOR: "1" };
      delete env.DIFFCI_AFFECTED;
      if (enabled) env.DIFFCI_AFFECTED = "1";
      const result = spawnSync(process.execPath, [join(repo, "node_modules", "vitest", "vitest.mjs"), "run", "--reporter=json", "--reporter=default", "--outputFile.json=report.json"], { cwd: repo, env, encoding: "utf8", timeout: 120_000 });
      const report = JSON.parse(readFileSync(join(repo, "report.json"), "utf8"));
      return { status: result.status, output: `${result.stdout}\n${result.stderr}`, ran: report.testResults.map((entry) => entry.name.replace(/\\/g, "/").split("/").pop()).sort().join(",") };
    };
    write("src/a.js", "export const a = () => 2;\n");
    const off = run(false);
    assert(off.ran === "a.test.js,b.test.js", `Vitest ${version}: without opting in every test must run, got ${off.ran}`);
    const narrowed = run(true);
    assert(narrowed.ran === "a.test.js" && narrowed.output.includes("running 1 of 2 test files"), `Vitest ${version}: expected only a.test.js, got ${narrowed.ran}\n${narrowed.output}`);
    assert(narrowed.status === 1, `Vitest ${version}: the narrowed run must fail on the broken module`);
    write("vitest.config.js", `${readFileSync(join(repo, "vitest.config.js"), "utf8")}// changed\n`);
    const full = run(true);
    assert(full.ran === "a.test.js,b.test.js" && full.output.includes("running every test"), `Vitest ${version}: a config change must run everything, got ${full.ran}\n${full.output}`);
    console.log(`Vitest ${version}: installed from the tarball; narrowed, full and disabled runs behave.`);
  }
  console.log(`Package check passed: ${manifest.name}@${manifest.version}, ${files.size} files.`);
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
}
