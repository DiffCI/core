# DiffCI coding-agent plugin

This public package makes DiffCI available to Codex, Claude Code, Cursor, and
other Agent Plugin-compatible clients. It launches the published DiffCI CLI as
a local stdio MCP server, so the agent can inspect the checkout selected by the
client and run conservative affected-test or full-fallback verification.

The package intentionally contains only public plugin metadata, skills, and a
pinned launcher. The CLI itself is installed from npm at the exact version in
`mcp.json`. The launcher handles the Windows `npx.cmd` shim as well as POSIX
shells, so it can be started directly by native MCP hosts.

## Usage

Once the plugin is installed, the `diffci-verify` skill loads when the agent
finishes a code change or when you ask it to set up CI. Example prompts:

- "Verify my changes with DiffCI before I push."
- "Set up tests before push and CI for this project." The agent runs
  `diffci init --verification-workflow`, which adds agent instructions, a
  pre-push hook, agent stop hooks, and a GitHub Actions workflow, then lists
  the files for you to review.
- "Which tests does this change affect, and why?"

The agent works out which test files a change affects and runs only those,
or the full suite when the evidence is incomplete. It then reports the
outcome and the exact command it ran. Below is a real run on a two-test
sample project after an edit to `src/cart.js`:

![DiffCI verifying a change: 1 changed file, 1 of 2 test files selected by dependency impact, passed](assets/verify-run.svg)

A passing result counts only when `safe_to_continue` is true and the
snapshot is unchanged. Your project's required CI stays authoritative.

## Verify on every turn: run `diffci init` once per repository

The plugin gives the agent DiffCI's MCP tools and skill, but it does not
install the hook that verifies when the agent ends a turn. A plugin hook would
run your tests in every repository the agent opens, including ones that never
chose DiffCI. With the plugin alone, the agent verifies when the skill or you
ask it to, and nothing stops it from reporting done without verifying.

To make verification run whenever the agent finishes a turn, run this once in
each repository you want it in:

```bash
npx "@diffci.com/diffci@latest" init --repo /absolute/path/to/repository
```

It adds `diffci agent-stop` hooks for Claude Code, Codex, Cursor and GitHub
Copilot, plus agent instructions and a pre-push hook (`--no-hook` leaves the
pre-push hook out, `--no-agent-hooks` the stop hooks), keeping existing
settings. Commit the files it lists so everyone working in the repository gets
them. `DIFFCI_AGENT_HOOK=0` turns the stop hook off. See the
[installation guide](../../docs/agent-installation.md) for what each hook does.

## Install from this marketplace

Codex:

```bash
codex plugin marketplace add DiffCI/core
codex plugin add diffci@diffci-local
```

Claude Code:

```bash
claude plugin marketplace add DiffCI/core
claude plugin install diffci@diffci-marketplace
```

Cursor uses the repository-root `.cursor-plugin/marketplace.json` for public
Marketplace review. Before that listing is approved, add the local server in
[`mcp.json`](mcp.json) to the repository you want to verify.

Grok Build can reuse the Claude Code marketplace and supports this same local
MCP launcher. Meta Muse Code uses the separate native
[`integrations/muse-plugin`](../muse-plugin) package so its local MCP server
can be reviewed and enabled. See the [cross-agent installation guide](../../docs/agent-installation.md)
for Grok, Muse, Cursor, and generic MCP-host setup. The hosted endpoint at
https://diffci.com/mcp/v1 is read-only; use this local launcher whenever an
agent must inspect a checkout or execute tests.

The hosted DiffCI MCP endpoint is intentionally read-only. Use this local
plugin whenever a coding agent must inspect a checkout or execute tests.

## Update

Each plugin release pins one CLI version, and an installed plugin may not
update on its own. To move to the latest release in Claude Code:

```bash
claude plugin marketplace update diffci-marketplace
claude plugin update diffci@diffci-marketplace
```

Then restart Claude Code or start a new session.

Update if the DiffCI MCP server fails to connect. Plugin versions 0.3.11 to
0.3.53 shipped a launcher that cannot start on any platform; 0.3.54 fixed it.
Check your installed version with `claude plugin list`.
