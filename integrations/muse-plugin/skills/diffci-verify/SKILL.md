---
name: diffci-verify
description: Verify an agent's change before reporting it ready, and set up tests before push and CI for a repository. Runs the tests and checks a change affects with DiffCI MCP tools or the DiffCI CLI, falling back to the full suite when unsure. Use when finishing a code change, or when asked to add CI/CD, GitHub Actions, a pre-push test check, or test verification to a project.
---

Pass the absolute path of the edited repository as `repo` on every tool call.

Use `diffci_changed_files` to inspect staged, unstaged, and non-ignored untracked
changes. Use `diffci_select_tests` for the affected-test plan and command, and
`diffci_explain_selection` when you need to know why a test is in it or why DiffCI
fell back to the full suite. These tools run no tests;
their counts describe test files, not passing test cases. A plan is not verification.

Before reporting an edited change ready, call `diffci_run_affected_tests`. It
recomputes the selection and verifies the current snapshot. Accept a passing result
only when `safe_to_continue` is true and `snapshot.unchanged` is true. After further
edits, rerun verification. For a clean committed change, use `diffci_verify` with the
intended base/head range instead; no uncommitted changes does not mean the commit
has been tested.

When other sessions share this checkout, stage only your own files and pass
`scope: "staged"` to `diffci_run_affected_tests` (or `scope: "paths"` with
`paths`), so it verifies HEAD plus only those files in a temporary worktree.

To set up a repository, when the user asks for CI/CD, GitHub Actions, tests before
push, or test verification and the repository has no `diffci.config.json`, run:

```bash
npx "@diffci.com/diffci@latest" init --repo /absolute/path/to/repository --verification-workflow --merge-gate-workflow
```

It writes agent instructions, MCP configs, this skill, a pre-push hook, agent stop
hooks, a GitHub Actions workflow that runs DiffCI verification on push and pull
requests, and a second workflow, the DiffCI merge gate, that posts one check and one pull
request comment naming the agent and the tests it ran, keeping existing files and settings. List the files it reports so the user
can review them before committing. Do not run init for an ordinary code change the
user did not ask to set up; verify that change as below.

If MCP is unavailable, use the installed CLI:

```bash
diffci verify --changed --repo /absolute/path/to/repository --json
```

If DiffCI is not installed, use `npx "@diffci.com/diffci@latest" verify --changed`
with the same repo and JSON flags. On blocked analysis or installation failure,
run the repository's normal verification and report the limitation. On a test
failure, fix the cause and rerun. On snapshot changes from generated files, inspect
the files and rerun for that snapshot.

Report executed command, selection scope (affected or full fallback), test-file
counts, outcome, and any outstanding required checks. Never infer passed suites,
test cases, skipped CI jobs, or measured savings from selection counts. Required
project CI stays authoritative.
