import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readJson(relativePath) {
  return JSON.parse(readFileSync(resolve(root, relativePath), "utf8"));
}

function readText(relativePath) {
  return readFileSync(resolve(root, relativePath), "utf8");
}

function normalizedText(relativePath) {
  return readText(relativePath).replaceAll("\r\n", "\n");
}

const cli = readJson("packages/diffci-cli/package.json");
const version = cli.version;
assert(typeof version === "string" && version.length > 0, "CLI package must declare a version.");

const cliLock = readJson("packages/diffci-cli/package-lock.json");
assert(cliLock.version === version && cliLock.packages?.[""]?.version === version, "CLI package lockfile must match the package version.");

const server = readJson("server.json");
assert(server.version === version, "MCP Registry version must match the CLI package version.");
assert(server.packages?.some((entry) => entry.identifier === "@diffci.com/diffci" && entry.version === version), "MCP Registry package entry must match the CLI package version.");

const portable = readJson("integrations/agent-plugin/plugin.json");
const claude = readJson("integrations/agent-plugin/.claude-plugin/plugin.json");
const cursor = readJson("integrations/agent-plugin/.cursor-plugin/plugin.json");
const codex = readJson("integrations/agent-plugin/.codex-plugin/plugin.json");
for (const [name, manifest] of Object.entries({ portable, claude, cursor, codex })) {
  assert(manifest.version === version, `${name} plugin version must match the CLI package version.`);
}

const agentMcp = readText("integrations/agent-plugin/mcp.json");
const codexMcp = readText("integrations/agent-plugin/codex.mcp.json");
const claudeLauncher = readText("integrations/agent-plugin/scripts/launch-diffci-mcp.cjs");
for (const [name, launcher] of Object.entries({ agentMcp, codexMcp, claudeLauncher })) {
  assert(launcher.includes(`@diffci.com/diffci@${version}`), `${name} must pin the CLI package version.`);
}

const action = readText("action.yml");
assert(action.includes(`default: "${version}"`), "GitHub Action must default to the CLI package version.");
assert(action.includes("DIFFCI_CLI_VERSION: ${{ inputs.cli-version }}"), "GitHub Action must pass its version through an environment variable.");
assert(action.includes('"@diffci.com/diffci@$DIFFCI_CLI_VERSION"'), "GitHub Action must use the validated CLI version.");

const gitlabComponent = readText("integrations/gitlab/templates/observe/template.yml");
assert(gitlabComponent.includes(`default: "${version}"`), "GitLab component must default to the CLI package version.");
assert(gitlabComponent.includes('"@diffci.com/diffci@$DIFFCI_CLI_VERSION"'), "GitLab component must use the validated CLI version.");
// CircleCI orb (2026-12-22): every pin in the orb and its README is the CLI version.
for (const relativePath of ["integrations/circleci/orb.yml", "integrations/circleci/README.md"]) {
  const pins = [...readText(relativePath).matchAll(/(?:diffci\/diffci@|cli-version` \| `|default: ")(\d+\.\d+\.\d+)/g)].map((match) => match[1]);
  assert(pins.length > 0 && pins.every((pin) => pin === version), `${relativePath} must pin the CLI package version everywhere (found ${[...new Set(pins)].join(", ") || "none"}).`);
}
assert(readText("integrations/circleci/orb.yml").includes('--package "@diffci.com/diffci@$DIFFCI_CLI_VERSION"'), "CircleCI orb must use the validated CLI version.");
// Bitbucket pipe (2026-12-23): the pipe, its image and the CLI in it share one version.
for (const relativePath of ["integrations/bitbucket/pipe.yml", "integrations/bitbucket/Dockerfile", "integrations/bitbucket/README.md"]) {
  const pins = [...readText(relativePath).matchAll(/(?:diffci\/diffci:|bitbucket-pipe:|DIFFCI_CLI_VERSION=)(\d+\.\d+\.\d+)/g)].map((match) => match[1]);
  assert(pins.length > 0 && pins.every((pin) => pin === version), `${relativePath} must pin the CLI package version everywhere (found ${[...new Set(pins)].join(", ") || "none"}).`);
}
const checkPlanExample = readText("examples/github-actions-check-plan.yml");
assert(checkPlanExample.includes(`DIFFCI_CLI_VERSION: "${version}"`), "check-plan example must pin the CLI package version.");
assert(checkPlanExample.includes('"@diffci.com/diffci@$DIFFCI_CLI_VERSION"'), "check-plan example must install the pinned CLI version.");
const stepPlanExample = readText("examples/github-actions-step-plan.yml");
assert(stepPlanExample.includes(`DIFFCI_CLI_VERSION: "${version}"`), "step-plan example must pin the CLI package version.");
assert([...stepPlanExample.matchAll(/DIFFCI_CLI_VERSION: "([^"]+)"/g)].every((match) => match[1] === version), "step-plan example: every job (plan and report) must pin the CLI package version.");
assert(gitlabComponent.includes("--no-send"), "GitLab component must not send reports while Cloud is GitHub-only.");
assert(readText("integrations/gitlab/README.md").includes(`observe@${version}`), "GitLab component README must show the CLI package version.");

const claudeMcp = readJson("integrations/agent-plugin/.mcp.json");
assert(JSON.stringify(claudeMcp.mcpServers?.diffci) === JSON.stringify({ command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/launch-diffci-mcp.cjs"] }), "Claude Code's .mcp.json must run the packaged launcher file.");
assert(codex.mcpServers === "./codex.mcp.json", "Codex plugin manifest must use codex.mcp.json.");

const codexMarketplace = readJson(".agents/plugins/marketplace.json");
const codexCatalogEntry = codexMarketplace.plugins?.find((entry) => entry.name === "diffci");
assert(codexCatalogEntry?.source?.source === "local" && codexCatalogEntry.source.path === "./integrations/agent-plugin", "Codex marketplace must install the release-tracked agent plugin.");

const claudeMarketplace = readJson(".claude-plugin/marketplace.json");
const claudeCatalogEntry = claudeMarketplace.plugins?.find((entry) => entry.name === "diffci");
assert(claudeCatalogEntry?.source === "./integrations/agent-plugin", "Claude marketplace must install the release-tracked agent plugin.");

const cursorMarketplace = readJson(".cursor-plugin/marketplace.json");
const cursorCatalogEntry = cursorMarketplace.plugins?.find((entry) => entry.name === "diffci");
assert(cursorCatalogEntry?.source === "integrations/agent-plugin", "Cursor marketplace must install the release-tracked agent plugin.");

const muse = readJson("integrations/muse-plugin/.muse-plugin/plugin.json");
assert(muse.schemaVersion === 1, "Muse manifest must use schemaVersion 1.");
assert(muse.name === "diffci" && muse.version === version, "Muse manifest must track the CLI package version.");
assert(muse.compat?.manifestDir === ".muse-plugin", "Muse manifest must name its own manifest directory.");
assert(muse.capabilities?.mcpServers?.length === 1, "Muse manifest must declare one local MCP server.");
assert(muse.capabilities.mcpServers[0]?.id === "diffci", "Muse MCP server id must be diffci.");
assert(JSON.stringify(muse.capabilities.mcpServers[0]?.command) === JSON.stringify(["node", "scripts/launch-diffci-mcp.cjs"]), "Muse MCP server must use the packaged launcher.");
assert(readText("integrations/muse-plugin/scripts/launch-diffci-mcp.cjs").includes(`@diffci.com/diffci@${version}`), "Muse launcher must pin the CLI package version.");
assert(normalizedText("integrations/muse-plugin/scripts/launch-diffci-mcp.cjs") === normalizedText("integrations/agent-plugin/scripts/launch-diffci-mcp.cjs"), "Muse and Claude Code launchers must stay identical apart from checkout line endings.");
assert(normalizedText("integrations/muse-plugin/skills/diffci-verify/SKILL.md") === normalizedText("integrations/agent-plugin/skills/diffci-verify/SKILL.md"), "Muse and portable plugin skills must stay identical apart from checkout line endings.");

const marketplace = readJson("marketplace.json");
const museCatalogEntry = marketplace.plugins?.find((entry) => entry.name === "diffci");
assert(marketplace.schemaVersion === 1 && marketplace.source === "local", "Muse marketplace must use the native catalog format.");
assert(museCatalogEntry?.version === version, "Muse marketplace version must match the CLI package version.");
assert(museCatalogEntry?.install?.transport === "local-path" && museCatalogEntry.install.source === "integrations/muse-plugin", "Muse marketplace must install the native package.");
assert(/^sha256:[a-f0-9]{64}$/.test(museCatalogEntry?.integrity?.digest ?? ""), "Muse marketplace must carry a package SHA-256 digest.");

// Azure DevOps extension (2026-11-17): the extension version is the CLI version, the task version is
// 1.<CLI minor>.<CLI patch>, and the task's default CLI is the same release.
const azureExtension = readJson("integrations/azure-devops/vss-extension.json");
const azureTask = readJson("integrations/azure-devops/DiffCIObserve/task.json");
const [, cliMinor, cliPatch] = version.split(/[.+-]/).map(Number);
assert(azureExtension.version === version, "Azure DevOps extension version must match the CLI package version.");
assert(azureTask.version?.Major === 1 && azureTask.version?.Minor === cliMinor && azureTask.version?.Patch === cliPatch, `Azure DevOps task version must be 1.${cliMinor}.${cliPatch}.`);
assert(readText("integrations/azure-devops/DiffCIObserve/index.js").includes(`const DEFAULT_CLI_VERSION = "${version}";`), "Azure DevOps task must default to the CLI package version.");
assert(azureTask.execution?.Node24 && azureTask.execution?.Node20_1 && !azureTask.restrictions, "Azure DevOps task must declare the Node24 and Node20_1 handlers and no restrictions.");

const installationGuide = readText("docs/agent-installation.md");
assert(installationGuide.includes(`@diffci.com/diffci@${version}`), "Agent installation guide must pin the CLI package version.");
const stalePins = [...installationGuide.matchAll(/@diffci\.com\/diffci@(\d+\.\d+\.\d+)/g)].map((match) => match[1]).filter((pinned) => pinned !== version);
assert(stalePins.length === 0, `Agent installation guide pins other CLI versions: ${[...new Set(stalePins)].join(", ")}.`);

for (const relativePath of [
  "docs/agent-installation.md",
  "integrations/muse-plugin/.muse-plugin/plugin.json",
  "integrations/muse-plugin/scripts/launch-diffci-mcp.cjs",
  "integrations/agent-plugin/scripts/launch-diffci-mcp.cjs",
  "integrations/muse-plugin/skills/diffci-verify/SKILL.md",
]) {
  assert(existsSync(resolve(root, relativePath)), `Missing cross-agent distribution file: ${relativePath}`);
}

console.log(`Agent packaging passed: DiffCI ${version} metadata and launchers are aligned.`);
