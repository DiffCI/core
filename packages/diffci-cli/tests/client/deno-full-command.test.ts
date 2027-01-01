import assert from "node:assert/strict";
import { test } from "node:test";
import { denoFullCommand } from "../../src/client/full-command.js";

// The bundled Core may predate Deno support, so the decision is tested without reading a repository (#589).
test("a Deno project's full command is its own test task", () => {
  assert.equal(denoFullCommand({ config: "deno.json", testTask: true })?.command, "deno task test");
});

test("a Deno project without a test task needs an explicit command, because its permissions are unknown", () => {
  const decision = denoFullCommand({ config: "deno.jsonc", testTask: false });
  assert.equal(decision?.command, undefined);
  assert.match(decision?.reason ?? "", /deno\.jsonc has no test task/);
});

test("other repositories are decided by the rules below it", () => {
  assert.equal(denoFullCommand(undefined), undefined);
});
