// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";
import { pythonInterpreter } from "../../src/repo/adapters/python.js";
import { commitAll, initGitRepository } from "../git-fixture.js";

async function change(t: TestContext, files: Record<string, string>, edits: Record<string, string>) {
  const repoPath = mkdtempSync(join(tmpdir(), "diffci-settings-"));
  t.after(() => rmSync(repoPath, { recursive: true, force: true }));
  initGitRepository(repoPath);
  const write = (entries: Record<string, string>) => {
    for (const [path, text] of Object.entries(entries)) {
      mkdirSync(dirname(join(repoPath, path)), { recursive: true });
      writeFileSync(join(repoPath, path), text);
    }
  };
  write(files);
  const base = commitAll(repoPath, "base");
  write(edits);
  const head = commitAll(repoPath, "edit settings");
  return analyzeCheckout({ repoPath, base, head });
}

const manage = "import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')\n";
const reader = "from django.conf import settings\n";

function declare(...entries: [string, string[]][]) {
  const projectSettings = entries.map(([module, names]) => ({ module, names, because: "Read only by our shop code" }));
  return JSON.stringify({ django: { projectSettings } });
}

describe("Django settings changes (#87)", { skip: pythonInterpreter(process.cwd()) ? false : "no Python 3 interpreter" }, () => {
  it("follows the changed setting through readers and imports, without running settings or reporting values", async (t) => {
    const before = "SHOP_TITLE = 'old private value'\nSHOP_SIZE = 3\nraise RuntimeError('never execute settings')\n";
    const result = await change(t, {
      "manage.py": manage,
      "config/__init__.py": "",
      "config/settings.py": before,
      "diffci.json": declare(["config/settings.py", ["SHOP_TITLE", "SHOP_SIZE"]]),
      "shop.py": "from django.conf import settings as cfg\ntitle = cfg.SHOP_TITLE\n",
      "test_shop.py": "import shop\n",
      "test_direct.py": reader + "assert settings.SHOP_TITLE\n",
      "test_getattr.py": "from django.conf import settings as cfg\nassert getattr(cfg, 'SHOP_TITLE', False)\n",
      "test_unrelated.py": reader + "assert getattr(settings, 'SHOP_SIZE', 0)\n",
      "test_import.py": "import config.settings\n",
      "test_size.py": reader + "assert settings.SHOP_SIZE\n",
      "test_other.py": "settings = object()\nprint(settings.SHOP_TITLE)\n",
    }, { "config/settings.py": before.replace("old private value", "new private value") });
    assert.deepEqual(result.impact.affectedTests.map((test) => test.path), ["test_direct.py", "test_getattr.py", "test_import.py", "test_shop.py"]);
    assert.ok(result.impact.affectedSourceFiles.includes("shop.py"));
    assert.ok(JSON.stringify(result.impact.evidence).includes("SHOP_TITLE"));
    assert.match(JSON.stringify(result.impact.evidence), /Read only by our shop code/);
    assert.ok(result.plan.evidence.some((item) => item.impactEvidence?.message.includes("Read only by our shop code")));
    assert.doesNotMatch(JSON.stringify(result), /private value/);
    assert.ok(result.impact.fallbackRequired && result.impact.fallbackReasons.some((reason) => reason.includes("Django")));
    assert.equal(result.plan.mode, "FULL");
  });

  it("keeps readers in their own project when sibling backends use the same setting", async (t) => {
    const files: Record<string, string> = {
      "diffci.json": declare(["one/config/settings.py", ["MY_FLAG"]], ["two/config/settings.py", ["MY_FLAG"]]),
    };
    for (const root of ["one", "two"]) {
      files[root + "/manage.py"] = manage;
      files[root + "/config/settings.py"] = "MY_FLAG = False\n";
      files[root + "/test_flag.py"] = reader + "print(settings.MY_FLAG)\n";
    }
    files["one/config/settings.py"] += "INSTALLED_APPS = ['shared']\n";
    files["one/test_other.py"] = "";
    files["shared/__init__.py"] = "";
    files["shared/shop.py"] = reader + "flag = settings.MY_FLAG\n";
    files["test_shared.py"] = "import shared.shop\n";
    const { impact } = await change(t, files, { "one/config/settings.py": "MY_FLAG = True\nINSTALLED_APPS = ['shared']\n" });
    assert.deepEqual(impact.affectedTests.map((test) => test.path), ["one/test_flag.py", "test_shared.py"]);
    assert.ok(impact.fallbackReasons.some((reason) => reason.includes("one/manage.py")));
    assert.ok(!impact.fallbackReasons.some((reason) => reason.includes("two/manage.py")));
  });

  it("explains changes it cannot attribute to particular readers", async (t) => {
    const { impact } = await change(t, {
      "one/manage.py": manage,
      "one/config/settings.py": "MY_FLAG = False\n",
      "two/manage.py": manage,
      "two/config/settings.py": "OTHER_VALUE = 1\n",
      "diffci.json": declare(["two/config/settings.py", ["OTHER_VALUE"]]),
      "three/manage.py": manage,
      "three/config/settings.py": "INSTALLED_APPS = ['shop']\n",
      "test_other.py": "",
    }, {
      "one/config/settings.py": "MY_FLAG = compute_flag()\n",
      "two/config/settings.py": "OTHER_VALUE = 2\n",
      "three/config/settings.py": "INSTALLED_APPS = ['shop', 'billing']\n",
    });
    assert.ok(impact.fallbackRequired);
    const reasons = impact.fallbackReasons.join("\n");
    assert.match(reasons, /one\/config\/settings\.py.*literal/);
    assert.match(reasons, /two\/config\/settings\.py.*OTHER_VALUE.*no .*reader/);
    assert.match(reasons, /three\/config\/settings\.py.*INSTALLED_APPS.*project/);
  });

  it("keeps the whole project when a dynamic reader can read any setting", async (t) => {
    const { impact } = await change(t, {
      "manage.py": manage,
      "config/settings.py": "MY_FLAG = False\n",
      "test_direct.py": reader + "assert settings.MY_FLAG\n",
      "diffci.json": declare(["config/settings.py", ["MY_FLAG"]]),
      "test_dynamic.py": reader + "def flag(name): return getattr(settings, name)\n",
      "test_other.py": "",
    }, { "config/settings.py": "MY_FLAG = True\n" });
    assert.ok(impact.fallbackRequired);
    assert.match(impact.fallbackReasons.join("\n"), /dynamic settings access/);
    assert.deepEqual(impact.affectedTests.map((test) => test.path), ["test_direct.py", "test_dynamic.py", "test_other.py"]);
  });

  it("does not narrow framework or package settings just because a local reader exists", async (t) => {
    const { impact } = await change(t, {
      "manage.py": manage,
      "config/settings.py": "LOGIN_URL = '/a'\nVENDOR_OPTION = False\n",
      "diffci.json": declare(["config/settings.py", ["LOGIN_URL"]]),
      "test_reader.py": reader + "print(settings.LOGIN_URL, settings.VENDOR_OPTION)\n",
      "test_other.py": "",
    }, { "config/settings.py": "LOGIN_URL = '/b'\nVENDOR_OPTION = True\n" });
    assert.match(impact.fallbackReasons.join("\n"), /LOGIN_URL.*Django/);
    assert.match(impact.fallbackReasons.join("\n"), /VENDOR_OPTION.*package/);
    assert.deepEqual(impact.affectedTests.map((test) => test.path), ["test_other.py", "test_reader.py"]);
  });

  it("rejects assignments that feed other settings, star imports and split settings packages", async (t) => {
    const { impact } = await change(t, {
      "one/manage.py": manage,
      "diffci.json": declare(["one/config/settings.py", ["A"]], ["two/config/settings.py", ["MY_FLAG"]]),
      "one/config/settings.py": "A = [1]\nB = A + [3]\n",
      "two/manage.py": manage,
      "two/config/settings.py": "from .base import *\nMY_FLAG = False\n",
      "two/config/base.py": "",
      "three/manage.py": manage,
      "three/config/settings/__init__.py": "from .base import *\n",
      "three/config/settings/base.py": "MY_FLAG = False\n",
      "test_other.py": "",
    }, {
      "one/config/settings.py": "A = [2]\nB = A + [3]\n",
      "two/config/settings.py": "from .base import *\nMY_FLAG = True\n",
      "three/config/settings/base.py": "MY_FLAG = True\n",
    });
    const reasons = impact.fallbackReasons.join("\n");
    assert.match(reasons, /one\/config\/settings\.py.*depend/);
    assert.match(reasons, /two\/config\/settings\.py.*import/);
    assert.match(reasons, /three\/config\/settings\/base\.py.*split/);
  });

  it("rejects stale declarations even if another declared setting has a reader", async (t) => {
    const { impact } = await change(t, {
      "manage.py": manage,
      "config/settings.py": "MY_FLAG = False\nREMOVED = 1\n",
      "diffci.json": declare(["config/settings.py", ["MY_FLAG", "ADDED", "REMOVED", "ABSENT"]], ["gone/settings.py", ["OLD"]]),
      "test_flag.py": reader + "assert settings.MY_FLAG\n",
      "test_unrelated.py": "",
    }, { "config/settings.py": "MY_FLAG = True\nADDED = 1\n" });
    const reasons = impact.fallbackReasons.join("\n");
    assert.match(reasons, /gone\/settings\.py.*missing/);
    for (const name of ["ADDED", "REMOVED", "ABSENT"]) assert.match(reasons, new RegExp(name + ".*base and head"));
    assert.deepEqual(impact.affectedTests.map((test) => test.path), ["test_flag.py", "test_unrelated.py"]);
  });

  it("follows the pytest-django settings fixture without a django.conf import", async (t) => {
    const { impact } = await change(t, {
      "manage.py": manage,
      "pytest.ini": "[pytest]\nDJANGO_SETTINGS_MODULE = config.settings\n",
      "config/settings.py": "MY_FLAG = False\n",
      "diffci.json": declare(["config/settings.py", ["MY_FLAG"]]),
      "test_direct.py": reader + "assert settings.MY_FLAG\n",
      "test_fixture.py": "def test_a(settings): assert settings.MY_FLAG\n",
      "test_other.py": "",
    }, { "config/settings.py": "MY_FLAG = True\n" });
    assert.deepEqual(impact.affectedTests.map((test) => test.path), ["test_direct.py", "test_fixture.py"]);
  });

  it("follows re-exported settings through an alias and a downstream import", async (t) => {
    const { impact } = await change(t, {
      "manage.py": manage,
      "config/settings.py": "MY_FLAG = False\n",
      "diffci.json": declare(["config/settings.py", ["MY_FLAG"]]),
      "test_direct.py": reader + "assert settings.MY_FLAG\n",
      "shop/__init__.py": "",
      "shop/conf.py": reader,
      "shop/views.py": "from shop.conf import settings as cfg\nflag = cfg.MY_FLAG\n",
      "test_view.py": "import shop.views\n",
      "test_other.py": "",
    }, { "config/settings.py": "MY_FLAG = True\n" });
    assert.deepEqual(impact.affectedTests.map((test) => test.path), ["test_direct.py", "test_view.py"]);
  });

  for (const [module, source] of [
    ["config/test_settings.py", "from .settings import *\nDERIVED = not MY_FLAG\n"],
    ["config/production.py", "from . import settings\nDERIVED = not settings.MY_FLAG\n"],
  ] as const) {
    it("keeps the project when a second module derives a setting in " + module, async (t) => {
      const { impact } = await change(t, {
        "manage.py": manage,
        "config/__init__.py": "",
        "config/settings.py": "MY_FLAG = False\n",
        [module]: source,
        "diffci.json": declare(["config/settings.py", ["MY_FLAG"]]),
        "test_direct.py": reader + "assert settings.MY_FLAG\n",
        "test_derived.py": reader + "assert settings.DERIVED\n",
        "test_other.py": "",
      }, { "config/settings.py": "MY_FLAG = True\n" });
      assert.match(impact.fallbackReasons.join("\n"), /may derive settings/);
      assert.ok(impact.affectedTests.some((test) => test.path === "test_derived.py"));
      assert.ok(impact.affectedTests.some((test) => test.path === "test_other.py"));
    });
  }

  it("includes unowned tests and shared readers outside a nested project", async (t) => {
    const { impact } = await change(t, {
      "backend/manage.py": manage,
      "backend/config/settings.py": "MY_FLAG = False\n",
      "diffci.json": declare(["backend/config/settings.py", ["MY_FLAG"]]),
      "backend/test_direct.py": reader + "assert settings.MY_FLAG\n",
      "tests/test_root.py": reader + "assert settings.MY_FLAG\n",
      "common/__init__.py": "",
      "common/util.py": reader + "flag = settings.MY_FLAG\n",
      "tests/test_common.py": "import common.util\n",
      "tests/test_other.py": "",
    }, { "backend/config/settings.py": "MY_FLAG = True\n" });
    assert.deepEqual(impact.affectedTests.map((test) => test.path), ["backend/test_direct.py", "tests/test_common.py", "tests/test_root.py"]);
  });

  it("leaves an ordinary pytest settings module alone", async (t) => {
    const { impact } = await change(t, {
      "pytest.ini": "[pytest]\n",
      "settings.py": "MY_FLAG = False\n",
      "test_settings.py": "import settings\n",
      "test_other.py": "",
    }, { "settings.py": "MY_FLAG = True\n" });
    assert.deepEqual(impact.affectedTests.map((test) => test.path), ["test_settings.py"]);
    assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("\n"));
  });
});
