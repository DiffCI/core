import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CHECK_OUTPUT_COMPARE_BYTES, checkOutputTail, compareCheckOutput, normalisedOutputLines } from "../../src/client/check-output.js";

const out = (stdoutTail: string, stderrTail = "") => ({ stdoutTail, stderrTail });

// ov76 (DiffCI/core#407): oxlint and knip failed at base and head with the same exit code.
describe("compareCheckOutput", () => {
  it("treats moved lines, other checkout directories, colours and timings as the same output", () => {
    const head = out("\u001b[31m/work/repo/src/a.ts:12:4 error no-unused-vars\u001b[0m\nFound 1 error in 1.42s\n");
    const base = out("/tmp/diffci-baseline-x/src/a.ts:9:4 error no-unused-vars\nFound 1 error in 0.97s\n");
    const result = compareCheckOutput(head, "/work/repo", base, "/tmp/diffci-baseline-x");
    assert.equal(result.compared, true);
    assert.equal(result.new_at_head, 0);
    assert.equal(result.head_fingerprint, result.base_fingerprint);
  });

  it("counts lines the head printed that the base did not", () => {
    const base = out("", "src/a.ts:1:1 error old-rule\n");
    const head = out("", "src/a.ts:1:1 error old-rule\nsrc/b.ts:3:4 error new-rule\n");
    const result = compareCheckOutput(head, "/h", base, "/b");
    assert.equal(result.new_at_head, 1);
    assert.notEqual(result.head_fingerprint, result.base_fingerprint);
  });

  it("does not count lines only the base printed", () => {
    const result = compareCheckOutput(out("x error\n"), "/h", out("x error\ny error\n"), "/b");
    assert.equal(result.new_at_head, 0);
    assert.notEqual(result.head_fingerprint, result.base_fingerprint);
  });

  it("does not compare output cut to the comparison limit", () => {
    const long = out("e".repeat(CHECK_OUTPUT_COMPARE_BYTES));
    assert.equal(compareCheckOutput(long, "/h", out("other"), "/b").compared, false);
  });

  it("replaces Windows checkout paths in either slash form", () => {
    const lines = normalisedOutputLines(out("C:\\w\\repo\\src\\a.ts:3 bad\nC:/w/repo/src/a.ts:4 bad\n"), "C:\\w\\repo");
    assert.deepEqual([...lines], ["<repo>/src/a.ts:# bad"]);
  });
});

describe("checkOutputTail", () => {
  it("keeps the last 40 lines without colour codes", () => {
    const text = Array.from({ length: 60 }, (_, i) => `\u001b[33mline ${i}\u001b[0m`).join("\n") + "\n\n";
    const kept = checkOutputTail(out(text)).split("\n");
    assert.equal(kept.length, 40);
    assert.equal(kept[0], "line 20");
    assert.equal(kept[39], "line 59");
  });

  it("stays within 4000 bytes", () => {
    assert.ok(Buffer.byteLength(checkOutputTail(out(Array.from({ length: 40 }, () => "x".repeat(500)).join("\n")))) <= 4_000);
  });
});
