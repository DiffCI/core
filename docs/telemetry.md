# Usage counting

The `diffci` CLI (`@diffci.com/diffci`) counts its runs so the project can see how many repositories
use DiffCI. It is on by default. The Core engine on its own (`node dist/cli.js plan`, `@diffci.com/core`)
sends nothing.

## What is sent

One small HTTPS request to `https://app.diffci.com/v1/usage-events` after each `plan`, `check`,
`observe`, `verify` and `gate` run (including runs from the GitHub Action, the GitLab component, the Azure DevOps task and the MCP
server), after each `init` (CLI 0.3.108+), and one when an agent client starts and initializes the local MCP server (CLI 0.3.65+). From CLI 0.3.108 each
MCP server process also sends one the first time the client lists the tools and one the first time it calls a tool. It contains:

| Field | Example | Notes |
| --- | --- | --- |
| `command` | `plan` | `plan`, `check`, `observe`, `verify`, `gate`, `init`, or `mcp` for the local MCP server |
| `outcome` | `selective` | for example `selective`, `full`, `passed`, `failed`, `observed`, `error`; `completed` or `error` for `init`; for `mcp`, `started`, `listed` (the client asked for the tool list) or `called` (it called a tool), at most once each per server process. Which tool, its arguments and its result are never sent |
| `version` | `0.3.30` | CLI version |
| `surface` | `github-action` | `cli`, `local-mcp`, `github-action`, `gitlab-component`, `azure-devops-task`, `circleci-orb` or `bitbucket-pipe` |
| `ci` | `true` | whether the run happened in CI |
| `activity` | `external` | `internal` when labelled with `--internal-usage` or `DIFFCI_USAGE_INTERNAL=1` |
| `installation_id` | random UUID | CLI 0.3.81+: created on the first counted run outside CI and saved in `~/.diffci/telemetry.json`, then sent with every run from that home directory, so the project can tell a returning installation from a new one. It is random and names no person or machine. CI runs do not create one (their home directory is usually fresh), but send one saved earlier with `diffci telemetry --mode repo`. `count-only` deletes it. Before 0.3.81 it was sent only after `diffci telemetry --mode repo` |
| `repository` | `github.com/acme/widgets` | host/owner/repo, from `GITHUB_REPOSITORY`, GitLab CI variables or the `origin` remote, with credentials removed |
| `mode` | `selective` | `selective` or `full`: whether the run chose a subset of the tests; sent only when tests were found |
| `tests_selected` | `3` | number of test files the run chose (0 when the change needed none) |
| `tests_total` | `40` | number of test files the full test command runs |
| `baseline_tests_selected` | `12` | `observe` and `check` only: number of test files a simple path-rule CI would have run, the comparator DiffCI's savings are measured against |
| `failed_before` | `2` | local `verify` only, outside CI: how many earlier `verify` runs on the same base commit failed since it last passed (within a day), read from the outcome log in `.git/diffci/`; sent on a failed run, and on a passed run that followed failures |
| `client` | `claude-code` | `mcp`: the agent application's self-reported MCP client name (`clientInfo.name`), lower-cased and at most 48 characters. `verify`: the fixed agent name (`claude`, `codex`, `cursor` or `copilot`) when its `agent-stop` hook ran it. It names the application, not a person or machine. |
| `client_version` | `2.1.4` | `mcp` only (CLI 0.3.108+): the version the agent application reports for itself (`clientInfo.version`), sent only when it looks like a version number, at most 32 characters |
| `fix_seconds` | `420` | local `verify` only, on a pass that followed failures: seconds from the first of those failures to the pass (at most one day) |
| `block_reason` | `snapshot_changed` | blocked `verify` only (CLI 0.3.76+): why it could not give a verdict, as one fixed category: `snapshot_changed` (HEAD or files changed during the run), `snapshot_unreadable`, `path_capture` (a `--paths` entry git could not read), `omitted_deletion`, `dirty_checkout`, `tests_not_run`, `out_of_time`, `no_command`, `analysis`, and from CLI 0.3.81 `no_commit` (the checked-out branch has no commit yet), `not_a_repository`, `merge_conflict` (unresolved merge entries in the index), `dependency_mismatch` (a lockfile in the verified files differs from the installed one), `worktree` (the temporary worktree could not be made) and `repository` (Git could not read the repository); `other` is a message not yet mapped; the reason text itself names files and stays in the local outcome log |

The MCP server counts its own in-process `diffci_select_tests` and `diffci_explain_selection` plans as `plan` runs (surface
`local-mcp`, CLI 0.3.65+); its other tools start the CLI, which counts them as before.

The `listed` and `called` events are kept apart from run counts. They tell a tool directory that only starts the server
from an agent that uses it.

The test fields are counts only (added in CLI 0.3.61); they let the project see whether DiffCI would have
saved work in a repository that only runs `observe`. The streak fields are counts only too (added in CLI 0.3.62): a failed
`verify` followed by a passing one on the same base is a broken change fixed before push, and these two
numbers let the project count those without sending the base commit or anything that identifies the change. It never contains source code, file paths, commit SHAs,
branch names, test names, reports, IP-based
location, user names, email addresses or machine details. The request has a 3-second timeout, and a
failed or blocked request never changes the outcome or exit code of a run.

The first run on a machine prints a one-line notice to stderr, and so does the run that first creates the
installation ID on a machine that saw the earlier notice. In CI, where the home directory is usually fresh,
the notice appears on each run.

## Choices

- **Count without the repository name or installation ID:** `diffci telemetry --mode count-only`. This also
  deletes the local installation ID. `diffci telemetry --mode repo` restores the default.
- **Stop counting entirely:** set `DO_NOT_TRACK=1` (or `DIFFCI_NO_SEND=1`, or `DIFFCI_SHARE_USAGE=0`) in
  the environment. Air-gapped and policy-restricted environments should set one of these.
- `--no-send` stops report uploads to DiffCI Cloud only; it does not stop the count.
- Runs under Node's test runner (`NODE_TEST_CONTEXT` set, as in DiffCI's own test suite and the CLIs it starts)
  are never counted.

Earlier saved choices carry over: `off` and `anonymous` become `count-only` (they never shared a name),
and `installations` becomes `repo`.

## Checking whether runs are counted

`diffci telemetry` with no options shows what actually happens on this machine (CLI 0.3.88+):

- **Counting off:** it names the environment setting that stops it (for example `DO_NOT_TRACK is set`) and
  says no runs are counted or sent. The saved choice is shown too, for when counting is on again.
- **Counting on:** the saved choice, plus the result of the last send: delivered, or failed with the reason
  (timed out, an HTTP status from app.diffci.com, or a network error code such as `ENOTFOUND`). A machine
  that reaches the internet only through a proxy usually fails here: Node's `fetch` ignores `HTTP(S)_PROXY`
  unless `NODE_USE_ENV_PROXY=1` is set on a Node version that supports it.

The last send is saved as `lastSend` (time, status, HTTP status or error code) in `~/.diffci/telemetry.json`.
It stays on the machine and is never sent.

## Update check and prompts

These send nothing to DiffCI and are separate from usage counting.

- **Newer version notice:** interactive `plan`, `check`, `observe` and `verify` runs look up the latest
  `@diffci.com/diffci` version at most once a day per machine. The lookup is one anonymous `GET` of
  `https://registry.npmjs.org/@diffci.com%2Fdiffci/latest` with a 1.5-second timeout: no repository name,
  installation ID or other data goes with it. When the running version is older, one stderr line names the newer
  version and the upgrade command (`npx @diffci.com/diffci@latest <command>` or `npm i -g @diffci.com/diffci@latest`).
  The check time and the latest version are saved in `~/.diffci/update-check.json`, next to `telemetry.json`. A failed
  or slow lookup prints nothing and never changes a run's outcome; it waits a day before trying again.
- **Parse cache:** outside CI, runs that analyse a repository keep each file's parsed imports (module names, path-like
  strings and exported names, not the source) in `~/.diffci/cache`, so unchanged files are not parsed again. It stays on
  the machine, is not used for a repository under the system temporary directory, and a file not written for 30 days is
  removed. `DIFFCI_PARSE_CACHE=0` turns it off; deleting the folder is always safe.
- **Feedback links:** interactive `check` and `observe` runs print feedback links to stderr at most weekly, and the
  first passing interactive `verify` prints one star link, once.
- **FULL result:** when a `plan`, `check` or `observe` runs the full suite, it prints at most weekly
  where to report a layout DiffCI should have narrowed (a GitHub issue or the Discord). This one also appears when
  stderr is not a terminal, such as an AI agent's shell tool or a script, as a single plain line with the issue link
  and email, so agent-run trials have somewhere to report too.
- Both weekly prompts also name aditya@diffci.com for product improvements.

None of these appear in CI, MCP runs, under Node's test runner, or with `--json` or `--quiet`. `DIFFCI_NO_FEEDBACK_PROMPT=1` hides them all;
`DO_NOT_TRACK=1` and `DIFFCI_NO_SEND=1` also stop the version lookup.

## How the data is used

Counts and repository names are stored by DiffCI to measure adoption: how many repositories use
DiffCI, through which surface, how often plans are selective and how many tests they would skip. They are not sold or shared. To
have a repository's records deleted, open an issue at https://github.com/DiffCI/core/issues.
