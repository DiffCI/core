// SPDX-License-Identifier: MIT
/** `ng test` commands (#591): each selected file arrives as `--include=<path>`, and Karma watches unless told not to. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { appendToCommand, batchCommand, orderCommand, splitCommand, subsetCommand } from "../../src/client/command-batches.js";
import { inferFullCommand } from "../../src/client/full-command.js";
import { runnerTestCount } from "../../src/client/selected-coverage.js";

const PREFIX = "npx --no-install ng test shop --watch=false";
const A = "src/a.spec.ts", B = "src/b.spec.ts", C = "src/c.spec.ts";
const command = (...paths: string[]) => [PREFIX, ...paths.map((path) => `--include=${path}`)].join(" ");

describe("ng test commands", () => {
  it("can be ordered, split, sharded and batched by file", () => {
    assert.equal(orderCommand(command(A, B, C), [C, A, B]), command(C, A, B));
    assert.deepEqual(splitCommand(command(A, B, C), [A, B, C], [B]), [command(B), command(A, C)]);
    assert.equal(subsetCommand(command(A, B, C), [A, B, C], new Set([C])), command(C));
    assert.equal(subsetCommand(command(A), [A], new Set()), null);
    assert.deepEqual(batchCommand(command(A, B, C), [A, B, C], command(A, B).length), [command(A, B), command(C)]);
  });

  it("are not extended with files that may belong to another project", () => {
    assert.equal(appendToCommand(command(A), [A], [B]), undefined);
    assert.equal(appendToCommand(`npx --no-install vitest run ${A}`, [A], [B]), `npx --no-install vitest run ${A} ${B}`);
  });

  it("have their test files counted in coloured output", () => {
    const summary = "\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[32m2 passed\x1b[39m\x1b[22m\x1b[90m (2)\x1b[39m\r\n\x1b[2m      Tests \x1b[22m \x1b[32m5 passed\x1b[39m\x1b[90m (5)\x1b[39m\n";
    assert.equal(runnerTestCount(summary), 2);
  });

  it("stop Karma's watch mode in a full run, and leave every other script alone", () => {
    const full = (test: string, builder: string, lock = "package-lock.json") => {
      const root = mkdtempSync(join(tmpdir(), "diffci-ng-full-"));
      try {
        writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test } }));
        writeFileSync(join(root, lock), "");
        writeFileSync(join(root, "angular.json"), JSON.stringify({ projects: { shop: { architect: { test: { builder } } } } }, null, 2));
        return inferFullCommand(root).command;
      } finally { rmSync(root, { recursive: true, force: true }); }
    };
    const karma = "@angular-devkit/build-angular:karma";
    assert.equal(full("ng test", karma), "npm test -- --watch=false");
    assert.equal(full("ng test --browsers ChromeHeadless", karma, "pnpm-lock.yaml"), "pnpm test --watch=false");
    assert.equal(full("ng test --no-watch", karma), "npm test");
    assert.equal(full("ng lint && ng test", karma), "npm test");
    assert.equal(full("jest", karma), "npm test");
    assert.equal(full("ng test", "@angular/build:unit-test"), "npm test");
  });
});
