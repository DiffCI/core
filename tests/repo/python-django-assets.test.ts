// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { computeAnalysis } from "../../src/git/git-diff.js";
import type { ChangedFile, GitDelta } from "../../src/git/types.js";
import { pythonInterpreter } from "../../src/repo/adapters/python.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";

async function fixture(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "diffci-django-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const result = await buildDependencyGraph({ repoPath: root });
  assert.equal(result.integrity.criticalCount, 0);
  const inventory = new Set(Object.keys(files));
  const change = (path: string, changeType: "modified" | "deleted" = "modified") => {
    const changes: ChangedFile[] = [{ path, changeType }];
    const delta: GitDelta = {
      baseSha: "base", headSha: "head", files: changes, directories: [],
      summary: { total: 1, added: 0, modified: changeType === "modified" ? 1 : 0, deleted: changeType === "deleted" ? 1 : 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
      analysis: computeAnalysis(changes),
    };
    return new ImpactAnalyzer().analyze(delta, result, result.profile, { repositoryFiles: inventory, readRepositoryFile: (file) => files[file] });
  };
  return { graph: result.graph, profile: result.profile, change };
}

const manage = "from django.core.management import execute_from_command_line\n";

describe("Django app assets (#87)", { skip: pythonInterpreter(process.cwd()) ? false : "no Python 3 interpreter" }, () => {
  it("traces templates, static files and fixtures back to tests importing the owning app", async (t) => {
    const assets = ["shop/templates/shop/item.html", "shop/static/shop/icons/cart.svg", "shop/fixtures/env/items.json.gz"];
    const { graph, profile, change } = await fixture(t, {
      "manage.py": manage,
      "config/settings.py": "INSTALLED_APPS = ['shop', 'other']\n",
      "shop/__init__.py": "",
      "shop/views.py": "def item(): pass\n",
      "other/__init__.py": "",
      "other/templates/shop/item.html": "",
      "tests/test_shop.py": "from shop.views import item\n",
      "tests/test_other.py": "import other\n",
      ...Object.fromEntries(assets.map((path) => [path, ""])),
    });
    for (const path of assets) {
      assert.ok(graph.edges.some((edge) => edge.kind === "asset" && edge.to === path && edge.from === "shop/__init__.py"), path);
      assert.ok(graph.transitiveDependenciesOf("config/settings.py").includes(path), path);
      const impact = change(path);
      assert.deepEqual(impact.affectedAssets, [path]);
      assert.equal(impact.changedFiles[0]?.category, "asset");
      assert.ok(impact.affectedSourceFiles.includes("shop/__init__.py"), JSON.stringify(impact.affectedSourceFiles));
      assert.deepEqual(impact.affectedTests.map((test) => test.path), ["tests/test_shop.py"]);
      assert.ok(impact.fallbackRequired && impact.fallbackReasons.some((reason) => reason.includes("Django")));
      assert.deepEqual(planSelectiveTestCommands(profile, ["tests/test_shop.py"]).commands, []);
    }
  });

  it("uses AppConfig.name and keeps same-named apps in different projects separate", async (t) => {
    const { graph, change } = await fixture(t, {
      "one/manage.py": manage,
      "one/config/settings.py": "INSTALLED_APPS = ['registry.apps.ShopConfig']\n",
      "one/registry/apps.py": "from django.apps import AppConfig\nclass ShopConfig(AppConfig):\n    name = 'apps.shop'\n",
      "one/apps/shop/__init__.py": "",
      "one/apps/shop/templates/item.html": "",
      "one/registry/templates/item.html": "",
      "two/manage.py": manage,
      "two/config/settings.py": "INSTALLED_APPS = ['apps.shop']\n",
      "two/apps/shop/__init__.py": "",
      "two/apps/shop/templates/item.html": "",
      "apps/shop/__init__.py": "",
      "apps/shop/templates/item.html": "",
      "test_other.py": "",
    });
    for (const dir of ["one", "two"]) {
      const path = dir + "/apps/shop/templates/item.html";
      const assets = graph.transitiveDependenciesOf(dir + "/config/settings.py").filter((file) => file.endsWith(".html"));
      assert.deepEqual(assets, [path]);
      const reasons = change(path).fallbackReasons.filter((reason) => reason.includes("Django"));
      assert.equal(reasons.length, 1);
      assert.ok(reasons[0]?.includes(dir + "/manage.py"));
    }
  });

  it("reaches a nested backend from a shared namespace app's fixture at the repository root", async (t) => {
    const { graph, change } = await fixture(t, {
      "backend/manage.py": manage,
      "backend/config/settings.py": "INSTALLED_APPS = ['shared']\n",
      "shared/models.py": "class Item: pass\n",
      "shared/fixtures/items.xml": "",
      "test_other.py": "",
    });
    const path = "shared/fixtures/items.xml";
    assert.ok(graph.transitiveDependenciesOf("backend/config/settings.py").includes(path));
    const impact = change(path);
    assert.ok(impact.fallbackRequired && impact.fallbackReasons.some((reason) => /Django.*backend\/manage\.py/.test(reason)));
  });

  it("finds a fixture read by path without an import of the app", async (t) => {
    const path = "shared/fixtures/s.json";
    const { change } = await fixture(t, {
      "backend/manage.py": manage,
      "backend/settings.py": "INSTALLED_APPS = ['shared']\n",
      "shared/__init__.py": "",
      [path]: "[]",
      "tests/test_reader.py": "with open('shared/fixtures/s.json') as f: print(f.read())\n",
      "tests/test_other.py": "with open('other.json') as f: print(f.read())\n",
    });
    const impact = change(path);
    assert.deepEqual(impact.affectedTests.map((test) => test.path), ["tests/test_reader.py"]);
    assert.ok(impact.fallbackRequired);
  });

  it("covers a namespace app containing only templates without claiming a shadowed directory", async (t) => {
    const path = "theme/templates/layout.html";
    const { graph, change } = await fixture(t, {
      "backend/manage.py": manage,
      "backend/settings.py": "INSTALLED_APPS = ['theme', 'single']\n",
      [path]: "",
      "backend/single.py": "",
      "single/views.py": "",
      "single/templates/ignored.html": "",
      "test_other.py": "",
    });
    assert.deepEqual(graph.transitiveDependenciesOf("backend/settings.py").filter((file) => file.endsWith(".html")), [path]);
    assert.ok(change(path).fallbackReasons.some((reason) => reason.includes("Django")));
  });

  it("still reaches the backend when a shared app's last template is deleted", async (t) => {
    const { change } = await fixture(t, {
      "backend/manage.py": manage,
      "backend/config/settings.py": "INSTALLED_APPS = ['shared']\n",
      "shared/__init__.py": "",
      "shared/util.py": "value = 1\n",
      "test_util.py": "from shared.util import value\n",
      "test_other.py": "",
    });
    const impact = change("shared/templates/old.html", "deleted");
    assert.ok(impact.fallbackReasons.some((reason) => /Django.*backend\/manage\.py/.test(reason)));
    const unrelated = change("shared/util.py");
    assert.equal(unrelated.fallbackRequired, false, unrelated.fallbackReasons.join("; "));
    assert.deepEqual(unrelated.affectedTests.map((test) => test.path), ["test_util.py"]);
  });

  it("keeps a static JavaScript module visible to both Django and its JavaScript importers", async (t) => {
    const path = "shop/static/shop/cart.js";
    const { graph, change } = await fixture(t, {
      "manage.py": manage,
      "config/settings.py": "INSTALLED_APPS = ['shop']\n",
      "shop/__init__.py": "",
      [path]: "export const price = 5;\n",
      "test_shop.py": "import shop\n",
      "package.json": JSON.stringify({ name: "mixed", devDependencies: { vitest: "^3.0.0" }, scripts: { test: "vitest run" } }),
      "web/cart.test.js": "import { price } from '../shop/static/shop/cart.js';\nimport { test } from 'vitest';\ntest('cart', () => price);\n",
    });
    assert.deepEqual(graph.nodes.filter((node) => node.path === path).map((node) => node.isSource), [true]);
    assert.ok(graph.dependenciesOf("shop/__init__.py").includes(path));
    const impact = change(path);
    assert.deepEqual(impact.affectedTests.map((test) => test.path), ["test_shop.py", "web/cart.test.js"]);
    assert.ok(impact.fallbackRequired);
  });

  it("ignores uninstalled apps and unrelated directories and keeps a sibling pytest suite selective", async (t) => {
    const { graph, change } = await fixture(t, {
      "backend/manage.py": manage,
      "backend/settings.py": "INSTALLED_APPS = ['shop'] + load_more_apps()\n",
      "backend/shop/__init__.py": "",
      "backend/shop/tests/fixtures/data.json": "",
      "backend/shop/templates_backup/index.html": "",
      "backend/other/__init__.py": "",
      "backend/other/templates/index.html": "",
      "backend/static/site.css": "",
      "pytest.ini": "[pytest]\n",
      "lib.py": "amount = 5\n",
      "test_lib.py": "from lib import amount\n",
      "test_other.py": "",
    });
    assert.deepEqual(graph.edges.filter((edge) => edge.kind === "asset"), []);
    assert.ok(change("backend/other/templates/index.html").fallbackReasons.some((reason) => reason.includes("Django")));
    const impact = change("lib.py");
    assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
    assert.deepEqual(impact.affectedTests.map((test) => test.path), ["test_lib.py"]);
  });
});
