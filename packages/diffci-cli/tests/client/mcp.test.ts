import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildClient } from "../helpers/build-client.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const MCP = join(ROOT, "dist-client", "src", "client", "mcp.js");

before(() => {
  buildClient();
});
function frame(message: unknown): string {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function parseFrames(data: string): unknown[] {
  const messages: unknown[] = [];
  let rest = data;
  while (rest.length > 0) {
    const headerEnd = rest.indexOf("\r\n\r\n");
    if (headerEnd === -1) break;
    const header = rest.slice(0, headerEnd);
    const match = /^Content-Length:\s*(\d+)\s*$/im.exec(header);
    assert.ok(match, `missing Content-Length in ${header}`);
    const length = Number(match[1]);
    const start = headerEnd + 4;
    const end = start + length;
    if (rest.length < end) break;
    messages.push(JSON.parse(rest.slice(start, end)));
    rest = rest.slice(end);
  }
  return messages;
}

describe("DiffCI MCP server", () => {
  it("initializes and lists the DiffCI tools over stdio framing", async () => {
    const child = spawn(process.execPath, [MCP], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });

    child.stdin.write(frame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    child.stdin.write(frame({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }));

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        clearInterval(poll);
        child.kill();
        reject(new Error(`timed out waiting for MCP response. stderr: ${stderr}`));
      }, 5000);
      const poll = setInterval(() => {
        if (parseFrames(stdout).length >= 2) {
          clearTimeout(timeout);
          clearInterval(poll);
          resolve();
        }
      }, 25);
    });

    child.kill();
    const messages = parseFrames(stdout) as Array<{ id?: number; result?: { tools?: Array<{ name: string }> }; error?: unknown }>;
    assert.equal(messages[0]?.id, 1);
    assert.equal(messages[0]?.error, undefined);
    assert.equal(messages[1]?.id, 2);
    assert.deepEqual(messages[1]?.result?.tools?.map((tool) => tool.name), [
      "diffci_changed_files",
      "diffci_select_tests",
      "diffci_explain_selection",
      "diffci_run_affected_tests",
      "diffci_impact",
      "diffci_explain",
      "diffci_verify",
      "diffci_verify_changed",
      "diffci_check",
      "diffci_init",
      "diffci_verify_workflow",
    ]);
  });

  it("answers ping with an empty result, as the MCP base protocol requires", async () => {
    const child = spawn(process.execPath, [MCP], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stdin.write(frame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    child.stdin.write(frame({ jsonrpc: "2.0", id: 2, method: "ping" }));
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { clearInterval(poll); child.kill(); reject(new Error("timed out waiting for the ping response")); }, 5000);
      const poll = setInterval(() => {
        if (parseFrames(stdout).length >= 2) { clearTimeout(timeout); clearInterval(poll); resolve(); }
      }, 25);
    });
    child.kill();
    const ping = (parseFrames(stdout) as Array<{ id?: number; result?: unknown; error?: unknown }>).find((message) => message.id === 2);
    assert.equal(ping?.error, undefined);
    assert.deepEqual(ping?.result, {});
  });

  it("offers diffci_select_tests a staged or paths scope and rejects malformed scope arguments", async () => {
    const child = spawn(process.execPath, [MCP], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stdin.write(frame({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
    child.stdin.write(frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "diffci_select_tests", arguments: { repo: ROOT, scope: "paths" } } }));
    child.stdin.write(frame({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "diffci_select_tests", arguments: { repo: ROOT, scope: "everything" } } }));
    child.stdin.write(frame({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "diffci_select_tests", arguments: { repo: ROOT, scope: "paths", paths: [1] } } }));
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { clearInterval(poll); child.kill(); reject(new Error("timed out waiting for MCP responses")); }, 10_000);
      const poll = setInterval(() => {
        if (parseFrames(stdout).length >= 4) { clearTimeout(timeout); clearInterval(poll); resolve(); }
      }, 25);
    });
    child.kill();
    const messages = parseFrames(stdout) as Array<{ id: number; result?: { tools?: Array<{ name: string; inputSchema: { properties: Record<string, { enum?: string[] }> } }> }; error?: { code: number; message: string } }>;
    const select = messages.find((message) => message.id === 1)?.result?.tools?.find((tool) => tool.name === "diffci_select_tests");
    assert.deepEqual(select?.inputSchema.properties.scope?.enum, ["working-tree", "staged", "paths"]);
    assert.ok(select?.inputSchema.properties.paths);
    assert.match(messages.find((message) => message.id === 2)?.error?.message ?? "", /needs a non-empty paths array/);
    assert.equal(messages.find((message) => message.id === 3)?.error?.message, "invalid argument: scope");
    assert.equal(messages.find((message) => message.id === 4)?.error?.message, "invalid argument: paths");
  });

  it("gives both verify tools a scope and rejects paths without scope \"paths\"", async () => {
    const child = spawn(process.execPath, [MCP], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stdin.write(frame({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
    child.stdin.write(frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "diffci_run_affected_tests", arguments: { repo: ROOT, paths: ["a.ts"] } } }));
    child.stdin.write(frame({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "diffci_verify_changed", arguments: { repo: ROOT, scope: "paths" } } }));
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { clearInterval(poll); child.kill(); reject(new Error("timed out waiting for MCP responses")); }, 10_000);
      const poll = setInterval(() => {
        if (parseFrames(stdout).length >= 3) { clearTimeout(timeout); clearInterval(poll); resolve(); }
      }, 25);
    });
    child.kill();
    const messages = parseFrames(stdout) as Array<{ id: number; result?: { tools?: Array<{ name: string; description: string; inputSchema: { properties: Record<string, { enum?: string[] }> } }> }; error?: { message: string } }>;
    const tools = messages.find((message) => message.id === 1)?.result?.tools ?? [];
    for (const name of ["diffci_run_affected_tests", "diffci_verify_changed", "diffci_select_tests", "diffci_explain_selection"]) {
      assert.deepEqual(tools.find((tool) => tool.name === name)?.inputSchema.properties.scope?.enum, ["working-tree", "staged", "paths"], name);
    }
    assert.match(tools.find((tool) => tool.name === "diffci_verify_changed")?.description ?? "", /Same verification as diffci_run_affected_tests/);
    assert.match(tools.find((tool) => tool.name === "diffci_explain_selection")?.description ?? "", /selection_reasons/);
    assert.equal(messages.find((message) => message.id === 2)?.error?.message, "paths applies only to scope \"paths\"");
    assert.match(messages.find((message) => message.id === 3)?.error?.message ?? "", /needs a non-empty paths array/);
  });

  it("verifies only the staged files with scope \"staged\", and only the named files with scope \"paths\"", async () => {
    const repo = mkdtempSync(join(tmpdir(), "diffci-mcp-scoped-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@diffci.local"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
      writeFileSync(join(repo, "README.md"), "fixture\n", "utf8");
      execFileSync("git", ["add", "-A"], { cwd: repo });
      execFileSync("git", ["commit", "--quiet", "-m", "initial"], { cwd: repo });
      writeFileSync(join(repo, "mine.md"), "mine\n", "utf8");
      writeFileSync(join(repo, "other.md"), "another session's\n", "utf8");
      execFileSync("git", ["add", "--", "mine.md"], { cwd: repo });

      const child = spawn(process.execPath, [MCP], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      child.stdin.write(frame({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "diffci_run_affected_tests", arguments: { repo, scope: "staged" } } }));
      child.stdin.write(frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "diffci_verify_changed", arguments: { repo, scope: "paths", paths: ["other.md"] } } }));
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => { clearInterval(poll); child.kill(); reject(new Error(`timed out waiting for scoped verification. stderr: ${stderr}`)); }, 60_000);
        const poll = setInterval(() => {
          if (parseFrames(stdout).length >= 2) { clearTimeout(timeout); clearInterval(poll); resolve(); }
        }, 25);
      });
      child.kill();
      type Scoped = { kind?: string; verified_files?: string[]; excluded_dirty_paths?: string[] };
      const messages = parseFrames(stdout) as Array<{ id: number; result?: { structuredContent?: { schema?: string; scoped?: Scoped } } }>;
      const staged = messages.find((message) => message.id === 1)?.result?.structuredContent;
      assert.equal(staged?.schema, "diffci.verification.v1");
      assert.equal(staged?.scoped?.kind, "staged");
      assert.deepEqual(staged?.scoped?.verified_files, ["mine.md"]);
      assert.deepEqual(staged?.scoped?.excluded_dirty_paths, ["other.md"]);
      const paths = messages.find((message) => message.id === 2)?.result?.structuredContent;
      assert.equal(paths?.scoped?.kind, "paths");
      assert.deepEqual(paths?.scoped?.verified_files, ["other.md"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("returns a structured verification receipt", async () => {
    const repo = mkdtempSync(join(tmpdir(), "diffci-mcp-verify-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@diffci.local"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
      writeFileSync(join(repo, "README.md"), "fixture\n", "utf8");
      execFileSync("git", ["add", "-A"], { cwd: repo });
      execFileSync("git", ["commit", "--quiet", "-m", "initial"], { cwd: repo });

      const child = spawn(process.execPath, [MCP], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      child.stdin.write(frame({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "diffci_verify_changed", arguments: { repo } },
      }));

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          clearInterval(poll);
          child.kill();
          reject(new Error(`timed out waiting for verification response. stderr: ${stderr}`));
        }, 15_000);
        const poll = setInterval(() => {
          if (parseFrames(stdout).length >= 1) {
            clearTimeout(timeout);
            clearInterval(poll);
            resolve();
          }
        }, 25);
      });

      child.kill();
      const message = parseFrames(stdout)[0] as {
        id?: number;
        result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
      };
      assert.equal(message.id, 3);
      assert.equal(message.result?.isError, false);
      assert.equal(message.result?.structuredContent?.schema, "diffci.verification.v1");
      assert.equal(message.result?.structuredContent?.verification, "passed");
      assert.equal(message.result?.structuredContent?.safe_to_continue, true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

/** Counting on, with fetch replaced in the child: each usage event becomes one line of `log`, and nothing is sent. */
function captureUsage(dir: string): { env: NodeJS.ProcessEnv; events: () => Record<string, unknown>[] } {
  const log = join(dir, "events.jsonl");
  const preload = join(dir, "capture.mjs");
  writeFileSync(preload, `import { appendFileSync } from "node:fs";
globalThis.fetch = async (_url, init) => { appendFileSync(${JSON.stringify(log)}, init.body + "\\n"); return new Response(null, { status: 200 }); };
`);
  const env: NodeJS.ProcessEnv = { ...process.env, DIFFCI_TELEMETRY_HOME: join(dir, "home"), NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
  for (const name of ["DO_NOT_TRACK", "DIFFCI_NO_SEND", "DIFFCI_SHARE_USAGE", "NODE_TEST_CONTEXT", "DIFFCI_SURFACE", "DIFFCI_MCP"]) delete env[name];
  return { env, events: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>) : [] };
}

describe("DiffCI MCP usage counts", () => {
  it("counts the start, the first tool list and the first valid tool call once each, with the client's name and version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "diffci-mcp-usage-"));
    try {
      const { env, events } = captureUsage(dir);
      const child = spawn(process.execPath, [MCP], { cwd: dir, env, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
      const send = (id: number, method: string, params: unknown) => child.stdin.write(frame({ jsonrpc: "2.0", id, method, params }));
      send(1, "initialize", { clientInfo: { name: "Inspector-CLI", version: "0.18.0" } });
      send(2, "tools/call", { name: "no_such_tool", arguments: {} });
      send(3, "tools/list", {});
      send(4, "tools/list", {});
      send(5, "tools/call", { name: "diffci_changed_files", arguments: { repo: dir } });
      send(6, "tools/call", { name: "diffci_changed_files", arguments: { repo: dir } });
      child.stdin.end();
      await new Promise<void>((resolve) => child.on("close", () => resolve()));
      const sent = events();
      assert.deepEqual(sent.map((event) => event.outcome), ["started", "listed", "called"]);
      for (const event of sent) {
        assert.equal(event.command, "mcp");
        assert.equal(event.client, "inspector-cli");
        assert.equal(event.client_version, "0.18.0");
      }
      assert.doesNotMatch(JSON.stringify(sent), /changed_files|diffci-mcp-usage/, "neither the tool nor the path is sent");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("counts an init run as completed or error, and nothing with DO_NOT_TRACK", () => {
    const dir = mkdtempSync(join(tmpdir(), "diffci-init-usage-"));
    try {
      const { env, events } = captureUsage(dir);
      const cli = join(ROOT, "dist-client", "src", "client", "cli.js");
      const repo = mkdtempSync(join(dir, "repo-"));
      const init = (target: string, extra: NodeJS.ProcessEnv = {}) => execFileSync(process.execPath, [cli, "init", "--repo", target], { env: { ...env, ...extra }, stdio: "ignore", windowsHide: true });
      init(repo, { DO_NOT_TRACK: "1" });
      assert.deepEqual(events(), []);
      init(repo);
      const file = join(dir, "not-a-directory");
      writeFileSync(file, "");
      assert.throws(() => init(file));
      assert.deepEqual(events().map((event) => [event.command, event.outcome]), [["init", "completed"], ["init", "error"]]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
