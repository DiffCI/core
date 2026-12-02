// SPDX-License-Identifier: MIT
/** Run with: node --import tsx scripts/replay-check-reuse.ts --repo <checkout> [--repo <checkout> ...] [--out <report.json>] */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { replayCheckReuse } from "./check-reuse-replay.js";

const usage = "Usage: node --import tsx scripts/replay-check-reuse.ts --repo <checkout> [--repo <checkout> ...] [--out <report.json>]\nReads only Git objects and .git/diffci/outcomes.jsonl. It never runs repository checks or tests.";

function main(args: readonly string[]): void {
  const repos: string[] = [];
  let out: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") {
      if (args.length !== 1) throw new Error(usage);
      process.stdout.write(`${usage}\n`);
      return;
    }
    if (arg === "--repo") {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for --repo\n${usage}`);
      repos.push(value);
      continue;
    }
    if (arg === "--out" && out === undefined) {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for --out\n${usage}`);
      out = value;
      continue;
    }
    throw new Error(`Unsupported or repeated argument: ${arg}\n${usage}`);
  }
  if (repos.length === 0) throw new Error(usage);
  const reports = repos.map((repoPath) => replayCheckReuse({ repoPath }));
  const result = reports.length === 1 ? reports[0] : { schema: "diffci.check-reuse-replays.v1", reports };
  const body = `${JSON.stringify(result, null, 2)}\n`;
  if (out) writeFileSync(resolve(out), body, "utf8"); else process.stdout.write(body);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
