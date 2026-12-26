// SPDX-License-Identifier: MIT
// Writes the Muse marketplace digest of the committed integrations/muse-plugin to marketplace.json, computed on a
// GitHub runner by .github/workflows/muse-digest.yml. Muse is Linux-only; this replaces running it by hand in WSL.
// marketplace.json is outside the hashed tree, so amending the commit with it keeps the digest valid.
//
// Usage: npm run agent:muse:remote   (commit the plugin changes first; needs an authenticated gh)
// A commit that is not on origin yet is pushed to a temporary muse-digest/<sha> branch, deleted afterwards.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const run = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", ...options })?.trim();
const workflow = "muse-digest.yml";

const head = run("git", ["rev-parse", "HEAD"]);
if (run("git", ["status", "--porcelain", "--untracked-files=no", "--", "integrations/muse-plugin"])) {
  throw new Error("Commit the integrations/muse-plugin changes first: the digest is of the committed tree.");
}
run("git", ["fetch", "-q", "origin"]);
let temporary;
if (!run("git", ["branch", "-r", "--contains", head])) {
  temporary = `muse-digest/${head.slice(0, 12)}`;
  // --no-verify: the branch only carries the commit to the runner. The pre-push hook would run the affected tests
  // (for a release, the whole suite) on this machine; the push to main is checked on its own.
  run("git", ["push", "--no-verify", "-q", "origin", `${head}:refs/heads/${temporary}`]);
}

const listRuns = () => JSON.parse(run("gh", ["run", "list", "--workflow", workflow, "--event", "workflow_dispatch", "--limit", "20", "--json", "databaseId,displayTitle"]));
try {
  const before = new Set(listRuns().map((entry) => entry.databaseId));
  run("gh", ["workflow", "run", workflow, "--ref", "main", "-f", `sha=${head}`]);
  let id;
  for (let attempt = 0; attempt < 40 && !id; attempt += 1) {
    await sleep(3000);
    id = listRuns().find((entry) => !before.has(entry.databaseId) && entry.displayTitle === `Muse digest for ${head}`)?.databaseId;
  }
  if (!id) throw new Error(`The ${workflow} run for ${head.slice(0, 7)} did not appear within two minutes.`);
  console.log(`Computing the Muse digest for ${head.slice(0, 7)} in run ${id}`);
  execFileSync("gh", ["run", "watch", String(id), "--exit-status", "--interval", "10"], { stdio: "inherit" });
  const digest = run("gh", ["run", "view", String(id), "--log"], { maxBuffer: 64 * 1024 * 1024 }).match(/MUSE_DIGEST=(sha256:[a-f0-9]{64})/)?.[1];
  if (!digest) throw new Error(`Run ${id} finished without a MUSE_DIGEST line.`);

  const path = new URL("../marketplace.json", import.meta.url);
  const marketplace = JSON.parse(readFileSync(path, "utf8"));
  const plugin = marketplace.plugins?.find((entry) => entry.name === "diffci");
  if (!plugin) throw new Error("Muse marketplace does not list the DiffCI plugin.");
  if (plugin.integrity?.digest === digest) {
    console.log(`marketplace.json already records ${digest}`);
  } else {
    plugin.integrity = { ...plugin.integrity, digest };
    writeFileSync(path, `${JSON.stringify(marketplace, null, 2)}\n`);
    console.log(`Updated marketplace.json to ${digest}; commit it (amend the release commit).`);
  }
} finally {
  if (temporary) run("git", ["push", "-q", "origin", "--delete", temporary]);
}
