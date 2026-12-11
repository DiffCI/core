import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { formatAvoidedCompute, formatAvoidedComputeMarkdown, hostedRunner, modelEnergy, withAvoidedCompute } from "../../src/client/avoided-compute.js";
import type { RunCost } from "../../src/client/run-cost.js";

const GIB = 2 ** 30;
const githubHosted = { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" };
const runner = { platform: "github" as const, vcpu: 4, memory_gb: 16 };

function cost(fields: Partial<RunCost>): RunCost {
  return { selected_file_ms: 0, outside_suite_file_ms: 0, untimed_files: 0, exceeds_full: false, ...fields };
}

describe("hostedRunner", () => {
  it("models GitHub-hosted runners with their own shape", () => {
    assert.deepEqual(hostedRunner(githubHosted, 4, 16 * GIB), runner);
    assert.deepEqual(hostedRunner(githubHosted, 2, 7.8 * GIB), { platform: "github", vcpu: 2, memory_gb: 8 });
  });

  it("leaves self-hosted runners and laptops out", () => {
    assert.equal(hostedRunner({ GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" }, 4, 16 * GIB), undefined);
    assert.equal(hostedRunner({}, 8, 32 * GIB), undefined);
  });

  it("models GitLab.com hosted runners by their saas tag only", () => {
    const gitlab = { GITLAB_CI: "true", CI_SERVER_HOST: "gitlab.com" };
    assert.deepEqual(hostedRunner({ ...gitlab, CI_RUNNER_TAGS: '["saas-linux-small-amd64"]' }, 2, 8 * GIB), { platform: "gitlab", vcpu: 2, memory_gb: 8 });
    assert.equal(hostedRunner({ ...gitlab, CI_RUNNER_TAGS: '["docker"]' }, 2, 8 * GIB), undefined);
  });
});

describe("modelEnergy", () => {
  it("matches the published per-runner-hour figures (12.8-17.8 Wh, 5-7 g, 1.64 g embodied)", () => {
    const hour = modelEnergy(3_600_000, runner);
    assert.ok(Math.abs(hour.wh.low - 12.8) < 0.1, `low ${hour.wh.low}`);
    assert.ok(Math.abs(hour.wh.high - 17.8) < 0.1, `high ${hour.wh.high}`);
    assert.ok(hour.g_co2e.low > 4.8 && hour.g_co2e.high < 7, `${hour.g_co2e.low}-${hour.g_co2e.high}`);
    assert.ok(Math.abs(hour.g_co2e_embodied - 1.64) < 0.01);
    assert.match(hour.method, /^modelled, not measured: 4 vCPU \/ 16 GB github hosted runner/);
  });

  it("keeps a negative as a negative", () => {
    assert.ok(modelEnergy(-60_000, runner).wh.central < 0);
  });
});

describe("withAvoidedCompute", () => {
  it("is full time minus verify's whole time, with energy on a hosted runner", () => {
    const out = withAvoidedCompute(cost({ full_wall_ms: 600_000, verify_wall_ms: 150_000 }), githubHosted, undefined, runner);
    assert.equal(out.avoided_ms, 450_000);
    assert.ok(out.modelled_energy && out.modelled_energy.wh.central > 0);
    assert.match(formatAvoidedCompute(out)!, /^ {2}avoided: 450\.0s of runner time avoided against the full test command; about [\d.]+ Wh/);
    assert.match(formatAvoidedComputeMarkdown(out)!, /avoided \*\*7\.5 min\*\* of runner time[\s\S]*\(modelled\)/);
  });

  it("gives time only off a hosted runner, and no job summary", () => {
    const out = withAvoidedCompute(cost({ full_wall_ms: 600_000, verify_wall_ms: 150_000 }), {}, undefined, undefined);
    assert.equal(out.avoided_ms, 450_000);
    assert.equal(out.modelled_energy, undefined);
    assert.equal(formatAvoidedCompute(out), "  avoided: 450.0s of runner time avoided against the full test command");
    assert.equal(formatAvoidedComputeMarkdown(out), undefined);
  });

  it("says when verify cost more", () => {
    const out = withAvoidedCompute(cost({ full_wall_ms: 100_000, verify_wall_ms: 130_000, full_from_this_run: true }), githubHosted, undefined, runner);
    assert.equal(out.avoided_ms, -30_000);
    assert.match(formatAvoidedCompute(out)!, /30\.0s MORE runner time than the full test command/);
    assert.match(formatAvoidedComputeMarkdown(out)!, /used \*\*0\.5 min\*\* more runner time/);
  });

  it("uses a stated full time only when the outcome log has none, and marks it", () => {
    const stated = withAvoidedCompute(cost({ verify_wall_ms: 60_000 }), githubHosted, 300_000, runner);
    assert.equal(stated.full_wall_ms, 300_000);
    assert.equal(stated.full_wall_stated, true);
    assert.equal(stated.verify_exceeds_full, false);
    assert.equal(stated.avoided_ms, 240_000);
    assert.match(formatAvoidedCompute(stated)!, /against the stated full test time/);
    const measured = withAvoidedCompute(cost({ full_wall_ms: 200_000, verify_wall_ms: 60_000 }), githubHosted, 300_000, runner);
    assert.equal(measured.avoided_ms, 140_000);
    assert.equal(measured.full_wall_stated, undefined);
  });

  it("gives nothing without a full time, and nothing in the Action's fast check", () => {
    assert.equal(withAvoidedCompute(cost({ verify_wall_ms: 60_000 }), githubHosted, undefined, runner).avoided_ms, undefined);
    const fastCheck = withAvoidedCompute(cost({ full_wall_ms: 600_000, verify_wall_ms: 150_000 }), { ...githubHosted, DIFFCI_SURFACE: "github-action" }, undefined, runner);
    assert.equal(fastCheck.avoided_ms, undefined);
  });
});
