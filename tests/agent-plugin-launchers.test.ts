// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext, Script } from "node:vm";

import { mcpServerEntry } from "../packages/diffci-cli/src/client/agent-setup.js";

type McpConfig = { mcpServers: Record<string, { command: string; args: string[] }> };

/** The `node -e` script an agent plugin's MCP configuration starts. */
function launcher(relativePath: string): string {
  const config = JSON.parse(readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8")) as McpConfig;
  const server = config.mcpServers.diffci!;
  assert.equal(server.command, "node", `${relativePath} starts the server with node`);
  const index = server.args.indexOf("-e");
  assert.ok(index >= 0 && typeof server.args[index + 1] === "string", `${relativePath} passes a script to node -e`);
  return server.args[index + 1]!;
}

// .mcp.json lost the non-Windows branch of its ternary in a version bump and stopped compiling (#166).
for (const path of ["integrations/agent-plugin/mcp.json", "integrations/agent-plugin/codex.mcp.json"]) {
  test(`${path}: the MCP launcher is valid JavaScript`, () => {
    assert.doesNotThrow(() => new Script(launcher(path), { filename: path }));
  });
}

test("the Codex (codex.mcp.json) and Cursor (mcp.json) launchers run the same script", () => {
  assert.equal(launcher("integrations/agent-plugin/codex.mcp.json"), launcher("integrations/agent-plugin/mcp.json"));
});

for (const path of ["integrations/muse-plugin/scripts/launch-diffci-mcp.cjs", "integrations/agent-plugin/scripts/launch-diffci-mcp.cjs"]) {
  test(`${path}: the launcher file is valid JavaScript`, () => {
    assert.doesNotThrow(() => new Script(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"), { filename: path }));
  });
}

// Anthropic's plugin directory wants a local MCP server to run a file directly, not inline code or a shell.
test("Claude Code's .mcp.json runs the packaged launcher file with node", () => {
  const config = JSON.parse(readFileSync(new URL("../integrations/agent-plugin/.mcp.json", import.meta.url), "utf8")) as McpConfig;
  assert.deepEqual(config.mcpServers.diffci, { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/launch-diffci-mcp.cjs"] });
  const file = readFileSync(new URL("../integrations/agent-plugin/scripts/launch-diffci-mcp.cjs", import.meta.url), "utf8");
  assert.equal(/@diffci\.com\/diffci@([^"]+)"/.exec(file)?.[1], /@diffci\.com\/diffci@([^']+)'/.exec(launcher("integrations/agent-plugin/codex.mcp.json"))?.[1]);
});

// npx contacts the registry on every start and hangs on a bad connection, so the launcher asks an offline npx
// where the pinned version is. Only that exact version may be started without the network.
test("the Claude Code launcher finds the pinned version on PATH and ignores any other", () => {
  const file = fileURLToPath(new URL("../integrations/agent-plugin/scripts/launch-diffci-mcp.cjs", import.meta.url));
  const pinned = /@diffci\.com\/diffci@([^"]+)"/.exec(readFileSync(file, "utf8"))![1]!;
  const directory = mkdtempSync(join(tmpdir(), "diffci-launcher-"));
  try {
    const install = (name: string, version: string) => {
      const root = join(directory, name, "node_modules", "@diffci.com", "diffci");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "package.json"), JSON.stringify({ version, bin: { "diffci-mcp": "mcp.js" } }));
      writeFileSync(join(root, "mcp.js"), "");
      return { bin: join(directory, name, "node_modules", ".bin"), server: join(root, "mcp.js") };
    };
    const old = install("old", "0.0.1");
    const current = install("current", pinned);
    const find = (...path: string[]) =>
      spawnSync(process.execPath, [file, "--print-server"], { encoding: "utf8", env: { PATH: path.join(delimiter) } });
    const found = find(old.bin, current.bin);
    assert.equal(found.status, 0, found.stderr);
    assert.deepEqual(JSON.parse(found.stdout), { server: current.server });
    const missing = find(old.bin);
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, "");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// The Codex, Cursor and `diffci init` launcher does the same from one inline script. npm and the started server are
// stubbed: the test sees which command the script runs, on both layouts Node's installers use.
test("the inline launcher starts the installed pinned version directly and uses the network only without it", () => {
  const script = launcher("integrations/agent-plugin/codex.mcp.json");
  const pinned = /@diffci\.com\/diffci@([^']+)'/.exec(script)![1]!;
  assert.doesNotMatch(script, /["`$%\\]/, "a shell or an agent's variable expansion could change it");
  const directory = mkdtempSync(join(tmpdir(), "diffci-inline-launcher-"));
  const realRequire = createRequire(import.meta.url);
  try {
    const install = (name: string, version: string) => {
      const modules = join(directory, name, "node_modules");
      mkdirSync(join(modules, "@diffci.com", "diffci"), { recursive: true });
      writeFileSync(join(modules, "@diffci.com", "diffci", "package.json"), JSON.stringify({ version, bin: { "diffci-mcp": "mcp.js" } }));
      writeFileSync(join(modules, "@diffci.com", "diffci", "mcp.js"), "");
      return { bin: join(modules, ".bin"), server: join(modules, "@diffci.com", "diffci", "mcp.js") };
    };
    const run = (execPath: string, path: string[] | undefined, platform = "linux") => {
      const started: string[][] = [];
      const lookups: string[][] = [];
      runInNewContext(script, {
        console,
        process: { execPath, platform, env: {}, exit: () => undefined },
        require: (id: string) => id !== "node:child_process" ? realRequire(id) as unknown : {
          spawnSync: (command: string, args: string[]) => {
            lookups.push([command, ...args]);
            return path ? { status: 0, stdout: `${path.join(delimiter)}\n` } : { status: 1, stdout: "" };
          },
          spawn: (command: string, args: string[]) => {
            started.push([command, ...args]);
            return { once: () => undefined };
          },
        },
      });
      assert.equal(started.length, 1);
      return { started: started[0]!, lookups };
    };
    const old = install("old", "0.0.1");
    const current = install("current", pinned);
    const online = ["--yes", "--package", `@diffci.com/diffci@${pinned}`, "diffci-mcp"];
    for (const [node, modules] of [[join(directory, "win", "node.exe"), join(directory, "win", "node_modules")], [join(directory, "unix", "bin", "node"), join(directory, "unix", "lib", "node_modules")]] as const) {
      const npx = join(modules, "npm", "bin", "npx-cli.js");
      mkdirSync(join(modules, "npm", "bin"), { recursive: true });
      writeFileSync(npx, "");
      const found = run(node, [old.bin, current.bin]);
      assert.deepEqual(found.started, [node, current.server]);
      assert.deepEqual(found.lookups, [[node, npx, "--offline", ...online.slice(0, 3), "node", "-p", "process.env.PATH"]]);
      assert.deepEqual(run(node, [old.bin]).started, [node, npx, ...online], "another version is not started");
      assert.deepEqual(run(node, undefined).started, [node, npx, ...online], "a missing version is downloaded");
    }
    const elsewhere = join(directory, "elsewhere", "bin", "node");
    assert.deepEqual(run(elsewhere, undefined), { started: ["npx", ...online], lookups: [] });
    assert.deepEqual(run(elsewhere, undefined, "win32").started, ["cmd.exe", "/d", "/s", "/c", "npx", ...online]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Muse packages the same launcher file as Claude Code", () => {
  const read = (plugin: string) => readFileSync(new URL(`../integrations/${plugin}/scripts/launch-diffci-mcp.cjs`, import.meta.url), "utf8");
  assert.equal(read("muse-plugin"), read("agent-plugin"));
});

// `diffci init` writes the same launcher into the agents' MCP configuration, and had the same broken ternary.
test("diffci init writes the plugin's MCP launcher, and it is valid JavaScript", () => {
  const plugin = launcher("integrations/agent-plugin/codex.mcp.json");
  const version = /@diffci\.com\/diffci@([^']+)'/.exec(plugin)?.[1];
  assert.ok(version, "the plugin launcher pins a DiffCI version");
  const script = mcpServerEntry(version).args[1]!;
  assert.doesNotThrow(() => new Script(script, { filename: "diffci init" }));
  assert.equal(script, plugin);
});
