// SPDX-License-Identifier: MIT
"use strict";

// Starts DiffCI's local MCP server for Claude Code: the published @diffci.com/diffci CLI, at the one
// exact version below, run with npx. Nothing else is downloaded or run.
//
// It runs npm's own npx script with the Node that started this file, so no shell is involved. If that
// script is not where Node's installers put it (some version managers move it), it falls back to the
// `npx` on PATH; on Windows `npx` is a .cmd shim, which only cmd.exe can start.

const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { dirname, join } = require("node:path");

const npxArgs = [
  "--yes",
  "--package",
  "@diffci.com/diffci@0.3.101",
  "diffci-mcp",
];

const nodeDir = dirname(process.execPath);
const npxScript = [
  join(nodeDir, "node_modules", "npm", "bin", "npx-cli.js"), // Windows installer
  join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"), // macOS and Linux installs
].find((candidate) => existsSync(candidate));

const child = npxScript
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
