# DiffCI on agent pull requests

Coding agents (Claude Code, Codex, Gemini CLI, Copilot, Cursor and others) open pull requests, either from their own
GitHub Actions or from a developer's machine. This page sets up one job that works for all of them: a DiffCI job
runs on the pull request, runs the tests and checks the change affects, names the agent that wrote it, and posts a
**DiffCI merge gate** check that branch protection can require.

It doesn't depend on which agent wrote the change or on any agent-specific setup, and the agent can't change or
skip the result, because the job runs separately from it. To make the agent run DiffCI itself before it finishes
(hooks, the MCP server, instruction files), see [Install DiffCI in coding agents](agent-installation.md).

## The job

Copy [`examples/github-actions-merge-gate.yml`](../examples/github-actions-merge-gate.yml) to
`.github/workflows/diffci.yml`:

```yaml
name: DiffCI
on:
  pull_request:
  push:
    branches: [main]
jobs:
  diffci:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      checks: write
      pull-requests: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 22
      - run: npm ci
      - uses: DiffCI/core@8454bacd84f14ce5435ce6c3b41e230359436312 # v0.3.101
        with:
          node-version: "22"
          verify: "true"
          check-run: "true"
          comment: "true"
```

Then require **DiffCI merge gate** in branch protection or a ruleset, next to your own full test job. The
[Action page](github-action-observer.md#merge-gate) explains each input and how the check's conclusion is chosen.

`npx @diffci.com/diffci init --merge-gate-workflow` writes the same job to `.github/workflows/diffci-merge-gate.yml`,
with your package manager's install step filled in and the Action pinned to the CLI's release tag. It never overwrites an
existing file unless you pass `--force`.

## What the check shows

The merge gate names the agent from the pull request's `Co-authored-by` trailers, its "Generated with" lines and the
head branch prefix (`claude/`, `codex/`, `copilot/`, `cursor/`, `devin/`, `jules/`, `openhands/`). With no marker it
says `none detected`, which does not mean a person wrote the change. In a test with simulated agent pull requests:

| Pull request | Check conclusion | Agent shown |
|---|---|---|
| `claude/` branch and a `Co-authored-by` trailer; a safe change | `success`, 2 of 3 test files and lint passed | `claude` (trailer and branch) |
| `codex/` branch only; a change that breaks tests | `failure` | `codex` (head branch) |
| `copilot/` branch only; an edit to `package.json` | `neutral`: the whole suite is needed, so your full test job decides | `copilot` (head branch) |

These were three hand-made cases on a small repository, so they show the wiring works. They are not a measurement of
how often DiffCI is right.

The check is `neutral` whenever DiffCI can't narrow or verify the change, and GitHub counts a neutral required check
as passing, so DiffCI never blocks a merge on its own uncertainty. Keep your full test job required.

## Direct pushes to main

Not every change goes through a pull request. An agent or a person with push rights can push straight to `main`, and
then there is no pull request to gate. DiffCI still covers that push at three points:

1. **Before it leaves the machine.** `diffci init` installs a pre-push hook (on by default) that runs `diffci verify`
   on the commits being pushed and stops the push when a test they affect fails. This is the only point where a
   direct push can still be stopped. A push where DiffCI cannot verify (not installed, timed out) goes through unless
   `DIFFCI_HOOK_STRICT=1` is set.
2. **On the pushed commit.** With `push: branches: [main]` in the job above, the same job runs on the push and posts
   the **DiffCI merge gate** check on the pushed commit, so it shows next to the commit in GitHub. The check compares
   the push with the commit `main` pointed at before it, so a push of several commits is checked as a whole. A failure
   says the push is already on `main` and needs a fix or a revert. Each push gets its own run; only pull request runs
   cancel older ones. `init --merge-gate-workflow` adds the push trigger for the branch `origin/HEAD` names.
3. **Without a workflow file.** The [DiffCI GitHub App](https://github.com/apps/diffci) posts its neutral "DiffCI
   change impact" check on pushes to the default branch as well as on pull requests.

A force push leaves the old tip of `main` on no branch, so even a full checkout doesn't have it. From v0.3.102 DiffCI
fetches that commit by its SHA, adding it to the object store without moving any ref, and checks the whole rewritten
push. If the fetch fails, it checks only the last commit and labels the range `head-parent`.

To stop direct pushes altogether, add a ruleset on `main` that requires a pull request and the **DiffCI merge gate**
check. That is a GitHub setting, not a DiffCI one.

## When the agent opens the pull request with the built-in token

GitHub holds some workflow runs for pull requests opened by bots. In a test on a public repository, a pull request
that a workflow opened with the built-in `GITHUB_TOKEN` made the `DiffCI` and `Tests` runs appear, but both stopped
at `action_required` (waiting for a maintainer to approve them), so no merge gate check appeared and a required check
blocked the merge. Approving the run made it complete normally. The repository's approval policy was
"first-time contributors". If your agent opens pull requests this way, either have someone approve each run, or have
the agent open them with its own app or a dedicated token. The same hold was seen on a private repository: pull
requests opened by a bot with the built-in token, days earlier, were still waiting at `action_required` for every
workflow, with no checks posted. A pull request opened as the agent's own app or with a dedicated token was not tested.

## Security

The job runs your repository's own test and check commands, so treat it as you would any job that runs pull request
code.

- Pin every `uses:` to a full commit SHA with the version in a comment on the same line, and let Dependabot or
  Renovate update it.
- Give each job only the permissions it needs. This one needs `contents: read`, `checks: write` and
  `pull-requests: write`.
- Don't switch to `pull_request_target` to give the job secrets on pull requests from forks. Forks get a read-only
  token on `pull_request`, so DiffCI warns instead of commenting. That is the safe outcome.
- Keep the agent and DiffCI in different jobs. A reused self-hosted runner can keep changes that a job made.
- Treat pull request titles, bodies and commit messages as untrusted text. Don't put them into a prompt or a shell
  command unescaped.

## What has and hasn't been tested

The job above was run on a public test repository with simulated agent pull requests (branch name and commit
trailer), on DiffCI 0.3.100. It has not been run behind the agents' own GitHub Actions. Setting an agent to call
DiffCI from inside its own run is described in [Install DiffCI in coding agents](agent-installation.md), and the
same caveat applies: that path depends on the agent following its instructions and on its sandbox allowing the
command.
