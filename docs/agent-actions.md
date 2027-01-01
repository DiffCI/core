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
      - uses: DiffCI/core@1472c1b178770b242290be12dd433a40738728ca # v0.3.109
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

## With the Claude Code Action

Comment `@claude <task>` on an issue, and Claude makes the change, checks it with DiffCI, and opens a pull request. The DiffCI job above then checks that pull request separately.

1. Install the [Claude GitHub App](https://github.com/apps/claude) on the repository.
2. Add one repository secret: `ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` to use a Claude subscription.
3. Run `npx @diffci.com/diffci@latest init --install --merge-gate-workflow` and commit the files it writes. They include the instructions, the stop hook and the DiffCI job.
4. Add `.github/workflows/claude.yml`:

```yaml
name: Claude
on:
  issue_comment:
    types: [created]
  issues:
    types: [opened]
jobs:
  claude:
    if: contains(github.event.comment.body || github.event.issue.body, '@claude')
    runs-on: ubuntu-24.04
    permissions:
      contents: write
      pull-requests: write
      issues: write
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 22
      # Claude and DiffCI run your repository's own tests, so install dependencies first.
      - run: npm ci
      - uses: anthropics/claude-code-action@bbf0250c9672175517039bce8e01e0ec1dfc7b23 # v1.0.298
        with:
          # Set one of these two secrets; the other stays empty.
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          claude_args: |
            --allowedTools "Edit,Read,Write,Bash(npm test:*),Bash(npm run diffci:verify:*),Bash(npm run diffci:verify:staged:*),Bash(gh pr create:*)"
```

With DiffCI older than 0.3.108, pin the Action by tag (`@v1.0.298`) instead: those versions can't look up this commit, so the pre-push hook would block the push.

Ask for the pull request in the task, for example "then open a pull request yourself with `gh pr create`". By default the Action pushes a branch and leaves a link for you to open it.

What happened in our tests, on [a small public repository](https://github.com/adityankale190895/diffci-agent-gate-test) on 2026-12-29:

| Question | Result |
|---|---|
| Was the pull request held for approval? | No. The Claude app opened it, and the DiffCI job started without approval |
| Which agent did the check name? | `claude` (trailer and branch) |
| Did Claude run DiffCI without the task asking? | Yes, on the staged change before committing, in all three ordinary tasks. The instructions `init` writes ask for it |
| Did the stop hook work? | Yes. When Claude tried to finish with an uncommitted change that broke a test, the hook named the test and sent it back, three times at most |
| Did the MCP server load? | It connected. Claude used the command line instead |

The stop hook checks uncommitted changes only. When Claude has already committed its work, the hook has nothing to check, and the DiffCI job on the pull request is what catches a failure.

Use DiffCI 0.3.107 or later. In earlier versions `verify --staged` could block a correct change on Linux when `.gitignore` said `node_modules/`; our first test run stopped there without opening a pull request.

Tested with Claude Code Action v1.0.298, Claude Code 2.1.345, Claude Sonnet 5.5 and DiffCI 0.3.107 (the stop hook and MCP server on 0.3.106). On 2027-01-01 we ran one more task with the commit pin above and DiffCI 0.3.109: Claude ran DiffCI before committing, and the check passed on [its pull request](https://github.com/adityankale190895/diffci-agent-gate-test/pull/8). It opened that pull request only after a second comment asked it to use `gh pr create`. These runs show that the setup works, not how often Claude calls DiffCI or how often DiffCI is right.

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
workflow, with no checks posted. A pull request opened by the Claude GitHub App on a public repository with the same approval policy was not held
([test](#with-the-claude-code-action)). Other agents' apps, a dedicated token, and an app on a private repository
were not tested.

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

The job was first run on a public test repository with simulated agent pull requests (branch name and commit
trailer), on DiffCI 0.3.100. It has since been run behind the [Claude Code Action](#with-the-claude-code-action). It
has not been run behind the Codex or Gemini CLI Actions
([#502](https://github.com/DiffCI/core/issues/502)). Setting an agent to call DiffCI from inside its own run is
described in [Install DiffCI in coding agents](agent-installation.md). That path depends on the agent following its
instructions and on its sandbox allowing the command.
