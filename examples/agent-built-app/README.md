# Agent-built app: the full setup

The setup DentalPresence runs: a production Next.js app on Cloudflare whose commits are mostly written by
coding agents. DentalPresence is developed by the same team as DiffCI and is an early production
deployment of it, not a customer. The full write-up, with measurements and the misses, is
[How an agent-built production app runs its CI with DiffCI](https://diffci.com/case-studies/agent-built-app-playbook).

Each layer works alone and is removed by deleting what it added. Add them in this order.

## 1. Agents verify before they stop and before they push

```sh
npx "@diffci.com/diffci@latest" init
```

Commit what it writes: the managed block in `AGENTS.md` and `CLAUDE.md`, the `diffci:verify` and
`diffci:verify:staged` package scripts, the MCP server entries, the `diffci-verify` skill, the agent stop
hooks and the pre-push hook. See [what `init` writes](../../docs/agent-installation.md).

When several agent sessions share one checkout, have each one stage only its own files and run
`npm run diffci:verify:staged`, or verify named files with `npx diffci verify --json --paths <file...>`
and commit exactly those. Otherwise one agent's change is judged with another's half-finished files.

## 2. Declare what the import graph can't see

[`diffci.example.json`](diffci.example.json) is a template: copy it to `diffci.json` at the repository root
and replace the paths with your own:

- `inputs`: files that affect tests without being imported, such as database migrations.
- `dispatchRegistries`: a module that calls handlers by name from an exported table.
- `selectsNoTests`: files nothing reads at test time. Use it only when that is true.
- `deployTargets`: build arguments that change every commit without changing the image.

Delete any section you don't need. An edit to `diffci.json` always runs the full suite.
See [Declare inputs the graph can't see](../../docs/using-diffci.md#declare-inputs-the-graph-cant-see).

## 3. One comment and one check on each pull request

[`../github-actions-fast-check.yml`](../github-actions-fast-check.yml): the affected tests plus lint and
typecheck, a pull request comment saying why, and a "DiffCI merge gate" check run. It adds a job beside
your CI and skips nothing. Add `continue-on-error: true` to the job while you evaluate it, so a DiffCI
problem can't fail the workflow. Pin the Action to a reviewed release or commit
([keeping it current](../../docs/github-action-observer.md#keeping-diffci-up-to-date)).

## 4. Plan your slowest existing workflow, in observe mode

```sh
npx "@diffci.com/diffci@latest" verify-workflow --wire-steps --workflow ci.yml --write
```

It adds a plan job and a `diffci-report` job that compares the plan with how the jobs ended. Every job
still runs. Switch the plan step to `--mode enforce` only after the reports show no misses over a run of
pull requests. See [`../github-actions-step-plan.yml`](../github-actions-step-plan.yml).

## 5. Plan inside the build

If your build runs somewhere without Git history, make the plan where the history is and ship it with
the source. Then run each check stage through
`diffci gate --plan <plan.json> --expect-head <commit>`, which applies a plan only to the commit it was
made for. Run the full suite on a schedule as the safety net, and compare each plan with the JUnit results
using `diffci check-plan` ([`../github-actions-check-plan.yml`](../github-actions-check-plan.yml)).
`gate --mode enforce` skips nothing until `DIFFCI_ENFORCE=on` and `diffci.config.json` has an approved
`enforce` block. See [Gate enforce mode](../../docs/using-diffci.md#gate-enforce-mode).

## 6. Count the misses

Write down which test scripts your "full suite" actually runs, and compare DiffCI's selection with that
full run on real commits before you let it skip anything. Publish the misses you find.
