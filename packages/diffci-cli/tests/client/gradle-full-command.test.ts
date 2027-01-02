// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { gradleFullCommand } from "../../src/client/full-command.js";

test("the full command beside a pom.xml is Gradle's only when CI runs the tests with Gradle", () => {
  assert.equal(gradleFullCommand("gradle", true)?.command, "./gradlew test");
  assert.equal(gradleFullCommand("gradle", false)?.command, undefined);
  assert.match(gradleFullCommand("gradle", false)!.reason, /no Gradle wrapper/);
  assert.equal(gradleFullCommand("maven", true), undefined);
  assert.equal(gradleFullCommand(undefined, true), undefined);
});
