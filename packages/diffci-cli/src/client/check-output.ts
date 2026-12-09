import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

/**
 * Is a gate check that fails at head and at the base commit failing the same way? (DiffCI/core#407.)
 *
 * WHY. In the ov76 replay, 6 of 8 Sanity receipts (`check:oxlint`) and 8 of 8 Scalar receipts
 * (`lint:knip`) said "also fails at the base commit" from exit codes alone. Neither the receipt nor
 * the agent could see whether the change added lint errors on top of the old ones, or whether both
 * runs failed for the environment (oxlint near the container's memory limit).
 *
 * WHAT. Both runs' output is normalised into a set of lines: colour codes stripped, the checkout
 * directory replaced by `<repo>` (the base runs in an exported temporary tree), and every number
 * replaced by `#`, so line and column shifts, counts and timings do not count as differences. A line
 * printed at head that the base never printed means the change may have added to the failure.
 * Output too long to hold whole on either side cannot be compared and is reported as such.
 */

/** How much of each stream is kept for the comparison. Larger output is not compared. */
export const CHECK_OUTPUT_COMPARE_BYTES = 256_000;
/** The head output a receipt keeps for a check that fails at the base too. */
const HEAD_TAIL_LINES = 40;
const HEAD_TAIL_BYTES = 4_000;

export interface CheckOutput {
  stdoutTail: string;
  stderrTail: string;
}

export interface CheckOutputComparison {
  /** False when either run printed more than the comparison holds; the fingerprints then cover only the tail. */
  compared: boolean;
  head_fingerprint: string;
  base_fingerprint: string;
  /** Normalised head lines the base run did not print. */
  new_at_head: number;
}

function roots(directory: string): string[] {
  const forms = new Set([directory]);
  try { forms.add(realpathSync(directory)); } catch { /* a removed directory keeps its given form */ }
  for (const form of [...forms]) {
    forms.add(form.replace(/\\/g, "/"));
    forms.add(form.replace(/\//g, "\\"));
  }
  // Longest first, so a root inside another (a realpath under the given form) is replaced whole.
  return [...forms].filter(Boolean).sort((a, b) => b.length - a.length);
}

/** The output's distinct normalised lines. */
export function normalisedOutputLines(output: CheckOutput, directory: string): Set<string> {
  let text = `${output.stdoutTail}\n${output.stderrTail}`;
  for (const root of roots(directory)) text = text.split(root).join("<repo>");
  const lines = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
      .replace(/\\/g, "/")
      .replace(/\d+(?:\.\d+)?/g, "#")
      .replace(/\s+/g, " ")
      .trim();
    if (line) lines.add(line);
  }
  return lines;
}

function fingerprint(lines: ReadonlySet<string>): string {
  return createHash("sha256").update([...lines].sort().join("\n")).digest("hex").slice(0, 12);
}

/** Whether a stream was cut to the comparison limit (the tail skips at most a few UTF-8 continuation bytes). */
function truncated(output: CheckOutput): boolean {
  return Buffer.byteLength(output.stdoutTail) > CHECK_OUTPUT_COMPARE_BYTES - 8 || Buffer.byteLength(output.stderrTail) > CHECK_OUTPUT_COMPARE_BYTES - 8;
}

export function compareCheckOutput(head: CheckOutput, headDirectory: string, base: CheckOutput, baseDirectory: string): CheckOutputComparison {
  const headLines = normalisedOutputLines(head, headDirectory);
  const baseLines = normalisedOutputLines(base, baseDirectory);
  return {
    compared: !truncated(head) && !truncated(base),
    head_fingerprint: fingerprint(headLines),
    base_fingerprint: fingerprint(baseLines),
    new_at_head: [...headLines].filter((line) => !baseLines.has(line)).length,
  };
}

/** The last lines of a check's output, for a receipt to show what it is told to ignore. */
export function checkOutputTail(output: CheckOutput): string {
  const text = [output.stdoutTail, output.stderrTail].filter((part) => part.trim()).join("\n").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  let lines = text.split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  lines = lines.slice(-HEAD_TAIL_LINES);
  let kept = lines.join("\n");
  while (Buffer.byteLength(kept) > HEAD_TAIL_BYTES && lines.length > 1) {
    lines = lines.slice(1);
    kept = lines.join("\n");
  }
  return Buffer.byteLength(kept) > HEAD_TAIL_BYTES ? kept.slice(-HEAD_TAIL_BYTES) : kept;
}
