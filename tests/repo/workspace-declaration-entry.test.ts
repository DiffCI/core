// SPDX-License-Identifier: MIT
/**
 * A workspace package whose interface is a committed declaration file.
 *
 * LobeHub (2026-12-10, CLI 0.3.83) declares `apps/desktop/src/main` as `@lobehub/desktop-ipc-typings` with
 * `"exports": { ".": "./exports.d.ts" }`. That file is hand-written and re-exports types from the package's
 * sources. Core left the import unresolved at `src/utils/electron/ipc.ts`, and 12 of 40 replayed commits
 * reached that importer and fell back to a full run. The declaration is now followed like any other
 * declaration file, while gitignored build output still stays unresolved.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { buildDependencyGraph } from "../../src/repo/graph.js";

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function typingsRepo(options: { entry?: string; ignored?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-declaration-entry-"));
  const entry = options.entry ?? "exports.d.ts";
  write(root, "package.json", JSON.stringify({ name: "app", private: true, dependencies: { "@app/typings": "workspace:*" }, devDependencies: { vitest: "4.1.8", typescript: "5.9.3" } }));
  write(root, "pnpm-workspace.yaml", "packages:\n  - .\n  - apps/main\n");
  write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "es2022", strict: true }, include: ["src", "apps"] }));
  write(root, "apps/main/package.json", JSON.stringify({ name: "@app/typings", private: true, exports: { ".": `./${entry}` }, main: `./${entry}`, types: `./${entry}` }));
  write(root, `apps/main/${entry}`, "export { type Services } from './registry';\n");
  write(root, "apps/main/registry.ts", "export interface Services { ping(): string }\n");
  if (options.ignored) write(root, ".gitignore", `apps/main/${entry}\n`);
  write(root, "src/ipc.ts", "import { type Services } from '@app/typings';\nexport const ensure = (): Services | undefined => undefined;\n");
  write(root, "src/ipc.test.ts", "import { it } from 'vitest'; import { ensure } from './ipc'; it('works', () => { ensure(); });\n");
  return root;
}

describe("workspace package with a committed declaration entry", () => {
  it("follows the declaration into the package's sources instead of leaving the import unresolved", async () => {
    const root = typingsRepo();
    try {
      const result = await buildDependencyGraph({ repoPath: root });
      assert.ok(!result.unresolved.some((ref) => ref.specifier === "@app/typings"), JSON.stringify(result.unresolved));
      const dependencies = new Set(result.graph.transitiveDependenciesOf("src/ipc.ts"));
      assert.ok(dependencies.has("apps/main/exports.d.ts"), JSON.stringify([...dependencies]));
      assert.ok(dependencies.has("apps/main/registry.ts"), JSON.stringify([...dependencies]));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a gitignored declaration entry unresolved, since it is build output", async () => {
    const root = typingsRepo({ ignored: true });
    try {
      const result = await buildDependencyGraph({ repoPath: root });
      assert.ok(result.unresolved.some((ref) => ref.importer === "src/ipc.ts" && ref.specifier === "@app/typings"), JSON.stringify(result.unresolved));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a declaration entry under dist unresolved", async () => {
    const root = typingsRepo({ entry: "dist/index.d.ts" });
    try {
      const result = await buildDependencyGraph({ repoPath: root });
      assert.ok(result.unresolved.some((ref) => ref.importer === "src/ipc.ts" && ref.specifier === "@app/typings"), JSON.stringify(result.unresolved));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
