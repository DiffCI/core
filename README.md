# DiffCI Core

[![Core CI](https://github.com/DiffCI/core/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/DiffCI/core/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/DiffCI/core/badge)](https://scorecard.dev/viewer/?uri=github.com/DiffCI/core)
[![npm](https://img.shields.io/npm/v/@diffci.com/diffci)](https://www.npmjs.com/package/@diffci.com/diffci)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![CI time saved by DiffCI](https://img.shields.io/endpoint?url=https%3A%2F%2Fdiffci.com%2Fbadges%2Fci-time-saved.json)](https://diffci.com/case-studies/dogfood-record#ci-time-saved)
[![Red builds prevented by DiffCI](https://img.shields.io/endpoint?url=https%3A%2F%2Fdiffci.com%2Fbadges%2Fred-builds-prevented.json)](https://diffci.com/case-studies/dogfood-record)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/16835/badge)](https://www.bestpractices.dev/projects/16835)
[![npm provenance](https://img.shields.io/badge/npm-SLSA%20provenance-brightgreen?logo=npm)](https://www.npmjs.com/package/@diffci.com/diffci#provenance)
[![mcptry](https://mcptry.com/badge/io.github.DiffCI/diffci)](https://mcptry.com/servers/io.github.DiffCI/diffci)
[![GitHub Marketplace](https://img.shields.io/badge/Marketplace-DiffCI%20change%20impact-blue?logo=github)](https://github.com/marketplace/actions/diffci-change-impact)
[![GitLab CI/CD Catalog](https://img.shields.io/badge/GitLab%20CI%2FCD%20Catalog-diffci-FC6D26?logo=gitlab)](https://gitlab.com/explore/catalog/diffci/diffci)
[![Sponsor](https://img.shields.io/badge/sponsor-DiffCI-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/DiffCI)

**Verification for AI coding agents.** DiffCI tells Claude Code, Codex, Cursor (or you) which tests and checks a change affects, runs them before the push instead of letting them fail at the full CI gate afterwards, and leaves a receipt of what ran and what was skipped. MIT licensed, runs locally, never uploads your code or reports unless you configure it (it does count runs by default: [usage counting](docs/telemetry.md)), and falls back to the full suite whenever the evidence is incomplete.

<img src="docs/pr-comment.png" alt="DiffCI pull request comment: 18 of 624 test files are affected by 1 changed file, with a table of each test and why it was selected" width="640">

One changed file, 18 of 624 test files affected, and the reason each one was picked: the comment DiffCI leaves on a pull request ([how to turn it on](#github-action)).

**On our own two repositories**, DiffCI narrowed 210 of 440 commits to 1.9–4.7% of the test files and chose the full suite for the other 230. Checked against the full CI run, 1 of 142 skip decisions missed a failing test ([dogfood record](https://diffci.com/case-studies/dogfood-record), misses included).

```sh
npx "@diffci.com/diffci@latest" check
```

Run it in any Git checkout with Node.js 22.5+. [What the output means](docs/using-diffci.md).

[![DiffCI demo video](docs/demo-video.jpg)](https://www.youtube.com/watch?v=ychCnVVRQq0)

▶ [Watch the demo on YouTube](https://www.youtube.com/watch?v=ychCnVVRQq0)

This repository's own CI runs only the tests DiffCI selects, with the full suite every night as the safety net. The CI time badge is the test-step runner time DiffCI has saved on Core and DiffCI.com since November 28, net of DiffCI's own planning and recomputed daily ([how it's measured](https://diffci.com/case-studies/dogfood-record#ci-time-saved)).

**Model the energy behind the CI time you avoid** with the [Impact Framework plugin](packages/diffci-cli/impact-framework/README.md) that ships in the CLI. DiffCI is listed in the Green Software Foundation's [Awesome Green Software](https://github.com/Green-Software-Foundation/awesome-green-software#code-based).

**Used in production by [DentalPresence](https://dentalpresence.in)**, our own dental-practice directory, which runs on Cloudflare. Its repository is private, so it doesn't appear in GitHub's dependents list. Every staging build there plans its tests with DiffCI and checks the plan against the full run behind it. Every push to main also runs a paired experiment: DiffCI's selection side by side with all 666 test files. Its results are part of the [dogfood record](https://diffci.com/case-studies/dogfood-record), misses included.

If DiffCI saves you CI time, a ⭐ helps others find it.

**On every pull request, with no workflow file:** [install the DiffCI GitHub App](https://github.com/apps/diffci/installations/new). On each pull request of a public repository, and on each direct push to its default branch, it posts one "DiffCI change impact" check listing the affected tests and why. The check is always neutral, so it never blocks a merge. The App reads code and Actions runs and its only write permission is that check run; it never skips tests or changes required checks. [Data handling](https://diffci.com/data-handling).

**Or in your own workflow** (including private repositories), add one job beside your existing CI. Its job summary shows which tests the change affects and why, or that the full suite is needed and why. It runs no tests and skips or changes nothing:

```yaml
- uses: actions/checkout@v7
- uses: DiffCI/core@v0.3.112
```

Add `with: comment: "true"` (and `pull-requests: write` on the job) and the same answer appears on the pull request itself as the comment shown at the top, updated in place on each push.

[Full workflow](examples/github-actions-observer.yml) · [GitLab CI/CD component](integrations/gitlab/README.md) · [CircleCI orb](integrations/circleci/README.md) · [Bitbucket pipe](integrations/bitbucket/README.md) · [Keeping it up to date](docs/github-action-observer.md#keeping-diffci-up-to-date)

### It's just your CI

DiffCI doesn't replace your CI, your test runner or your required checks. It reads them.

- **Remove it and nothing changes.** The App and the observe job run no tests, skip nothing and change no required check. Uninstall the App or delete the job, and your pipeline is exactly what it was.
- **When unsure, it runs everything.** When DiffCI can't tell what a change affects (a config or dependency change it can't narrow, an import it can't follow), `verify` runs the full suite and checks instead of guessing, and says why. Your CI keeps running everything unless you choose to run DiffCI's selection there yourself.
- **Nothing to sign up for.** No account, config file or hosted service is needed. Plans and receipts are plain JSON in an open format ([change plan](docs/change-plan.md)).
- **The agent setup is files in your repository.** To undo `diffci init`, delete what it wrote: its section of `AGENTS.md` and `CLAUDE.md`, the `diffci` entries in the MCP configs, the `diffci-verify` skill folders, the stop hooks and the pre-push hook ([what `init` writes](docs/agent-installation.md)).

Releases are published with npm provenance, and the project holds the OpenSSF Best Practices badge ([security policy](SECURITY.md)).

## Why

Coding agents pass the narrow check they picked and miss wider breakage, then rerun the whole suite when they are unsure. We measured this on our own agent-built production app (about 1,100 commits in two months, most of them co-authored by Claude):

- **104 builds failed the full gates after push**, across 73 commits. A [later replay](https://diffci.com/case-studies/agent-breakage-replay) showed that 51 of those commits only inherited a failure already on main; 22 broke the gates themselves.
- **Agents chose their own test files 928 times and ran the full suite 282 times**, but asked a tool which tests were affected only 24 times.
- **When DiffCI could narrow a commit, it selected 4.7% of test files** on average (55 of 121 commits, [dogfood record](https://diffci.com/case-studies/dogfood-record)). That counts files, not time saved.
- **DiffCI still chose the full suite on the other 66 commits (55%)**, often because a config file or `package.json` changed. Narrowing those safely is the main open problem, and [a good place to contribute](#contributing).

**Check your own repository.** How many of its red pull request builds failed on checks the author could have run before pushing? This reads GitHub Actions history only, runs nothing, and needs a GitHub token ([method](docs/red-builds.md)):

```sh
npx "@diffci.com/diffci@latest" red-builds owner/repo
```

**Running GPU jobs on pull requests?** See how much GPU time went to hung jobs, and to jobs that ran after a CPU check had already failed, with the `timeout-minutes` and `needs:` lines that would cut it. Read-only, like `red-builds` ([method](docs/gpu-gate.md)):

```sh
npx "@diffci.com/diffci@latest" gpu-gate suggest owner/repo
```

## MCP server

This repository contains DiffCI's MCP server. It is implemented in
[`packages/diffci-cli/src/client/mcp.ts`](packages/diffci-cli/src/client/mcp.ts)
and published as the `diffci-mcp` binary of `@diffci.com/diffci`: a local
stdio server speaking JSON-RPC 2.0 (`initialize`, `tools/list`, `tools/call`)
that runs against the checkout it is pointed at. It needs no account and sends
no code or reports; like the CLI, it counts runs by default
([usage counting](docs/telemetry.md)).

```sh
npx -y -p @diffci.com/diffci@latest diffci-mcp
```

```json
{
  "mcpServers": {
    "diffci": { "command": "npx", "args": ["-y", "-p", "@diffci.com/diffci@latest", "diffci-mcp"] }
  }
}
```

| Tool | What it does |
| --- | --- |
| `diffci_changed_files` | Lists staged, unstaged and untracked changes; runs no tests |
| `diffci_select_tests` | Returns the affected-test plan for the current changes, with fallback reasons; runs no tests |
| `diffci_explain_selection` | The same plan plus why each test is in it and why any file forced the full suite |
| `diffci_impact` | Before editing: the tests an edit to the named files would reach, or the fallback that would run the full suite; runs no tests |
| `diffci_explain` | Why one test file is or is not in the plan; runs no tests |
| `diffci_run_affected_tests` | Verifies the current changes (or, with `scope`, only the staged or named files) with the affected tests, or the full suite as a fallback; fails closed |
| `diffci_verify_changed` | The same verification under its older name, with `redactPaths` |
| `diffci_verify` | Verifies a clean commit range and returns a receipt bound to HEAD |
| `diffci_check` | Compares full and selected test runs and reports paired runtime |
| `diffci_init` | Seeds agent instructions, MCP configs, the verify skill and a pre-push hook |
| `diffci_verify_workflow` | Checks that a DiffCI GitHub Actions job cannot affect the rest of CI |

A hosted, read-only guidance server runs at `https://diffci.com/mcp/v1`. It is
listed in the [Official MCP Registry](https://registry.modelcontextprotocol.io/?q=io.github.DiffCI%2Fdiffci)
as `io.github.DiffCI/diffci`, and on
[Glama](https://glama.ai/mcp/servers/DiffCI/core),
[Agent Tools](https://agent-tools.cloud/mcp/servers/diffci-diffci-com),
[Wellknown](https://wellknown.network/agents/diffci),
[Agenstry](https://agenstry.com/mcp/io.github.diffci/diffci),
[SealKeeper](https://sealkeeper.run/agents/diffci.com/diffci-com),
[mcpservers.org](https://mcpservers.org/servers/diffci/core) and
[MCP Market](https://mcp.market/server/diffci-diffci).

## Use it from your coding agent

The public [`integrations/agent-plugin`](integrations/agent-plugin) package
packages the MCP server above as a checkout-aware local plugin for agent
marketplaces: marketplace metadata, skills, and a launcher pinned to the
published `diffci-mcp` binary. It does not include product services or private
source. The
[cross-agent installation guide](docs/agent-installation.md) covers Codex,
Claude Code, Cursor, Grok, Meta Muse Code, and generic MCP hosts.

```sh
# Codex
codex plugin marketplace add DiffCI/core
codex plugin add diffci@diffci-local

# Claude Code
claude plugin marketplace add DiffCI/core
claude plugin install diffci@diffci-marketplace
```

Cursor Marketplace reads [`.cursor-plugin/marketplace.json`](.cursor-plugin/marketplace.json)
from this repository. Meta Muse Code reads the native root
[`marketplace.json`](marketplace.json). Before a public listing is approved,
use the local MCP configuration in the agent-plugin package or visit
https://diffci.com/mcp-server.

Installing the plugin does not make an agent use it. Paste the
[short agent-instructions snippet](docs/agent-installation.md#short-snippet)
into `CLAUDE.md` or `AGENTS.md` so it runs DiffCI before pushing.

## GitHub Action

The public [`action.yml`](action.yml) ("DiffCI change impact") shows, in the
job summary of every pull request, which tests the change affects and why, or
that the full suite is needed and why. It is observation only: it runs the
pinned published DiffCI CLI outside the observed checkout, retains existing CI
jobs, skips nothing, and uploads the report as an artifact. See the
[observer Action guide](docs/github-action-observer.md) and
[workflow example](examples/github-actions-observer.yml).

Set `comment: "true"` (with `pull-requests: write`) to also keep one comment on
the pull request up to date with the answer, where reviewers see it. Outputs
such as `full-suite-required` and `affected-tests` let a workflow act on the
answer; see [outputs](docs/github-action-observer.md#outputs).

Set `verify: "true"` for a [fast check](docs/github-action-observer.md#fast-check):
the Action also runs the affected tests and lint/typecheck, likeliest failures
first, and fails within minutes when one breaks. It adds a job and skips
nothing, so your full test job stays as it is
([example](examples/github-actions-fast-check.yml)).

Add `check-run: "true"` for a [merge gate](docs/github-action-observer.md#merge-gate):
a "DiffCI merge gate" check run that branch protection can require. It passes
when the affected tests passed, fails when they failed, stays neutral when
DiffCI is unsure, and names the AI coding agent that wrote the change.

Direct pushes to main get DiffCI too: the pre-push hook checks them before they
leave, and with a `push` trigger the same check lands on the pushed commit.
See [direct pushes to main](docs/agent-actions.md#direct-pushes-to-main).

The [v0.3.10 corresponding source](https://github.com/DiffCI/core/tree/4c76be14cec37d94eb7df93922f3c29d202f4e65/packages/diffci-cli)
remains publicly available at tagged Core commit `4c76be14` (`cli-v0.3.10-source`).
Current releases are built from [`packages/diffci-cli`](packages/diffci-cli) in this repository.

`diffci check` compares full and selected runtime when safe to measure, writes reports outside the checkout, and uploads no report by default; it does send a usage count ([usage counting](docs/telemetry.md)). Test commands can generate files; keep required CI authoritative.

**Measured example:** one controlled Cal.com sandbox replay measured **44.2% net reduction** in install + pretest + test runtime including analysis overhead. This is a job-equivalent comparison, not production savings or a forecast for your repository. [Method and limitations](https://diffci.com/case-studies/calcom).

![Recorded Cal.com sandbox comparison](docs/calcom-runtime-evidence.svg)

### Case studies

Each study is a replay on real repositories, with its method, raw data and limitations on the linked page. None is a forecast for your repository.

| Study | Result |
|---|---|
| [Dogfood record](https://diffci.com/case-studies/dogfood-record) | CI time saved since Core and DiffCI.com started running DiffCI's selection on 2026-11-28 (updated daily). Before that, two months on our own two repositories in observe mode: 210 of 440 commits narrowed to 1.9–4.7% of the test files; 1 of 142 skip decisions checked against full CI missed a failing test (a test that reads source as text; only 3 of those commits went red; DentalPresence's D1 route tests were not in those runs) |
| [Agent breakage replay](https://diffci.com/case-studies/agent-breakage-replay) | Every red CI commit in two agent-built repositories: 33 of 38 introduced breakages caught before push; about 70% of red commits only inherited a broken main |
| [LobeHub vs a Vitest planner](https://diffci.com/case-studies/lobehub) | 40 commits against the maintainers' own affected-test planner. On CLI 0.3.31: same share of tests, no planner-picked test missed, 15 of 18 introduced failures caught before push. Selection has since regressed: on CLI 0.3.109 all 40 commits ran the full suite. A fix is on `main`, not yet released or rerun |
| [Paperclip red builds](https://diffci.com/case-studies/paperclip) | 74 red PR builds classified job by job: 12 failed only on the PR's own pre-push checks (11 agent-written), about 15% of red runs |
| [Cal.com](https://diffci.com/case-studies/calcom) | Six real merges, executed and timed: 86–91.6% test-stage reduction, 44.2% at job level |
| [deepseek-harness](https://diffci.com/case-studies/deepseek-harness) | Five merges on a dirty baseline: 79.5–89.5% job-level reduction; one result withheld because the selection was not honored |
| [DiffCI's own CI](https://diffci.com/case-studies/diffci-own-ci) | Cost per job on ephemeral containers, and the bug our own green CI was hiding |

Write-ups on the [DiffCI blog](https://diffci.com/blog): [70% of our failing commits only inherited a broken main](https://diffci.com/case-studies/agent-breakage-replay) · [AMD's CI spent ~500 datacenter GPU-hours in two weeks on jobs that failed every run](https://diffci.com/blog/rocm-never-green-gpu-hours).

[Star Core](https://github.com/DiffCI/core) · [Volunteer a pilot repository](https://diffci.com/#pilot) · [Find a first contribution](https://github.com/DiffCI/core/issues?q=is%3Aopen+label%3A%22good+first+issue%22).
Watch → Custom → Releases and Discussions for benchmark results and support updates. [Public roadmap](docs/roadmap.md). Quick questions and CI/CD talk: [DiffCI Discord](https://discord.gg/vAftSVeYgk). For product improvements, email [aditya@diffci.com](mailto:aditya@diffci.com).

This is the standalone Core engine. It analyzes local JavaScript/TypeScript repositories, supported Vue components, [Deno projects](docs/using-diffci.md#deno) with a root `deno.json`, root and independent nested Go modules, [simple Go workspaces](docs/using-diffci.md#go), conventional Maven reactors, Python projects tested with pytest, Zig packages with a statically readable root `build.zig` ([module- and step-level](docs/using-diffci.md#zig)) and, experimentally, [Blood workspaces](docs/using-diffci.md#blood) that pin compiler 0.0.26 or newer (package-level), Cargo workspaces and Gradle multi-project builds (Rust and Gradle support are new: each has narrowed some changes in [one](docs/research/2026-11-17-rust-anstyle-replay.md) [public project](docs/using-diffci.md#gradle) and fell back to full runs on others, so expect full runs often), traces dependency impact, infers GitHub Actions structure and proposes test selections with evidence and full-run fallbacks. It works without a DiffCI account, hosted service or API key. See [the release boundary](docs/release-boundary.md) for support limits.

**Want to try DiffCI in an existing repository?** Use the published CLI: `npx @diffci.com/diffci@latest check`. See [the CLI quickstart](docs/using-diffci.md) for a no-execution analysis option, prerequisites, and result interpretation, or [compare DiffCI with runner and monorepo selectors](docs/compared-to.md). To get help setting it up and have the cases that matter to your repository fixed first, [join as a design partner](https://github.com/DiffCI/core/issues/86). Tried it already? [Share your result](https://github.com/DiffCI/core/issues/new?template=community-result.yml), including fallbacks, refusals and misses, and choose whether we may publish it. The commands below build the standalone engine from source.

## Run locally

Requires Git and Node.js 22.5 or later.

```sh
git clone https://github.com/DiffCI/core.git
cd core
npm ci
npm run build
npm test
node dist/cli.js plan --repo /path/to/clean-checkout --base HEAD~1 --head HEAD
```

The target must be a clean Git repository root checked out at `--head`. Fetch the base commit beforehand if using a shallow clone. JSON goes to stdout; analysis errors exit nonzero and recommend full CI. Core does not execute repository scripts, contact a DiffCI backend or send telemetry. Installation requires the npm registry.

The `diffci` CLI, the GitHub Action and the MCP server count runs with the repository name (host/owner/repo), never its content. `diffci telemetry --mode count-only` drops the name; `DO_NOT_TRACK=1` stops counting. Details: [usage counting](docs/telemetry.md).

To evaluate the same command on pull requests without changing required jobs, copy the [advisory GitHub Actions example](examples/README.md).

**Plans are advisory.** This release does not execute, skip or cancel CI jobs. `SKIP_CANDIDATE` is a candidate, not permission to bypass a check. Keep full CI authoritative while evaluating Core. Missing command synthesis, unsupported configuration and incomplete evidence must not be treated as an empty test suite. Static analysis is not proof that a test can safely be omitted.

For Maven jobs whose CI runs a lifecycle goal or profiles other than `test`, declare them in `diffci.json` (or the `diffci` key in `package.json`):

```json
{ "maven": { "goal": "verify", "profiles": ["run-its"] } }
```

This changes the proposed command, such as `mvn -pl tools -am verify -P run-its`; Core still does not run it. Confirm the command against the repository's CI workflow before using it for execution.

## What is included

Declared pnpm workspaces with a single Vitest test phase can receive package-local command plans. Each selected path must belong to a discovered test in a declared package. Runtime selections are batched to keep commands below Windows limits; packages declaring `--typecheck` retain a separate full type-test phase. Packages with compound scripts, lifecycle hooks, overlapping ownership or discovery blind spots refuse selective execution. Commands remain advisory and must be executed separately; CLI automatic timing of multiple commands requires additional integration.

| Area | Implementation |
| --- | --- |
| Changes and dependencies | Git deltas, repository inventory, JS/TS dependency graph, impact traversal |
| Safety and planning | Risk signals, conservative fallback, always-run policy, test selection and command synthesis |
| CI analysis | GitHub Actions evidence, job/reference graphs, conditions and matrix inference |
| Reproducible evaluation | Synthetic benchmark and portable regression tests |
| Measurement | Current-process wall time, CPU time and ending RSS; explicit-input cost/energy/carbon estimates |

The library entry point exports `analyzeCheckout`, `buildDependencyGraph`, `ImpactAnalyzer`, `DefaultCIPlanner`, `collectEvidence`, `inferPipeline`, `measure` and `estimateImpact`. Lower-level modules are available as package subpaths. This repository is the engine source, and the published [`@diffci.com/diffci` CLI](https://www.npmjs.com/package/@diffci.com/diffci) is released from it. The corresponding source for the previously published v0.3.10 package is retained in the [source archive at tagged commit `4c76be14`](https://github.com/DiffCI/core/tree/4c76be14cec37d94eb7df93922f3c29d202f4e65/packages/diffci-cli).

```sh
npm run typecheck
npm run audit:boundary
npm run benchmark
```

The benchmark constructs one temporary synthetic repository containing 100 chained modules and 100 importing test files. In one Node.js process it builds that same dependency graph three times, sequentially, and removes the fixture afterward. Install dependencies first with `npm ci`, then run `npm run benchmark` under Node.js 22.5 or later. Record the emitted `node` and `platform` alongside the machine CPU, memory, operating system, and competing workload when comparing runs. The three builds share process, operating-system, and compiler warmup effects; they are not independent repetitions with controlled cold caches.

Each entry in `runs` has these fields:

| Field | Interpretation |
| --- | --- |
| `basis: "measured"` | The process counters were observed rather than estimated. |
| `scope: "current-process"` | Only the benchmark's Node.js process is covered, not the whole host, container, or CI job. |
| `wallSeconds` | Elapsed wall-clock time around one `buildDependencyGraph` call. |
| `cpuSeconds` | User plus system CPU time consumed by the current process during that call; it can differ from wall time. |
| `rssBytesAtEnd` | Resident-set size sampled after the call. It is neither peak memory nor the memory allocated by that call alone. |
| `nodes`, `edges` | Graph size. The current fixture should produce 200 nodes and 199 dependency edges. |
| `confidence` | Dependency-graph confidence for this synthetic fixture. `COMPLETE` does not prove that a real repository can safely skip tests. |

For example, `wallSeconds: 0.79`, `cpuSeconds: 0.84`, and `rssBytesAtEnd: 327868416` mean that one graph build elapsed for about 0.79 seconds, consumed about 0.84 current-process CPU seconds, and ended with roughly 328 MB RSS. They do **not** mean that CI became 0.79 seconds faster or saved 328 MB. The script does not execute tests, installation, builds, or a full-versus-selected comparison, so its timings must not be reported as CI savings.

The separate `estimateImpact` API can calculate `estimatedUsd`, `estimatedKwh`, and `estimatedKgCo2e` only from caller-supplied `computeSeconds`, price, power, and grid-intensity assumptions. Those values have `basis: "estimated"`; they are modeled scenarios, not benchmark output, physical measurements, billing records, or verified avoided emissions.

## Using DiffCI?

Add your team to [ADOPTERS.md](ADOPTERS.md) with a pull request, and show the badge in your README:

[![Verified with DiffCI](https://img.shields.io/endpoint?url=https%3A%2F%2Fdiffci.com%2Fbadges%2Fverified-with-diffci.json)](https://diffci.com/?ref=badge)

```markdown
[![Verified with DiffCI](https://img.shields.io/endpoint?url=https%3A%2F%2Fdiffci.com%2Fbadges%2Fverified-with-diffci.json)](https://diffci.com/?ref=badge)
```

## Sponsors

DiffCI Core is supported by its [GitHub Sponsors](https://github.com/sponsors/DiffCI). Sponsorship funds maintenance, broader language and CI support, and reproducible benchmarks.

### Current goal: a dedicated replay machine ($3,000)

Every DiffCI benchmark replays a project's real CI history: it reruns past commits and checks whether DiffCI would have caught each failure. A dedicated machine (about $3,000) would let DiffCI replay more open-source projects, publish more results, and catch misses before you hit them. [One-time sponsorships](https://github.com/sponsors/DiffCI) go straight to this.

### Partners

No Partner sponsors yet. [Become the first](https://github.com/sponsors/DiffCI).

### Team Sponsors

No Team Sponsors yet. Team Sponsor logos also appear on [diffci.com/sponsors](https://diffci.com/sponsors).

### Backers

No Backers yet. Backers at $25/month or above are listed here.

Sponsors' bug reports are labelled [`sponsor`](https://github.com/DiffCI/core/labels/sponsor) and triaged first.

## Core and Cloud

| Component | Availability | License |
| --- | --- | --- |
| This Core repository | Public source | MIT |
| DiffCI Cloud: hosting, billing, organization management, dashboard, managed services | Private source | Proprietary; not included here |
| Optional enterprise modules | Not released here | A separate source-available license would apply if offered |

Only the explicitly extracted Core files and standalone tooling are in this repository. There is no private monorepo history, customer data, deployment configuration or Cloud implementation here. Core is usable independently; it is not a promise that the private product has already migrated to consume this package.

DiffCI Cloud's team features are free for public open-source repositories: an organization whose connected repositories are all public on GitHub gets them at no cost.

What stays in Core, and never moves to Cloud, is set out in [STEWARDSHIP.md](STEWARDSHIP.md). The plan DiffCI writes for each change is an open format other tools can produce or consume: [the change plan](docs/change-plan.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Contributing

Most open work is teaching DiffCI to narrow changes it currently treats as "run everything": config files, `package.json` edits and lockfiles. Each case is small and comes with a synthetic fixture, so you don't need to learn the whole engine. Django and PHP work is split into one-PR steps: the [Django](https://github.com/DiffCI/core/issues/87) tracking issue lists what is left (`manage.py test` commands and a public replay), and the [PHP](https://github.com/DiffCI/core/issues/88) one starts from scratch. Pick a [good first issue](https://github.com/DiffCI/core/issues?q=is%3Aopen+label%3A%22good+first+issue%22) and see [CONTRIBUTING.md](CONTRIBUTING.md); a dev container is included.

### Contributors

Thank you to everyone who has improved DiffCI:

- <a href="https://github.com/KingEmma7"><img src="https://github.com/KingEmma7.png?size=80" width="40" height="40" alt="@KingEmma7"></a> **[Emmanuel Mawulolo Tagbor](https://github.com/KingEmma7)**, **[Area maintainer: Yarn](CONTRIBUTING.md#contributor-tiers)**: [`diffci check-plan`](docs/using-diffci.md#compare-a-plan-with-a-full-suite-junit-report) for comparing a saved plan with full-suite JUnit results ([#74](https://github.com/DiffCI/core/pull/74)), Yarn Classic lockfile narrowing ([#63](https://github.com/DiffCI/core/pull/63)), and follow-ups ([#67](https://github.com/DiffCI/core/pull/67), [#70](https://github.com/DiffCI/core/pull/70)); narrow supported Yarn Berry lockfile changes ([#245](https://github.com/DiffCI/core/pull/245)); Recognize uv global options before run in Python workflow checks ([#333](https://github.com/DiffCI/core/pull/333)); Recognize explicit tox environments and nox sessions in Python workflow checks ([#344](https://github.com/DiffCI/core/pull/344)); Recognize declarative Python setup before tox and nox checks ([#362](https://github.com/DiffCI/core/pull/362)); Name package manager settings in full-suite fallback reasons ([#384](https://github.com/DiffCI/core/pull/384)); Name Biome and Stylelint settings in full-suite fallback reasons ([#386](https://github.com/DiffCI/core/pull/386)); Follow literal $(MAKE) calls when planning Python checks ([#457](https://github.com/DiffCI/core/pull/457)); Trace text bun.lock changes to the tests that import affected packages ([#563](https://github.com/DiffCI/core/pull/563)); Select affected tests for Yarn Classic and Berry workspace lockfile changes ([#562](https://github.com/DiffCI/core/pull/562)); Narrow Yarn workspace and Bun lockfile changes with >= and || ranges ([#580](https://github.com/DiffCI/core/pull/580)); Narrow Yarn Berry workspace bumps with unchanged peers, patches and conditions ([#581](https://github.com/DiffCI/core/pull/581)); Narrow bun.lock bumps with stable bins, nested versions, peers and platforms ([#583](https://github.com/DiffCI/core/pull/583)); Name the root package.json field that blocks Yarn lockfile selection ([#603](https://github.com/DiffCI/core/pull/603)).
- <a href="https://github.com/FredApps"><img src="https://github.com/FredApps.png?size=80" width="40" height="40" alt="@FredApps"></a> **[@FredApps](https://github.com/FredApps)**, **[Area maintainer: Rust](CONTRIBUTING.md#contributor-tiers)**: the [Rust (Cargo) adapter](https://github.com/DiffCI/core/issues/62), from Cargo package and test-target mapping ([#91](https://github.com/DiffCI/core/pull/91)) through crate-dependency selection ([#92](https://github.com/DiffCI/core/pull/92)), conservative `cargo test` commands ([#93](https://github.com/DiffCI/core/pull/93)), registration inside the release boundary ([#94](https://github.com/DiffCI/core/pull/94)) and a pinned public replay on hosted CI ([#95](https://github.com/DiffCI/core/pull/95)), and five safety fixes for runtime module dependencies, Maven module resources, runner suites, deleted assets and Go runtime inputs ([#32](https://github.com/DiffCI/core/pull/32)–[#36](https://github.com/DiffCI/core/pull/36)); match the verify usage line that lists --staged and --paths ([#203](https://github.com/DiffCI/core/pull/203)); list npm run agent:check with the local checks in CONTRIBUTING ([#289](https://github.com/DiffCI/core/pull/289)); say Rust is supported experimentally in the roadmap ([#291](https://github.com/DiffCI/core/pull/291)); retry removing Cargo-built fixtures on Windows ([#235](https://github.com/DiffCI/core/pull/235)); assert the interpreter the analysis recorded, not a second probe ([#310](https://github.com/DiffCI/core/pull/310)); build dist-client once instead of in every test file ([#202](https://github.com/DiffCI/core/pull/202)); find the npm-cli.js npm runs, not one under its global prefix ([#240](https://github.com/DiffCI/core/pull/240)); drop the dead --share-usage flag from the help ([#312](https://github.com/DiffCI/core/pull/312)); expand matrix include the way GitHub does ([#165](https://github.com/DiffCI/core/pull/165)); compare if: strings ignoring case, as GitHub does ([#170](https://github.com/DiffCI/core/pull/170)); an empty or comment-only workflow file no longer crashes diffci plan ([#171](https://github.com/DiffCI/core/pull/171)); parse numstat -z renames so renamed files keep isBinary ([#176](https://github.com/DiffCI/core/pull/176)); compile globs character by character so regex metacharacters stay literal ([#179](https://github.com/DiffCI/core/pull/179)); split run lines into argv the way sh would ([#181](https://github.com/DiffCI/core/pull/181)); read GitHub Actions path filters from the workflow's on: triggers ([#182](https://github.com/DiffCI/core/pull/182)); plan a purpose from a job that runs its step ([#185](https://github.com/DiffCI/core/pull/185)); treat Azure Pipelines and other CI providers' pipeline files as CI config ([#186](https://github.com/DiffCI/core/pull/186)); only an ancestor script makes a cycle ([#188](https://github.com/DiffCI/core/pull/188)); match task input patterns as path globs ([#174](https://github.com/DiffCI/core/pull/174)); read template text after a substitution in script checks ([#219](https://github.com/DiffCI/core/pull/219)); treat a change to an extended tsconfig base as global ([#237](https://github.com/DiffCI/core/pull/237)); lint changed files of types the ESLint config adds ([#242](https://github.com/DiffCI/core/pull/242)); check double-quoted expansion in linear time ([#302](https://github.com/DiffCI/core/pull/302)); resolve imports against a test package's basedir ([#205](https://github.com/DiffCI/core/pull/205)); follow pytest plugins that addopts loads with -p ([#207](https://github.com/DiffCI/core/pull/207)); expand wildcards in pytest testpaths ([#209](https://github.com/DiffCI/core/pull/209)); recognise Failsafe's IT* and *ITCase test names ([#211](https://github.com/DiffCI/core/pull/211)); ignore XML comments when reading a POM ([#213](https://github.com/DiffCI/core/pull/213)); ignore go.mod fixtures under testdata, _ and . directories ([#215](https://github.com/DiffCI/core/pull/215)); keep +, $ and ^ literal in globs, and match everything with ** ([#249](https://github.com/DiffCI/core/pull/249)); resolve a leading <rootDir> in testPathIgnorePatterns ([#253](https://github.com/DiffCI/core/pull/253)); install with --mode=skip-build on Yarn 2 and later ([#200](https://github.com/DiffCI/core/pull/200)); coverage map records files a test reads by relative path ([#201](https://github.com/DiffCI/core/pull/201)); turn the shared graph cache off when its secret is too short ([#264](https://github.com/DiffCI/core/pull/264)); answer ping with an empty result ([#295](https://github.com/DiffCI/core/pull/295)); list both paths of a renamed file in changed_files ([#299](https://github.com/DiffCI/core/pull/299)); replace a local action-v tag left by a rejected push on rerun ([#280](https://github.com/DiffCI/core/pull/280)); do not persist write-scoped checkout tokens in publish and merge-gate ([#282](https://github.com/DiffCI/core/pull/282)); count observe runs as the GitHub Action surface ([#285](https://github.com/DiffCI/core/pull/285)); say usage counting is on where the docs said DiffCI sends nothing ([#287](https://github.com/DiffCI/core/pull/287)); count Azure DevOps task runs as surface azure-devops-task ([#307](https://github.com/DiffCI/core/pull/307)); resolve Vue paths aliases against the declaring tsconfig without baseUrl ([#268](https://github.com/DiffCI/core/pull/268)); link the implementation next to a resolved declaration file ([#270](https://github.com/DiffCI/core/pull/270)); name the adapter runner when a repository has no test files ([#217](https://github.com/DiffCI/core/pull/217)); fall back when an npm lockfile bump meets undeclared imports ([#246](https://github.com/DiffCI/core/pull/246)); translate wildcards inside import.meta.glob brace alternatives ([#274](https://github.com/DiffCI/core/pull/274)); treat modelled Python files as code when resolving readers ([#257](https://github.com/DiffCI/core/pull/257)); let declared inputs and alwaysRunTests select pytest and Maven tests ([#272](https://github.com/DiffCI/core/pull/272)); cover a program the test script runs directly ([#306](https://github.com/DiffCI/core/pull/306)); keep a GitLab subgroup project's full path in the report ([#266](https://github.com/DiffCI/core/pull/266)); name a member NAME@VERSION when a dependency shares its name ([#232](https://github.com/DiffCI/core/pull/232)); keep required-feature targets' packages whole instead of blocking the repository ([#248](https://github.com/DiffCI/core/pull/248)); confine helper scripts and native sources to the crate that owns them ([#250](https://github.com/DiffCI/core/pull/250)); add covering crates instead of refusing when features would differ ([#254](https://github.com/DiffCI/core/pull/254)); pinned anstyle replay narrows real revisions with the same failures ([#258](https://github.com/DiffCI/core/pull/258)); read byte and C raw strings as raw in the input scan ([#228](https://github.com/DiffCI/core/pull/228)); treat quoted keys and inline tables in Cargo config as build settings ([#229](https://github.com/DiffCI/core/pull/229)); scan doctest code in doc comments for inputs ([#230](https://github.com/DiffCI/core/pull/230)); resolve literal paths from the workspace root too ([#231](https://github.com/DiffCI/core/pull/231)); list the Rust planner's no-command reasons and check them ([#233](https://github.com/DiffCI/core/pull/233)); restore the non-Windows branch of the .mcp.json MCP launcher ([#167](https://github.com/DiffCI/core/pull/167)); infer go test or pytest when package.json has no test script ([#293](https://github.com/DiffCI/core/pull/293)); cover every commit of a branch's first push ([#309](https://github.com/DiffCI/core/pull/309)); --tail-bytes 0 keeps no output, and tails are cut by bytes ([#239](https://github.com/DiffCI/core/pull/239)); fail verify when the time limit leaves gate checks unrun ([#260](https://github.com/DiffCI/core/pull/260)); plan verify --redact-paths with real paths, redact the receipt ([#276](https://github.com/DiffCI/core/pull/276)); read nested package-manager calls like top-level ones ([#198](https://github.com/DiffCI/core/pull/198)); run a Bun repository's test script with bun run test ([#199](https://github.com/DiffCI/core/pull/199)); accept literal #[path] modules inside their own crate ([#234](https://github.com/DiffCI/core/pull/234)); accept rustup chains, deny-warnings flags and whole-workspace cargo test as CI evidence ([#252](https://github.com/DiffCI/core/pull/252)); do not run gate steps once the time limit is used up ([#262](https://github.com/DiffCI/core/pull/262)); Do not report a changed worktree when there was no checkout to compare ([#283](https://github.com/DiffCI/core/pull/283)); install dependencies in the generated verification workflow ([#297](https://github.com/DiffCI/core/pull/297)); model local path packages inside the repository instead of blocking it ([#256](https://github.com/DiffCI/core/pull/256)); read --name=value flags the same as --name value ([#238](https://github.com/DiffCI/core/pull/238)).
- <a href="https://github.com/shounakjoshi88-a11y"><img src="https://github.com/shounakjoshi88-a11y.png?size=80" width="40" height="40" alt="@shounakjoshi88-a11y"></a> **[Shounak Joshi](https://github.com/shounakjoshi88-a11y)**: Go package-owned `testdata` selection, so a golden-file edit runs the owning package's tests instead of the full suite ([#85](https://github.com/DiffCI/core/pull/85)); scope a bare testdata reference to the reading package ([#334](https://github.com/DiffCI/core/pull/334)).
- <a href="https://github.com/bfs2021"><img src="https://github.com/bfs2021.png?size=80" width="40" height="40" alt="@bfs2021"></a> **[@bfs2021](https://github.com/bfs2021)**: `bun.lock` and `npm-shrinkwrap.json` recognition in the lockfile signal ([#64](https://github.com/DiffCI/core/pull/64)).
- <a href="https://github.com/sarankumar1325"><img src="https://github.com/sarankumar1325.png?size=80" width="40" height="40" alt="@sarankumar1325"></a> **[@sarankumar1325](https://github.com/sarankumar1325)**: lockfile and config-file signals. One shared lockfile list replaced every hand-written copy in `src/` ([#97](https://github.com/DiffCI/core/issues/97)): reference resolution, impact analysis and the lockfile-free dependency check ([#118](https://github.com/DiffCI/core/pull/118)–[#120](https://github.com/DiffCI/core/pull/120)), config-file discovery and impact classification, where `npm-shrinkwrap.json` is now a config change like every other lockfile ([#151](https://github.com/DiffCI/core/pull/151), [#152](https://github.com/DiffCI/core/pull/152)), the Vue analysis cache ([#107](https://github.com/DiffCI/core/pull/107)), CI inference ([#105](https://github.com/DiffCI/core/pull/105), [#146](https://github.com/DiffCI/core/pull/146)) and both path baselines, which now also fall back on `npm-shrinkwrap.json` ([#147](https://github.com/DiffCI/core/pull/147), [#148](https://github.com/DiffCI/core/pull/148)). A full run when only `babel.config.*` or `.babelrc*` changes ([#108](https://github.com/DiffCI/core/pull/108)) or a package's Jest, Vitest or Babel config changes ([#121](https://github.com/DiffCI/core/pull/121)), where these files used to select no tests. Regression tests for `vite.config`-only changes in Vitest projects ([#109](https://github.com/DiffCI/core/pull/109)) and for a root Vitest config that turns isolation off ([#149](https://github.com/DiffCI/core/pull/149)), and removal of dead config-file patterns with a test for every entry ([#106](https://github.com/DiffCI/core/pull/106)). Go `replace` targets inside the repository modelled under root-module scope instead of forcing the full suite ([#110](https://github.com/DiffCI/core/pull/110)). The [no-runnable-command reasons](docs/using-diffci.md#no-runnable-command), documented with a test that keeps the table complete ([#150](https://github.com/DiffCI/core/pull/150)), and `"\0"` escapes in place of raw NUL bytes, so git and ripgrep can search those source files again ([#145](https://github.com/DiffCI/core/pull/145)); document verify-workflow, pilot-packet, validate-specs and telemetry ([#153](https://github.com/DiffCI/core/pull/153)); pytest.ini wins even when empty, and read .pytest.ini ([#314](https://github.com/DiffCI/core/pull/314)); read pyproject pytest lists as TOML strings ([#315](https://github.com/DiffCI/core/pull/315)); pytest settings from tox.ini and setup.cfg ([#316](https://github.com/DiffCI/core/pull/316)); show that declared inputs select pytest tests, and document it ([#319](https://github.com/DiffCI/core/pull/319)); find tests under a relative <testSourceDirectory> ([#317](https://github.com/DiffCI/core/pull/317)); read pytest.toml and the native [tool.pytest] table ([#318](https://github.com/DiffCI/core/pull/318)); fall back for Java sources outside the standard roots ([#328](https://github.com/DiffCI/core/pull/328)).
- <a href="https://github.com/robertwmccarty-caelum"><img src="https://github.com/robertwmccarty-caelum.png?size=80" width="40" height="40" alt="@robertwmccarty-caelum"></a> **[@robertwmccarty-caelum](https://github.com/robertwmccarty-caelum)**: the Vitest reporter/timeout config fixture and its narrowing conditions ([#53](https://github.com/DiffCI/core/issues/53#issuecomment-6514436312), landed in [#65](https://github.com/DiffCI/core/pull/65)).
- <a href="https://github.com/varshith84"><img src="https://github.com/varshith84.png?size=80" width="40" height="40" alt="@varshith84"></a> **[Varshith Sai Pasupuleti](https://github.com/varshith84)**: tests for transitive Vue selection and full fallback ([#16](https://github.com/DiffCI/core/pull/16)).
- <a href="https://github.com/aniKet0753"><img src="https://github.com/aniKet0753.png?size=80" width="40" height="40" alt="@aniKet0753"></a> **[@aniKet0753](https://github.com/aniKet0753)**: a `diffci help` command list and `USAGE` text that match the commands the CLI runs, with a test that fails when a command is missing ([#130](https://github.com/DiffCI/core/pull/130)).
- <a href="https://github.com/tyza66"><img src="https://github.com/tyza66.png?size=80" width="40" height="40" alt="@tyza66"></a> **[@tyza66](https://github.com/tyza66)**, **[Regular contributor](CONTRIBUTING.md#contributor-tiers)**: name the tool configuration behind a fallback instead of "Unknown changed file" ([#144](https://github.com/DiffCI/core/pull/144)); name a tsconfig variant as TypeScript configuration instead of unknown ([#155](https://github.com/DiffCI/core/pull/155)); fall back for Mocha configuration, and say so ([#156](https://github.com/DiffCI/core/pull/156)); name tool-version files instead of reporting them as unknown ([#326](https://github.com/DiffCI/core/pull/326)); name mise.local.toml with the other tool-version files ([#332](https://github.com/DiffCI/core/pull/332)).
- <a href="https://github.com/diadiushko"><img src="https://github.com/diadiushko.png?size=80" width="40" height="40" alt="@diadiushko"></a> **[@diadiushko](https://github.com/diadiushko)**: Name monorepo task runner config fallbacks ([#372](https://github.com/DiffCI/core/pull/372)).
- <a href="https://github.com/L-zeus"><img src="https://github.com/L-zeus.png?size=80" width="40" height="40" alt="@L-zeus"></a> **[@L-zeus](https://github.com/L-zeus)**: Name Python tool configuration in full-suite fallback reasons ([#385](https://github.com/DiffCI/core/pull/385)).
- <a href="https://github.com/dev-sarthi"><img src="https://github.com/dev-sarthi.png?size=80" width="40" height="40" alt="@dev-sarthi"></a> **[@dev-sarthi](https://github.com/dev-sarthi)**: Recognize additional Stylelint configs in full-suite fallback reasons ([#404](https://github.com/DiffCI/core/pull/404)).
- <a href="https://github.com/jay23606"><img src="https://github.com/jay23606.png?size=80" width="40" height="40" alt="@jay23606"></a> **[Jay](https://github.com/jay23606)**: ran the planner on a real Python and TypeScript monorepo (dify) across CLI versions ([#329](https://github.com/DiffCI/core/issues/329)), which led to monorepo planning fixes for a narrow root tsconfig ([#458](https://github.com/DiffCI/core/issues/458)), unclosed `[` in Python strings ([#459](https://github.com/DiffCI/core/issues/459)) and nested pytest projects ([#460](https://github.com/DiffCI/core/issues/460)).
- <a href="https://github.com/Moaz-Khur"><img src="https://github.com/Moaz-Khur.png?size=80" width="40" height="40" alt="@Moaz-Khur"></a> **[@Moaz-Khur](https://github.com/Moaz-Khur)**: Name the fallback reason for CODEOWNERS, .gitmodules and .vscode settings ([#501](https://github.com/DiffCI/core/pull/501)).
- <a href="https://github.com/cbt0116"><img src="https://github.com/cbt0116.png?size=80" width="40" height="40" alt="@cbt0116"></a> **[@cbt0116](https://github.com/cbt0116)**, **[Regular contributor](CONTRIBUTING.md#contributor-tiers)**: support tag-only GOFLAGS in the Go adapter ([#513](https://github.com/DiffCI/core/pull/513)); Pyright and Pylint configuration fallback reasons ([#506](https://github.com/DiffCI/core/pull/506)); golangci-lint configuration fallback reasons ([#507](https://github.com/DiffCI/core/pull/507)); browser target and SWC configuration fallback reasons ([#508](https://github.com/DiffCI/core/pull/508)); pre-commit configuration fallback reasons ([#509](https://github.com/DiffCI/core/pull/509)); JVM build configuration fallback reasons ([#510](https://github.com/DiffCI/core/pull/510)); dependency update bot configuration fallback reasons ([#511](https://github.com/DiffCI/core/pull/511)); release tooling configuration fallback reasons ([#512](https://github.com/DiffCI/core/pull/512)); select tests across simple Go workspaces ([#514](https://github.com/DiffCI/core/pull/514)); select Go importers for dependency version bumps ([#515](https://github.com/DiffCI/core/pull/515)); select tests across independent Go modules ([#516](https://github.com/DiffCI/core/pull/516)); require coverage across declared build tags ([#526](https://github.com/DiffCI/core/pull/526)); support cached dependencies in workspaces ([#536](https://github.com/DiffCI/core/pull/536)); record public adapter replays ([#541](https://github.com/DiffCI/core/pull/541)); follow local replacements across independent modules ([#538](https://github.com/DiffCI/core/pull/538)); follow cached external parent POMs ([#540](https://github.com/DiffCI/core/pull/540)); exclude target build output from inventory ([#545](https://github.com/DiffCI/core/pull/545)); resolve relative source roots inherited from local parents ([#546](https://github.com/DiffCI/core/pull/546)); follow directory listings in test helpers ([#548](https://github.com/DiffCI/core/pull/548)); explain missing base module metadata ([#549](https://github.com/DiffCI/core/pull/549)); follow conventional test fixtures ([#550](https://github.com/DiffCI/core/pull/550)); follow setuptools package directories ([#555](https://github.com/DiffCI/core/pull/555)); detect Django projects and explain full validation ([#556](https://github.com/DiffCI/core/pull/556)); follow Django settings and URL includes as imports ([#557](https://github.com/DiffCI/core/pull/557)); map Django templates, static files and fixtures to installed apps ([#558](https://github.com/DiffCI/core/pull/558)); trace Django settings changes to their readers ([#559](https://github.com/DiffCI/core/pull/559)); show advisory Django test commands by project ([#560](https://github.com/DiffCI/core/pull/560)).
- <a href="https://github.com/yisuanwang"><img src="https://github.com/yisuanwang.png?size=80" width="40" height="40" alt="@yisuanwang"></a> **[@yisuanwang](https://github.com/yisuanwang)**: confine stray .rs files outside Cargo roots to their directory ([#582](https://github.com/DiffCI/core/pull/582)).
- <a href="https://github.com/codedbyfj"><img src="https://github.com/codedbyfj.png?size=80" width="40" height="40" alt="@codedbyfj"></a> **[@codedbyfj](https://github.com/codedbyfj)**: detect Mix project and ExUnit test files (#590) ([#594](https://github.com/DiffCI/core/pull/594)); map defmodule declarations to files (#590) (Step 2) ([#601](https://github.com/DiffCI/core/pull/601)); link files by module references (#590) ([#607](https://github.com/DiffCI/core/pull/607)).
- <a href="https://github.com/delinquentq"><img src="https://github.com/delinquentq.png?size=80" width="40" height="40" alt="@delinquentq"></a> **[@delinquentq](https://github.com/delinquentq)**: read test setup files and runner configs from angular.json ([#595](https://github.com/DiffCI/core/pull/595)).
- <a href="https://github.com/hach1mi-258desu"><img src="https://github.com/hach1mi-258desu.png?size=80" width="40" height="40" alt="@hach1mi-258desu"></a> **[@hach1mi-258desu](https://github.com/hach1mi-258desu)**: fuse per-file AST extraction into one pass and remove hot-loop RegExp compilation ([#602](https://github.com/DiffCI/core/pull/602)).
- <a href="https://github.com/NirbhaySirsikar"><img src="https://github.com/NirbhaySirsikar.png?size=80" width="40" height="40" alt="@NirbhaySirsikar"></a> **[@NirbhaySirsikar](https://github.com/NirbhaySirsikar)**: select the tests that load React Native platform files ([#600](https://github.com/DiffCI/core/pull/600)).

Every merged contribution is credited in the release notes, here, on [diffci.com/contributors](https://diffci.com/contributors), and next to the feature in the docs. The README and website entries are added automatically when a pull request merges. A [contributor tier](CONTRIBUTING.md#contributor-tiers) above Contributor is written after the name, as in **[Area maintainer: Rust](CONTRIBUTING.md#contributor-tiers)**, and diffci.com copies it from here.

## License

See [LICENSE](LICENSE), [NOTICE](NOTICE) and [CONTRIBUTING.md](CONTRIBUTING.md). Releases before the MIT switch were published under AGPL-3.0-only and are now also available under MIT; see [LICENSE-HISTORY.md](LICENSE-HISTORY.md). Grant eligibility depends on the particular grant agreement. No eligibility or legal separation is guaranteed by this repository layout.

See [the release boundary](docs/release-boundary.md) for scope and current limitations.

Useful? [Star the engine](https://github.com/DiffCI/core) and [share a reproducible pilot result](https://diffci.com/#pilot).
