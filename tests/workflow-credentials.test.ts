// SPDX-License-Identifier: MIT
// actions/checkout writes the job's GITHUB_TOKEN into .git/config unless persist-credentials is false, and every
// later step can read it there, including dependency install scripts. A job whose token can write must not leave
// it on disk unless the job itself pushes with git.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const directory = new URL("../.github/workflows/", import.meta.url);

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
type Job = { permissions?: Record<string, string> | string; steps?: Step[] };

/** True when the job's token gets a write scope git could use; id-token is not stored by checkout. */
function writesWithToken(permissions: Job["permissions"]): boolean {
  if (permissions === "write-all") return true;
  if (!permissions || typeof permissions === "string") return false;
  return Object.entries(permissions).some(([scope, access]) => scope !== "id-token" && access === "write");
}

test("jobs with a write token do not persist it in the checkout unless they push", () => {
  const offenders: string[] = [];
  const files = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(files.includes("release-cli.yml"));
  for (const name of files) {
    const workflow = parse(readFileSync(new URL(name, directory), "utf8"));
    for (const [id, job] of Object.entries<Job>(workflow.jobs ?? {})) {
      if (!writesWithToken(job.permissions ?? workflow.permissions)) continue;
      const steps = job.steps ?? [];
      if (steps.some((step) => /\bgit push\b/.test(step.run ?? ""))) continue;
      for (const step of steps) {
        if (step.uses?.startsWith("actions/checkout@") && step.with?.["persist-credentials"] !== false) offenders.push(`${name} ${id}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

// While a job has id-token: write, every step can request the OIDC token that npm trusted publishing accepts, so a
// dependency's install script there could publish a package with valid provenance (#301). Such jobs install nothing
// with scripts enabled and publish only with --ignore-scripts; building and packing happen in a job without it.
test("jobs that can mint an OIDC token run no install or lifecycle scripts", () => {
  const offenders: string[] = [];
  for (const name of readdirSync(directory).filter((file) => /\.ya?ml$/.test(file))) {
    const workflow = parse(readFileSync(new URL(name, directory), "utf8"));
    for (const [id, job] of Object.entries<Job>(workflow.jobs ?? {})) {
      const permissions = job.permissions ?? workflow.permissions;
      const mintsOidc = permissions === "write-all" || (typeof permissions === "object" && permissions?.["id-token"] === "write");
      if (!mintsOidc) continue;
      for (const step of job.steps ?? []) {
        for (const line of (step.run ?? "").split("\n")) {
          const command = line.trim();
          const installs = /\bnpm (ci|install|i|pack|rebuild|exec)\b|\bnpx\b|\b(yarn|pnpm|bun)\b/.test(command);
          const publishes = /\bnpm publish\b/.test(command);
          if ((installs || publishes) && !/--ignore-scripts\b/.test(command)) offenders.push(`${name} ${id}: ${command}`);
        }
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("the release publishes the tarball the build job packed, in a job without a write token", () => {
  const workflow = parse(readFileSync(new URL("release-cli.yml", directory), "utf8"));
  assert.deepEqual(workflow.jobs.build.permissions, { contents: "read" });
  assert.deepEqual(workflow.jobs.publish.permissions, { "id-token": "write" });
  assert.ok(workflow.jobs.publish.needs.includes("build"));
  const publishSteps: Step[] = workflow.jobs.publish.steps;
  assert.ok(!publishSteps.some((step) => step.uses?.startsWith("actions/checkout@")), "publish checks nothing out");
  assert.ok(publishSteps.some((step) => /npm publish "\$PACKAGE_FILE" .*--provenance --ignore-scripts/.test(step.run ?? "")));
  assert.equal(workflow.jobs.release.permissions["id-token"], undefined);
});

test("the release publishes only after one approval and green Core CI, then moves v0 and verifies every surface", () => {
  const workflow = parse(readFileSync(new URL("release-cli.yml", directory), "utf8"));
  assert.equal(workflow.jobs["approve-release"].environment, "cli-release");
  assert.deepEqual(workflow.jobs["require-green-ci"].permissions, { actions: "read" });
  for (const gate of ["approve-release", "require-green-ci"]) assert.ok(workflow.jobs.publish.needs.includes(gate), `publish needs ${gate}`);
  assert.equal(workflow.jobs["move-floating-tag"].needs, "release");
  assert.ok(!workflow.jobs["move-floating-tag"].steps.some((step: Step) => step.uses?.startsWith("actions/checkout@")), "the tag moves through the API");
  assert.deepEqual([...workflow.jobs["verify-release"].needs].sort(), ["move-floating-tag", "notify-hosted-mcp", "publish-gitlab-component"]);
  const registry = parse(readFileSync(new URL("publish-mcp-registry.yml", directory), "utf8"));
  assert.match(registry.jobs.publish.environment, /workflow_dispatch' && 'mcp-registry-publish' \|\| 'mcp-registry-release'/);
});

test("publishing waits until npm serves the tarball itself, not only the version", () => {
  for (const [file, job] of [["release-cli.yml", "publish"], ["release-vitest.yml", "publish"]] as const) {
    const { jobs } = parse(readFileSync(new URL(file, directory), "utf8"));
    const run: string = jobs[job].steps.find((step: { name?: string }) => step.name === "Wait for npm registry propagation").run;
    assert.match(run, /curl --fail .*"\$url" &&\n\s*\[ "\$integrity" = "sha512-\$\(openssl dgst/, file);
    assert.equal(run.match(/exit 0/g)?.length, 1, `${file}: the matching download is the only way to finish`);
  }
});

test("DiffCI.com is checked while npm processes the release, without deploy secrets or a way to block the deploy", () => {
  const { jobs } = parse(readFileSync(new URL("release-cli.yml", directory), "utf8"));
  const job = jobs["prepare-hosted-mcp"];
  assert.ok(job.needs.includes("require-green-ci") && !job.needs.includes("publish"));
  assert.equal(job["continue-on-error"], true);
  assert.equal(job.environment, undefined);
  assert.doesNotMatch(JSON.stringify(job), /CLOUDFLARE/);
  // DiffCI.com is private and this repository's artifacts are public.
  assert.ok(!job.steps.some((step: Step) => step.uses?.startsWith("actions/upload-artifact@")), "nothing private is uploaded");
  // The deploy still waits for npm and the registry: registry <- release <- publish.
  assert.deepEqual(jobs["notify-hosted-mcp"].needs, ["publish-mcp-registry", "prepare-hosted-mcp"]);
  assert.match(jobs["notify-hosted-mcp"].if, /!cancelled\(\) && needs\.publish-mcp-registry\.result == 'success'/);
  assert.equal(jobs["publish-mcp-registry"].needs, "release");
  assert.equal(jobs.release.needs, "publish");
});

test("the CircleCI token reaches only the orb's publish step, and no release job waits for the orb", () => {
  const workflow = parse(readFileSync(new URL("release-cli.yml", directory), "utf8"));
  const job = workflow.jobs["publish-circleci-orb"];
  assert.equal(job.environment, "cli-release");
  assert.equal(job.needs, "release");
  const holders = Object.entries<Job>(workflow.jobs).flatMap(([id, { steps = [] }]) =>
    steps.filter((step) => JSON.stringify(step).includes("DIFFCI_CIRCLECI_TOKEN }}")).map((step) => `${id}: ${/orb publish/.test(step.run ?? "")}`));
  assert.deepEqual(holders, ["publish-circleci-orb: true"]);
  // The archive also holds a bash completion file named circleci: run the program by path, never search by name.
  const install = job.steps.find((step: { name?: string }) => step.name === "Install the pinned CircleCI CLI").run;
  assert.match(install, /"\$RUNNER_TEMP\/circleci-cli\/circleci" version/);
  assert.doesNotMatch(install, /\bfind\b/);
  const waiting = Object.entries<{ needs?: string | string[] }>(workflow.jobs).filter(([, { needs = [] }]) => [needs].flat().includes("publish-circleci-orb"));
  assert.deepEqual(waiting, []);
});

test("the Bitbucket token reaches only the pipe's push step, after the image, and no release job waits for it", () => {
  const { jobs } = parse(readFileSync(new URL("release-cli.yml", directory), "utf8"));
  assert.deepEqual([jobs["publish-bitbucket-image"].needs, jobs["publish-bitbucket-pipe"].needs], ["release", "publish-bitbucket-image"]);
  assert.deepEqual(jobs["publish-bitbucket-image"].permissions, { contents: "read", packages: "write" });
  assert.equal(jobs["publish-bitbucket-image"].secrets, undefined);
  assert.equal(jobs["publish-bitbucket-pipe"].environment, "cli-release");
  const holders = Object.entries<Job>(jobs).flatMap(([id, { steps = [] }]) =>
    steps.filter((step) => JSON.stringify(step).includes("DIFFCI_BITBUCKET_TOKEN }}")).map((step) => `${id}: ${/push --quiet --atomic/.test(step.run ?? "")}`));
  assert.deepEqual(holders, ["publish-bitbucket-pipe: true"]);
  const waiting = Object.entries<{ needs?: string | string[] }>(jobs).filter(([, { needs = [] }]) => [needs].flat().some((id) => id.startsWith("publish-bitbucket"))).map(([id]) => id);
  assert.deepEqual(waiting, ["publish-bitbucket-pipe"]);
  // The image workflow runs from a release tag or main, never from another branch.
  const image = parse(readFileSync(new URL("publish-bitbucket-image.yml", directory), "utf8"));
  assert.ok("workflow_call" in image.on && "workflow_dispatch" in image.on);
  assert.equal(image.jobs.publish.if, "${{ github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/cli-release-v') }}");
});

test("the Muse digest workflow reads its commit input only through the environment", () => {
  const workflow = parse(readFileSync(new URL("muse-digest.yml", directory), "utf8"));
  for (const step of workflow.jobs.digest.steps as Step[]) assert.ok(!(step.run ?? "").includes("${{"), "no expression in a run script");
});

test("a failed full run on main opens an issue, with only the issues scope", () => {
  const workflow = parse(readFileSync(new URL("ci.yml", directory), "utf8"));
  const notice = workflow.jobs["nightly-notice"];
  assert.deepEqual(notice.permissions, { issues: "write" });
  assert.deepEqual(notice.needs, ["check", "cli-package"]);
  assert.match(notice.if, /schedule/);
  assert.ok(!notice.steps.some((step: Step) => step.uses?.startsWith("actions/checkout@")), "no checkout next to a write token");
  assert.ok(!notice.steps.some((step: Step) => (step.run ?? "").includes("${{")), "values reach the script only through the environment");
});

test("a push to main skips only what its exact commit already passed on a branch", () => {
  const { jobs } = parse(readFileSync(new URL("ci.yml", directory), "utf8"));
  const find = jobs.reuse.steps[0];
  assert.deepEqual(jobs.reuse.permissions, { actions: "read" });
  assert.match(jobs.reuse.if, /event_name == 'push' && github\.ref == 'refs\/heads\/main' && github\.run_attempt == 1/, "a rerun runs everything");
  assert.equal(find["continue-on-error"], true, "a failed lookup runs everything");
  assert.match(find.run, /head_sha=\$GITHUB_SHA&event=push&status=success/);
  assert.match(find.run, /head_branch != "main" and \.conclusion == "success"/);
  // A skipped or failed `reuse` must never skip a job: only the exact output 'true' does.
  for (const id of ["plan", "check", "observer-action", "observer-action-shallow", "cli-package", "vitest-plugin", "diffci"]) {
    assert.ok([jobs[id].needs].flat().includes("reuse"), id);
    assert.match(jobs[id].if, /^\$\{\{ !cancelled\(\) && needs\.reuse\.outputs\.passed != 'true'/, id);
  }
  // Main may reuse a branch run, so that run must be planned from where the branch left main.
  for (const id of ["plan", "diffci"]) {
    const range = jobs[id].steps.find((step: Step & { id?: string }) => step.id === "range");
    assert.match(range.run, /git merge-base origin\/main "\$GITHUB_SHA"/, id);
  }
  const observe = jobs.plan.steps.find((step: Step & { id?: string }) => step.id === "observe");
  assert.equal(observe.with["base-sha"], "${{ steps.range.outputs.base }}");
});

test("only an older run of the same pull request is ever cancelled", () => {
  for (const file of ["ci.yml", "codeql.yml"]) {
    const { concurrency } = parse(readFileSync(new URL(file, directory), "utf8"));
    assert.equal(concurrency["cancel-in-progress"], true, file);
    // Groups are shared across workflows, so each needs its own prefix; run_id keeps every other run alone in its group.
    assert.match(concurrency.group, /^(?:core-ci|codeql)-\$\{\{ github\.event_name == 'pull_request' && format\('pr-\{0\}', github\.event\.pull_request\.number\) \|\| github\.run_id \}\}$/, file);
  }
});

test("DiffCI skips a package job only on an explicit 'false', and never on a change to the CLI package", () => {
  const { jobs } = parse(readFileSync(new URL("ci.yml", directory), "utf8"));
  for (const [id, output] of [["cli-package", "cli_package"], ["vitest-plugin", "vitest_plugin"]] as const) {
    assert.ok(jobs[id].needs.includes("diffci"), id);
    assert.ok(jobs[id].if.includes(`needs.diffci.outputs.${output} != 'false'`), id);
    assert.equal(jobs.diffci.outputs[output], `\${{ steps.plan.outputs.${output}_should_run }}`);
  }
  // No plan on the nightly run: no output, so every package job runs.
  assert.match(jobs.diffci.if, /event_name == 'push' \|\| github\.event_name == 'pull_request'/);
  const plan = jobs.diffci.steps.find((step: Step & { id?: string }) => step.id === "plan");
  assert.equal(plan["continue-on-error"], true);
  assert.equal(plan["working-directory"], "packages/diffci-cli", "the guard below compares this folder");
  assert.match(plan.run, /if git diff --quiet "\$COMPARE_SHA" HEAD -- \.; then mode=enforce; else mode=observe; fi/);
});
