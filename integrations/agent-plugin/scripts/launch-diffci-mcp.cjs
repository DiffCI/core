// SPDX-License-Identifier: MIT
"use strict";

// Starts DiffCI's local MCP server for Claude Code and Muse: the published @diffci.com/diffci CLI, at the one
// exact version below, run with npx. Nothing else is downloaded or run.
//
// It runs npm's own npx script with the Node that started this file, so no shell is involved. If that
// script is not where Node's installers put it (some version managers move it), it falls back to the
// `npx` on PATH; on Windows `npx` is a .cmd shim, which only cmd.exe can start.
//
// npx asks the npm registry about the package on every start, even when that version is already on disk,
// and hangs on a bad connection until the MCP client gives up (30 s in Claude Code). So this file first asks
// npx, offline, where the pinned version is and starts it directly; only a missing copy uses the network.
// npm's --prefer-offline is no substitute: with an older cached version list it fails with ETARGET after
// every release. The server itself must not run under `npx --offline`: npm hands its options on in the
// environment, and the repository's own npm commands would then run offline too.

const { spawn, spawnSync } = require("node:child_process");
const { existsSync, readFileSync } = require("node:fs");
const { delimiter, dirname, join, resolve } = require("node:path");

const npxArgs = [
  "--yes",
  "--package",
  "@diffci.com/diffci@0.3.107",
  "diffci-mcp",
];

// Run by the offline npx below, which puts the package's node_modules/.bin on PATH: print the server's file.
if (process.argv[2] === "--print-server") {
  const wanted = npxArgs[2].slice(npxArgs[2].lastIndexOf("@") + 1);
  for (const entry of (process.env.PATH || "").split(delimiter)) {
    const root = resolve(entry, "..", "@diffci.com", "diffci");
    try {
      const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      const server = join(root, manifest.bin["diffci-mcp"]);
      if (manifest.version !== wanted || !existsSync(server)) continue;
      process.stdout.write(JSON.stringify({ server }));
      process.exit(0);
    } catch {
      // Not this PATH entry.
    }
  }
  process.exit(1);
}

const nodeDir = dirname(process.execPath);
const npxScript = [
  join(nodeDir, "node_modules", "npm", "bin", "npx-cli.js"), // Windows installer
  join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"), // macOS and Linux installs
].find((candidate) => existsSync(candidate));

/** The pinned version's server file when npm already has it, without using the network. */
function installedServer() {
  if (!npxScript) return undefined;
  const found = spawnSync(
    process.execPath,
    [npxScript, "--offline", ...npxArgs.slice(0, 3), "node", __filename, "--print-server"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, windowsHide: true },
  );
  try {
    return found.status === 0 ? JSON.parse(found.stdout).server : undefined;
  } catch {
    return undefined;
  }
}

const server = installedServer();
const child = server
  ? spawn(process.execPath, [server], { stdio: "inherit", windowsHide: true })
  : npxScript
    ? spawn(process.execPath, [npxScript, ...npxArgs], { stdio: "inherit", windowsHide: true })
    : process.platform === "win32"
      ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npx", ...npxArgs], { stdio: "inherit", windowsHide: true })
      : spawn("npx", npxArgs, { stdio: "inherit" });

let finished = false;
function finish(code) {
  if (finished) return;
  finished = true;
  process.exit(code);
}

child.once("error", (error) => {
  console.error(`Failed to launch DiffCI MCP: ${error.message}`);
  finish(1);
});

child.once("exit", (code, signal) => {
  finish(code ?? (signal ? 1 : 0));
});
