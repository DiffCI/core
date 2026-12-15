import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = join(ROOT, "src", "client", "cli.ts");

// verify's own result does not matter here (a toy repo may block); only whether a receipt is sent.
function runVerify(repo: string, env: Record<string, string>): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI, "verify", "--repo", repo, "--base", "HEAD~1", "--head", "HEAD", "--no-log"], {
      cwd: ROOT,
      env: { ...process.env, DIFFCI_NO_FEEDBACK_PROMPT: "1", DO_NOT_TRACK: "1", ...env },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", () => resolve(stderr));
  });
}

it("DIFFCI_SUBMIT=1 sends the receipt like --submit, and stays silent without a token", async () => {
  const repo = mkdtempSync(join(tmpdir(), "diffci-submit-env-"));
  const hits: Array<{ url: string | undefined; authorization: string | undefined }> = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      hits.push({ url: request.url, authorization: request.headers.authorization });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, duplicate: false }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.test");
    git("config", "user.name", "t");
    git("config", "core.autocrlf", "false");
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node -e 0" } }));
    writeFileSync(join(repo, "a.js"), "1\n");
    git("add", "-A");
    git("commit", "-qm", "one");
    writeFileSync(join(repo, "a.js"), "2\n");
    git("commit", "-qam", "two");
    const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const sent = await runVerify(repo, { DIFFCI_SUBMIT: "1", DIFFCI_API_URL: apiUrl, DIFFCI_TOKEN: "dci_test_token" });
    assert.deepEqual(hits, [{ url: "/v1/ingest/local-receipts", authorization: "Bearer dci_test_token" }], sent);
    assert.match(sent, /receipt sent/);
    assert.doesNotMatch(sent, /dci_test_token/);

    hits.length = 0;
    const silent = await runVerify(repo, { DIFFCI_SUBMIT: "1", DIFFCI_API_URL: "", DIFFCI_TOKEN: "" });
    assert.equal(hits.length, 0);
    assert.doesNotMatch(silent, /receipt not sent|--submit needs/);

    const optedOut = await runVerify(repo, { DIFFCI_API_URL: apiUrl, DIFFCI_TOKEN: "dci_test_token" });
    assert.equal(hits.length, 0, optedOut);
  } finally {
    server.close();
    rmSync(repo, { recursive: true, force: true });
  }
});
