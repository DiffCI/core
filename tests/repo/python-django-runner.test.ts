// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { computeAnalysis } from "../../src/git/git-diff.js";
import type { ChangedFile, GitDelta } from "../../src/git/types.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";
import { pythonInterpreter } from "../../src/repo/adapters/python.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { buildGenericTaskRegistry } from "../../src/research/baseline/registry.js";

const manage = [
  "import os, sys",
  "from django.core.management import execute_from_command_line",
  "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')",
  "execute_from_command_line(sys.argv)",
].join("\n");

const testCase = [
  "from django.test import SimpleTestCase",
  "from .prices import total",
  "class PriceTests(SimpleTestCase):",
  "    def test_total(self): self.assertEqual(total(), 7)",
].join("\n");

function project(root = "") {
  return {
    [root + "manage.py"]: manage,
    [root + "config/__init__.py"]: "",
    [root + "config/settings.py"]: "INSTALLED_APPS = ['shop']\n",
    [root + "shop/__init__.py"]: "",
    [root + "shop/prices.py"]: "def total(): return 7\n",
    [root + "shop/tests.py"]: testCase,
    [root + "shop/testOther.py"]: testCase.replace("from .prices import total", "def total(): return 7"),
  };
}

async function fixture(t: TestContext, contents: Record<string, string>) {
  const repoPath = mkdtempSync(join(tmpdir(), "diffci-django-runner-"));
  t.after(() => rmSync(repoPath, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(contents)) {
    mkdirSync(dirname(join(repoPath, path)), { recursive: true });
    writeFileSync(join(repoPath, path), text);
  }
  const result = await buildDependencyGraph({ repoPath });
  const { profile } = result;
  const planner = new DefaultCIPlanner(buildGenericTaskRegistry(profile, "typescript", []));
  const plan = (...paths: string[]) => {
    const files: ChangedFile[] = paths.map((path) => ({ path, changeType: "modified" }));
    const delta: GitDelta = {
      baseSha: "base", headSha: "head", files, directories: [],
      summary: { total: files.length, modified: files.length, added: 0, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
      analysis: computeAnalysis(files),
    };
    const impact = new ImpactAnalyzer().analyze(delta, result, profile);
    return planner.plan({ delta, impact, profile });
  };
  return { profile, plan };
}

describe("Django test labels (#87)", { skip: pythonInterpreter(process.cwd()) ? false : "no Python 3 interpreter" }, () => {
  it("uses affected modules only and keeps the full plan and executable commands unchanged", async (t) => {
    const { profile, plan } = await fixture(t, {
      ...project(),
      "billing/__init__.py": "",
      "billing/tests/__init__.py": "",
      "billing/tests/testTotals.py": testCase.replace(".prices", "shop.prices"),
    });
    profile.pythonInterpreter = ["py", "-3"];
    const result = plan("shop/prices.py");
    assert.equal(result.mode, "FULL");
    assert.ok(result.safety.fallbackRequired);
    assert.deepEqual(result.selectedTests, ["billing/tests/testTotals.py", "shop/testOther.py", "shop/tests.py"].sort());
    assert.deepEqual(result.skippedTests, []);
    assert.deepEqual(result.commandSpecs, []);
    assert.equal(result.commandSynthesis?.status, "NOT_APPLICABLE");
    assert.deepEqual(planSelectiveTestCommands(profile, ["shop/tests.py"]).commands, []);
    assert.deepEqual(result.djangoAdvisory?.groups, [{
      cwd: ".", paths: ["billing/tests/testTotals.py", "shop/tests.py"],
      executable: "py", args: ["-3", "manage.py", "test", "billing.tests.testTotals", "shop.tests"],
    }]);
    assert.equal(plan("shop/testOther.py").djangoAdvisory?.groups[0]?.args.at(-1), "shop.testOther");
  });

  it("handles a top-level test.py and a nested test package in one command", async (t) => {
    const { plan } = await fixture(t, {
      ...project(),
      "test.py": testCase.replace(".prices", "shop.prices"),
      "shop/testCase.py": testCase,
    });
    const result = plan("test.py", "shop/testCase.py");
    assert.deepEqual(result.djangoAdvisory?.groups[0]?.args.slice(-4), ["manage.py", "test", "shop.testCase", "test"]);
  });

  it("keeps identical labels in separate working directories", async (t) => {
    const { plan } = await fixture(t, { ...project("one/"), ...project("two/") });
    const result = plan("two/shop/prices.py", "one/shop/prices.py");
    assert.deepEqual(result.djangoAdvisory?.groups.map(({ cwd, paths, args }) => [cwd, paths, args.slice(-3)]), [
      ["one", ["one/shop/tests.py"], ["manage.py", "test", "shop.tests"]],
      ["two", ["two/shop/tests.py"], ["manage.py", "test", "shop.tests"]],
    ]);
    assert.deepEqual(plan("two/shop/prices.py").djangoAdvisory?.groups.map((group) => group.cwd), ["two"]);
  });

  it("refuses the whole advisory when any affected module has an ambiguous or unsafe label", async (t) => {
    const { plan } = await fixture(t, {
      ...project(),
      "unpackaged/test_orders.py": testCase,
      "shop/test-price.py": testCase,
      "shop/tests/__init__.py": "",
      "shop/test_ok.py": testCase,
    });
    for (const invalid of ["unpackaged/test_orders.py", "shop/test-price.py", "shop/tests.py"]) {
      const result = plan("shop/test_ok.py", invalid);
      assert.equal(result.mode, "FULL");
      assert.deepEqual(result.commandSpecs, []);
      assert.deepEqual(result.djangoAdvisory?.groups, []);
      assert.ok(result.djangoAdvisory?.refusalReason?.includes(invalid), invalid);
    }
  });

  it("declines custom runners, load_tests hooks and pytest-django even alongside a valid project", async (t) => {
    const { plan } = await fixture(t, {
      ...project("one/"), ...project("two/"), ...project("three/"), ...project("four/"),
      "two/config/settings.py": "TEST_RUNNER = 'custom.Runner'\n",
      "three/pytest.ini": "[pytest]\nDJANGO_SETTINGS_MODULE = config.settings\n",
      "four/shop/__init__.py": "def load_tests(loader, tests, pattern): return tests\n",
    });
    for (const [dir, reason] of [["two", /TEST_RUNNER/], ["three", /pytest/], ["four", /load_tests/]] as const) {
      const result = plan("one/shop/tests.py", dir + "/shop/testOther.py");
      assert.deepEqual(result.commandSpecs, []);
      assert.deepEqual(result.djangoAdvisory?.groups, []);
      assert.match(result.djangoAdvisory?.refusalReason ?? "", reason);
    }
  });

  it("declines a standalone function, a pytest-only filename or an unknown interpreter", async (t) => {
    const { profile, plan } = await fixture(t, {
      ...project(),
      "shop/test_discount.py": "def test_price(): pass\n",
      "shop/cart_test.py": testCase,
    });
    for (const path of ["shop/test_discount.py", "shop/cart_test.py"]) {
      const advisory = plan("shop/tests.py", path).djangoAdvisory;
      assert.deepEqual(advisory?.groups, []);
      assert.ok(advisory?.refusalReason?.includes(path));
    }
    delete profile.pythonInterpreter;
    assert.match(plan("shop/tests.py").djangoAdvisory?.refusalReason ?? "", /interpreter/);
  });

  it("requires evidence of a Django management command and no pytest runner", async (t) => {
    const { plan } = await fixture(t, {
      ...project("custom/"), ...project("plain/"), ...project("mixed/"), ...project("deps/"),
      "custom/manage.py": manage.replace("django.core.management", "custom.wrapper"),
      "deps/requirements.txt": "Django\npytest-django>=4\n",
      "mixed/shop/test_some.py": "import pytest\n",
      "only/pytest.ini": "[pytest]\nDJANGO_SETTINGS_MODULE = config.settings\n",
      "only/test_other.py": "def test_other(): pass\n",
    });
    for (const [path, reason] of [
      ["custom/shop/tests.py", /manage\.py/],
      ["mixed/shop/tests.py", /pytest/],
      ["deps/shop/tests.py", /pytest/],
      ["only/test_other.py", /pytest/],
    ] as const) {
      const advisory = plan(path).djangoAdvisory;
      assert.deepEqual(advisory?.groups, []);
      assert.match(advisory?.refusalReason ?? "", reason);
    }
    assert.equal(plan("plain/shop/tests.py").djangoAdvisory?.groups[0]?.cwd, "plain");
    assert.equal(plan("plain/manage.py").djangoAdvisory, undefined);
  });

  for (const [path, contents] of [
    ["requirements.txt", "Django\n"],
    ["Dockerfile", "FROM python\n"],
    [".github/workflows/ci.yml", "name: ci\n"],
    ["shop/data.json", "{}\n"],
    ["config/settings.py", "LOGIN_URL = '/login/'\n"],
  ] as const) {
    it("withholds an otherwise valid label alongside " + path, async (t) => {
      const { plan } = await fixture(t, { ...project(), [path]: contents });
      assert.equal(plan("shop/prices.py").djangoAdvisory?.groups.length, 1);
      const mixed = plan("shop/prices.py", path);
      const reason = mixed.fallbackReasons.find((message) => !message.startsWith("Django project detected in "));
      assert.ok(reason, mixed.fallbackReasons.join("\n"));
      assert.deepEqual(mixed.djangoAdvisory, { groups: [], refusalReason: reason });
      assert.deepEqual(mixed.commandSpecs, []);
    });
  }

  for (const [manifest, contents] of [
    ["backend/pyproject.toml", '[tool.poetry.group.dev.dependencies]\npytest-django = "^4.8"\n'],
    ["backend/Pipfile", '[dev-packages]\npytest-django = "*"\n'],
    ["requirements/dev.txt", "pytest-django>=4.8\n"],
  ] as const) {
    it("recognises pytest dependencies in " + manifest, async (t) => {
      const { plan } = await fixture(t, { ...project("backend/"), ...project("other/"), [manifest]: contents });
      const result = plan("backend/shop/prices.py");
      assert.deepEqual(result.djangoAdvisory?.groups, []);
      assert.match(result.djangoAdvisory?.refusalReason ?? "", /pytest/);
      const sibling = plan("other/shop/prices.py");
      assert.equal(sibling.djangoAdvisory?.groups.length, manifest.startsWith("backend/") ? 1 : 0);
    });
  }

  it("excludes a replacement test command and refuses labels only for its project", async (t) => {
    const command = "one/shop/management/commands/test.py";
    const { profile, plan } = await fixture(t, {
      ...project("one/"), ...project("two/"),
      "one/shop/management/__init__.py": "",
      "one/shop/management/commands/__init__.py": "",
      [command]: "from django.core.management.commands.test import Command as Base\nclass Command(Base): pass\n",
    });
    assert.ok(!profile.testFilePaths.includes(command));
    const result = plan("one/shop/prices.py");
    assert.deepEqual(result.djangoAdvisory?.groups, []);
    assert.ok(result.djangoAdvisory?.refusalReason?.includes(command));
    assert.equal(plan("two/shop/prices.py").djangoAdvisory?.groups[0]?.cwd, "two");
  });

  it("keeps an unrelated pytest suite runnable and refuses a mixed subset", async (t) => {
    const { plan } = await fixture(t, {
      ...project("backend/"),
      "lib/pytest.ini": "[pytest]\n",
      "lib/test_other.py": "def test_other(): pass\n",
    });
    const pytest = plan("lib/test_other.py");
    assert.equal(pytest.mode, "SELECTIVE");
    assert.equal(pytest.djangoAdvisory, undefined);
    assert.deepEqual(pytest.commandSpecs[0]?.args.slice(-3), ["-m", "pytest", "lib/test_other.py"]);
    const both = plan("lib/test_other.py", "backend/shop/tests.py");
    assert.deepEqual(both.commandSpecs, []);
    assert.deepEqual(both.djangoAdvisory?.groups, []);
    assert.match(both.djangoAdvisory?.refusalReason ?? "", /lib\/test_other\.py/);
  });
});
