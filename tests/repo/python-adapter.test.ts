// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { declaredPythonDependencies, isPytestFile, parsePythonFiles, PYTHON_INTERPRETER_CANDIDATES, pythonAdapter, pythonInterpreter, readPytestSettings, pythonProjectRoots, resolvePythonGraph, type PythonFileImports, type PythonImportTarget } from "../../src/repo/adapters/python.js";
import { computeAnalysis } from "../../src/git/git-diff.js";
import type { ChangedFile, GitDelta } from "../../src/git/types.js";
import { buildDependencyGraph, classifyRepositoryProject } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";

const defaults = { pythonFiles: ["test_*.py", "*_test.py"], testpaths: [], pythonpath: [] };

describe("Python import resolution (2026-11-06)", () => {
  const files = [
    "src/shop/__init__.py", "src/shop/cart.py", "src/shop/pricing/__init__.py", "src/shop/pricing/tax.py",
    "tests/conftest.py", "tests/helpers.py", "tests/test_cart.py", "tests/unit/test_tax.py", "conftest.py",
  ];
  const parsed: Record<string, PythonFileImports> = {
    "src/shop/__init__.py": { imports: [] },
    "src/shop/cart.py": { imports: [["pricing.tax", 1, ["rate"]], ["json", 0, []]] },
    "src/shop/pricing/__init__.py": { imports: [] },
    "src/shop/pricing/tax.py": { imports: [] },
    "tests/conftest.py": { imports: [["pytest", 0, []]] },
    "tests/helpers.py": { imports: [] },
    "tests/test_cart.py": { imports: [["shop.cart", 0, ["Cart"]], ["helpers", 0, []]] },
    "tests/unit/test_tax.py": { imports: [["shop.pricing", 0, ["tax"]]] },
    "conftest.py": { imports: [] },
  };
  const tests = new Set(["tests/test_cart.py", "tests/unit/test_tax.py"]);

  it("resolves absolute, relative, package and from-imports, with the parents' __init__.py", () => {
    const { edges, blockers } = resolvePythonGraph(files, parsed, defaults, tests);
    assert.deepEqual(blockers, []);
    const from = (file: string) => edges.filter((edge) => edge.from === file).map((edge) => edge.to).sort();
    assert.deepEqual(from("src/shop/cart.py"), ["src/shop/pricing/__init__.py", "src/shop/pricing/tax.py"]);
    assert.deepEqual(from("tests/test_cart.py"), ["conftest.py", "src/shop/__init__.py", "src/shop/cart.py", "tests/conftest.py", "tests/helpers.py"]);
    assert.deepEqual(from("tests/unit/test_tax.py"), ["conftest.py", "src/shop/__init__.py", "src/shop/pricing/__init__.py", "src/shop/pricing/tax.py", "tests/conftest.py"]);
  });

  it("records computed imports for runner selection, while retaining parse blockers and scoping unresolved modules", () => {
    const { blockers, computedImportPaths, unresolved } = resolvePythonGraph(files, {
      ...parsed,
      "src/shop/cart.py": { imports: [["shop.gone", 0, []], ["requests", 0, []]], dynamic: true },
      "tests/helpers.py": { error: "SyntaxError" },
    }, defaults, tests);
    assert.deepEqual(computedImportPaths, ["src/shop/cart.py"]);
    assert.ok(blockers.some((b) => /could not be parsed \(SyntaxError\): tests\/helpers\.py/.test(b)));
    assert.deepEqual(unresolved, [{ importer: "src/shop/cart.py", reason: "Unresolved first-party Python import in src/shop/cart.py: shop.gone" }]);
    assert.ok(!blockers.some((b) => /requests/.test(b)));
  });

  it("only ignores an ImportError fallback when its protected import resolves", () => {
    const fallback: NonNullable<PythonFileImports["imports"]>[number] = ["prefect._experimental.bundles._zip_extractor", 0, [], {
      fallbackWhen: [["prefect.bundles._zip_extractor", 0, []]],
    }];
    const unresolved = resolvePythonGraph([
      "src/prefect/__init__.py",
      "src/prefect/bundles/__init__.py",
      "src/prefect/bundles/_zip_extractor.py",
      "src/prefect/execute.py",
      "src/prefect/missing.py",
    ], {
      "src/prefect/__init__.py": { imports: [] },
      "src/prefect/bundles/__init__.py": { imports: [] },
      "src/prefect/bundles/_zip_extractor.py": { imports: [] },
      "src/prefect/execute.py": { imports: [["prefect.bundles._zip_extractor", 0, []], fallback] },
      "src/prefect/missing.py": {
        imports: [
          ["prefect.not_there", 0, []],
          ["prefect.also_missing", 0, [], { fallbackWhen: [["prefect.not_there", 0, []]] }],
        ],
      },
    }, defaults, new Set()).unresolved;
    assert.deepEqual(unresolved, [
      { importer: "src/prefect/missing.py", reason: "Unresolved first-party Python import in src/prefect/missing.py: prefect.not_there" },
      { importer: "src/prefect/missing.py", reason: "Unresolved first-party Python import in src/prefect/missing.py: prefect.also_missing" },
    ]);
  });

  it("treats a missing fallback as optional once the protected modules exist, even for a class import (#416)", () => {
    const files = ["src/prefect/__init__.py", "src/prefect/bundles/__init__.py", "src/prefect/bundles/_zip_extractor.py", "src/prefect/bundles/execute.py", "src/prefect/legacy.py", "src/prefect/aws.py", "src/prefect/stale.py"];
    const parsed: Record<string, PythonFileImports> = Object.fromEntries(files.map((file) => [file, { imports: [] }]));
    const protectedImports: PythonImportTarget[] = [["prefect.bundles._zip_extractor", 0, ["ZipExtractor"]], ["prefect.bundles.execute", 0, ["execute_bundle"]]];
    parsed["src/prefect/aws.py"] = { imports: [
      ...protectedImports.map(([module, level, names]) => [module, level, names] as NonNullable<PythonFileImports["imports"]>[number]),
      ["prefect._experimental.bundles._zip_extractor", 0, ["ZipExtractor"], { fallbackWhen: protectedImports }],
      // A fallback that does resolve keeps its edge: a protected name may still be absent.
      ["prefect.legacy", 0, ["ZipExtractor"], { fallbackWhen: protectedImports }],
    ] };
    // The protected module itself is missing, so the fallback can run and stays a hole.
    parsed["src/prefect/stale.py"] = { imports: [["prefect._experimental.gone", 0, ["X"], { fallbackWhen: [["prefect.not_there", 0, ["X"]]] }]] };
    const graph = resolvePythonGraph(files, parsed, defaults, new Set());
    assert.deepEqual(graph.unresolved, [{ importer: "src/prefect/stale.py", reason: "Unresolved first-party Python import in src/prefect/stale.py: prefect._experimental.gone" }]);
    assert.ok(graph.edges.some((edge) => edge.from === "src/prefect/aws.py" && edge.to === "src/prefect/legacy.py"), JSON.stringify(graph.edges));
  });

  it("ignores an unresolved import under TYPE_CHECKING but keeps a resolved one (#416)", () => {
    const files = ["src/prefect_redis/__init__.py", "src/prefect_redis/tasks.py", "src/prefect_redis/client.py"];
    const graph = resolvePythonGraph(files, {
      "src/prefect_redis/__init__.py": { imports: [] },
      "src/prefect_redis/client.py": { imports: [] },
      "src/prefect_redis/tasks.py": { imports: [[".database", 1, ["RedisDatabase"], { typeChecking: true }], [".client", 1, ["Client"], { typeChecking: true }]] },
    }, defaults, new Set());
    assert.deepEqual(graph.unresolved, []);
    assert.ok(graph.edges.some((edge) => edge.from === "src/prefect_redis/tasks.py" && edge.to === "src/prefect_redis/client.py"), JSON.stringify(graph.edges));
  });
});

describe("pytest settings", () => {
  it("reads python_files, testpaths and pythonpath from pytest.ini or pyproject.toml", () => {
    const ini = readPytestSettings((path) => path === "pytest.ini" ? "[pytest]\npython_files = check_*.py\n    *_spec.py\ntestpaths = tests\n" : undefined);
    assert.deepEqual(ini, { pythonFiles: ["check_*.py", "*_spec.py"], testpaths: ["tests"], pythonpath: [] });
    const toml = readPytestSettings((path) => path === "pyproject.toml" ? "[project]\nname='x'\n[tool.pytest.ini_options]\ntestpaths = [\"tests\", \"integration\"]\npythonpath = \"lib\"\n" : undefined);
    assert.deepEqual(toml, { pythonFiles: ["test_*.py", "*_test.py"], testpaths: ["tests", "integration"], pythonpath: ["lib"] });
    assert.equal(readPytestSettings((path) => path === "pyproject.toml" ? "[tool.pytest.ini_options]\npython_files = some_function()\n" : undefined).unreadable, "pyproject.toml python_files");
    assert.ok(isPytestFile("tests/test_a.py", toml));
    assert.ok(!isPytestFile("scripts/test_a.py", toml));
    assert.ok(!isPytestFile("tests/helpers.py", toml));
  });
});

describe("pytest configuration file precedence (#159)", () => {
  it("uses pytest's defaults when pytest.ini has no [pytest] section, even if pyproject.toml has settings", () => {
    const files: Record<string, string> = {
      "pytest.ini": "# pytest configuration lives here\n",
      "pyproject.toml": "[tool.pytest.ini_options]\npython_files = [\"check_*.py\"]\n",
    };
    const settings = readPytestSettings((path) => files[path]);
    assert.deepEqual(settings, { pythonFiles: ["test_*.py", "*_test.py"], testpaths: [], pythonpath: [] });
    assert.ok(isPytestFile("test_x.py", settings));
    assert.ok(!isPytestFile("check_x.py", settings));
  });

  it("stops at an empty pytest.ini", () => {
    const files: Record<string, string> = { "pytest.ini": "", "tox.ini": "[pytest]\ntestpaths = integration\n" };
    assert.deepEqual(readPytestSettings((path) => files[path]).testpaths, []);
  });

  it("reads .pytest.ini, after pytest.ini and before pyproject.toml", () => {
    const hidden = readPytestSettings((path) => path === ".pytest.ini" ? "[pytest]\npython_files = check_*.py\n" : undefined);
    assert.deepEqual(hidden.pythonFiles, ["check_*.py"]);
    assert.ok(isPytestFile("check_x.py", hidden));
    const both = readPytestSettings((path) => ({ "pytest.ini": "[pytest]\ntestpaths = a\n", ".pytest.ini": "[pytest]\ntestpaths = b\n" } as Record<string, string>)[path]);
    assert.deepEqual(both.testpaths, ["a"]);
    const overToml = readPytestSettings((path) => ({ ".pytest.ini": "", "pyproject.toml": "[tool.pytest.ini_options]\ntestpaths = [\"c\"]\n" } as Record<string, string>)[path]);
    assert.deepEqual(overToml.testpaths, []);
  });

  it("detects a repository whose only pytest file is .pytest.ini as a Python project", () => {
    assert.ok(pythonAdapter.detect({ files: [".pytest.ini", "test_a.py"] } as never));
  });
});

describe("pyproject.toml pytest lists (#158)", () => {
  const toml = (body: string) => readPytestSettings((path) => path === "pyproject.toml" ? `[tool.pytest.ini_options]\n${body}` : undefined);

  it("ignores a comment that contains a bracket", () => {
    assert.deepEqual(toml('python_files = [\n  "test_*.py",  # see [docs]\n  "check_*.py",\n]\n').pythonFiles, ["test_*.py", "check_*.py"]);
  });

  it("ignores a plain comment between entries", () => {
    assert.deepEqual(toml('python_files = [\n  "test_*.py",  # unit\n  "check_*.py",\n]\n').pythonFiles, ["test_*.py", "check_*.py"]);
  });

  it("keeps a ] or , inside a quoted string", () => {
    assert.deepEqual(toml('testpaths = ["tests/[a]", "integration"]\n').testpaths, ["tests/[a]", "integration"]);
    assert.deepEqual(toml("testpaths = ['a,b', \"c # d\"]\n").testpaths, ["a,b", "c # d"]);
  });

  it("reads a multi-line list with a trailing comma", () => {
    const settings = toml('testpaths = [\n  "tests",\n  "integration",\n]\npythonpath = ["src"]\n');
    assert.deepEqual(settings.testpaths, ["tests", "integration"]);
    assert.deepEqual(settings.pythonpath, ["src"]);
    assert.equal(settings.unreadable, undefined);
  });

  it("marks lists it cannot read with certainty as unreadable instead of guessing", () => {
    for (const body of ['testpaths = ["a", 1]\n', 'testpaths = ["a", ["b"]]\n', 'testpaths = ["a",,"b"]\n', 'testpaths = ["a"\n', 'testpaths = ["""a"""]\n', 'testpaths = ["\\u0061"]\n']) {
      assert.equal(toml(body).unreadable, "pyproject.toml testpaths", body);
    }
  });
});

describe("pytest settings from tox.ini and setup.cfg (#161)", () => {
  it("reads python_files and testpaths from tox.ini [pytest], including a continued value", () => {
    const tox = readPytestSettings((path) => path === "tox.ini"
      ? "[tox]\nenvlist = py312\n\n[pytest]\npython_files = check_*.py\n    *_spec.py\ntestpaths = tests\n    integration\n\n[testenv]\ncommands = pytest\n"
      : undefined);
    assert.deepEqual(tox, { pythonFiles: ["check_*.py", "*_spec.py"], testpaths: ["tests", "integration"], pythonpath: [] });
    assert.ok(isPytestFile("integration/check_a.py", tox));
    assert.ok(!isPytestFile("integration/test_a.py", tox));
  });

  it("reads the same keys from setup.cfg [tool:pytest]", () => {
    const cfg = readPytestSettings((path) => path === "setup.cfg"
      ? "[metadata]\nname = x\n\n[tool:pytest]\npython_files = check_*.py\ntestpaths =\n    tests\n    integration\npythonpath = src\n"
      : undefined);
    assert.deepEqual(cfg, { pythonFiles: ["check_*.py"], testpaths: ["tests", "integration"], pythonpath: ["src"] });
  });

  it("skips a tox.ini without [pytest] in favour of setup.cfg", () => {
    const files: Record<string, string> = {
      "tox.ini": "[tox]\nenvlist = py312\n\n[testenv]\ncommands = pytest\n",
      "setup.cfg": "[tool:pytest]\ntestpaths = from_setup_cfg\n",
    };
    assert.deepEqual(readPytestSettings((path) => files[path]).testpaths, ["from_setup_cfg"]);
  });
});

// Only decides whether Python is available at all. Assertions use the interpreter the analysis recorded:
// a second probe can pick another launcher on Windows (#304).
const pythonAvailable = pythonInterpreter(process.cwd()) !== undefined;

describe("Python repositories end to end", { skip: pythonAvailable ? false : "no Python 3 interpreter on PATH" }, () => {
  function fixture(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "diffci-python-"));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    return root;
  }
  function delta(files: ChangedFile[]): GitDelta {
    return {
      baseSha: "base", headSha: "head", files, directories: [],
      summary: { total: files.length, added: 0, modified: files.length, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
      analysis: computeAnalysis(files),
    };
  }

  for (const [file, contents] of [
    ["manage.py", "from django.core.management import execute_from_command_line\nraise RuntimeError('never run manage.py')\n"],
    ["shop/wsgi.py", 'import os\nos.environ["DJANGO_SETTINGS_MODULE"] = "shop.settings"\n'],
    ["pytest.ini", "[pytest]\nDJANGO_SETTINGS_MODULE = shop.settings\n"],
    ["pyproject.toml", '[tool.pytest.ini_options]\nDJANGO_SETTINGS_MODULE = "shop.settings"\n'],
    ["setup.cfg", "[tool:pytest]\naddopts = --ds=shop.settings\n"],
    ["pytest.toml", "[pytest]\ndjango_find_project = false\n"],
  ] as const) {
    it("recognises Django from " + file + " and refuses an incomplete pytest plan (#87)", async () => {
      const root = fixture({
        [file]: contents,
        "shop/models.py": "class Product: pass\n",
        "shop/tests.py": "from django.test import TestCase\n",
        "tests/test_other.py": "",
      });
      try {
        assert.match(classifyRepositoryProject(root).reason, /Django/);
        const graph = await buildDependencyGraph({ repoPath: root });
        assert.deepEqual(graph.profile.testUniverse?.adapterRunners, ["Django"]);
        const impact = new ImpactAnalyzer().analyze(delta([{ path: "shop/models.py", changeType: "modified" }]), graph, graph.profile);
        assert.equal(impact.fallbackRequired, true);
        assert.ok(impact.fallbackReasons.some((reason) => reason.includes("Django") && reason.includes(file)), impact.fallbackReasons.join("; "));
        const plan = planSelectiveTestCommands(graph.profile, ["tests/test_other.py"]);
        assert.deepEqual(plan.commands, []);
        assert.match(plan.refusalReason ?? "", /Django/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it("detects Django with only manage.py and requirements.txt (#87)", async () => {
    const root = fixture({
      "manage.py": "from django.core.management import execute_from_command_line\n",
      "requirements.txt": "Django\n",
    });
    try {
      assert.match(classifyRepositoryProject(root).reason, /Django/);
      const graph = await buildDependencyGraph({ repoPath: root });
      const impact = new ImpactAnalyzer().analyze(delta([{ path: "manage.py", changeType: "modified" }]), graph, graph.profile);
      assert.equal(impact.fallbackRequired, true);
      assert.ok(impact.fallbackReasons.some((reason) => /Django.*manage\.py/.test(reason)), impact.fallbackReasons.join("; "));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("confines Django to each nested project and keeps a sibling web app selective (#87)", async () => {
    const root = fixture({
      "backend/manage.py": "import os\nos.environ.setdefault(\n    'DJANGO_SETTINGS_MODULE', 'shop.settings'\n)\n",
      "backend/shop/asgi.py": "import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'shop.settings')\n",
      "backend/shop/models.py": "class Product: pass\n",
      "backend/shop/tests.py": "from django.test import TestCase\n",
      "admin/pyproject.toml": '[tool.pytest.ini_options]\nDJANGO_SETTINGS_MODULE = "admin.settings"\n',
      "admin/test_users.py": "",
      "package.json": JSON.stringify({ name: "mixed", devDependencies: { vitest: "^3.0.0" }, scripts: { test: "vitest run" } }),
      "web/math.js": "export const value = 1;\n",
      "web/math.test.js": "import { value } from './math.js';\nimport { test } from 'vitest';\ntest('math', () => value);\n",
      "web/other.test.js": "import { test } from 'vitest';\ntest('other', () => {});\n",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const analyze = (path: string) => new ImpactAnalyzer().analyze(delta([{ path, changeType: "modified" }]), graph, graph.profile);
      for (const [path, file] of [["backend/shop/models.py", "backend/manage.py"], ["admin/test_users.py", "admin/pyproject.toml"]] as const) {
        const impact = analyze(path);
        assert.equal(impact.fallbackRequired, true);
        assert.ok(impact.fallbackReasons.some((reason) => reason.includes("Django") && reason.includes(file)), impact.fallbackReasons.join("; "));
      }
      assert.deepEqual(planSelectiveTestCommands(graph.profile, ["admin/test_users.py"]).commands, []);
      const web = analyze("web/math.js");
      assert.equal(web.fallbackRequired, false, web.fallbackReasons.join("; "));
      assert.deepEqual(web.affectedTests.map((test) => test.path), ["web/math.test.js"]);
      assert.equal(planSelectiveTestCommands(graph.profile, ["web/math.test.js"]).commands.length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects nested pytest-django beside an independently configured root pytest suite (#87)", async () => {
    const root = fixture({
      "pytest.ini": "[pytest]\n",
      "test_math.py": "def test_add(): assert 1 + 1 == 2\n",
      "backend/pytest.ini": "[pytest]\naddopts = -p pytest_django.plugin\n",
      "backend/test_orders.py": "",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const impact = new ImpactAnalyzer().analyze(delta([{ path: "backend/test_orders.py", changeType: "modified" }]), graph, graph.profile);
      assert.ok(impact.fallbackReasons.some((reason) => /Django.*backend\/pytest\.ini/.test(reason)), impact.fallbackReasons.join("; "));
      assert.deepEqual(graph.profile.pythonTests, ["test_math.py"]);
      assert.deepEqual(planSelectiveTestCommands(graph.profile, ["test_math.py"]).commands[0]?.args.slice(-3), ["-m", "pytest", "test_math.py"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("follows literal Django settings and included URL modules through the Python graph (#87)", async () => {
    const root = fixture({
      "manage.py": "import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'shop.settings')\n",
      "shop/__init__.py": "",
      "shop/settings.py": [
        "INSTALLED_APPS = ['catalog', 'shop.accounts.apps.AccountsConfig', 'django.contrib.admin']",
        "MIDDLEWARE = ('shop.middleware.LogRequest',)",
        "ROOT_URLCONF = 'shop.urls'",
        "AUTH_USER_MODEL = 'accounts.User'",
        "raise RuntimeError('settings must never run')",
      ].join("\n"),
      "shop/accounts/__init__.py": "",
      "shop/accounts/apps.py": "from django.apps import AppConfig\nclass AccountsConfig(AppConfig):\n    name = 'shop.accounts'\n",
      "shop/accounts/models.py": "class User: pass\n",
      "shop/middleware.py": "class LogRequest: pass\n",
      "shop/urls.py": "from django.urls import include, path\nurlpatterns = [path('', include('catalog.urls'))]\n",
      "catalog/__init__.py": "",
      "catalog/urls.py": "from . import views\n",
      "catalog/views.py": "def index(): pass\n",
      "tests/test_settings.py": "from shop import settings\n",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const direct = graph.graph.dependenciesOf("shop/settings.py");
      for (const file of ["catalog/__init__.py", "shop/accounts/apps.py", "shop/accounts/models.py", "shop/middleware.py", "shop/urls.py"]) {
        assert.ok(direct.includes(file), file + " missing from " + JSON.stringify(direct));
      }
      assert.ok(graph.graph.dependenciesOf("shop/urls.py").includes("catalog/urls.py"));
      assert.ok(graph.graph.transitiveDependenciesOf("tests/test_settings.py").includes("catalog/views.py"));
      const impact = new ImpactAnalyzer().analyze(delta([{ path: "catalog/views.py", changeType: "modified" }]), graph, graph.profile);
      assert.ok(impact.affectedTests.some((test) => test.path === "tests/test_settings.py"));
      assert.ok(impact.fallbackRequired && impact.fallbackReasons.some((reason) => reason.includes("Django")));
      assert.deepEqual(planSelectiveTestCommands(graph.profile, ["tests/test_settings.py"]).commands, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses an explicit AppConfig label for AUTH_USER_MODEL without treating it as a module (#87)", async () => {
    const root = fixture({
      "pytest.ini": "[pytest]\nDJANGO_SETTINGS_MODULE = config.settings\n",
      "config/settings.py": "INSTALLED_APPS = ['store.people.apps.PeopleConfig']\nAUTH_USER_MODEL = 'members.Person'\n",
      "store/people/apps.py": "from django.apps import AppConfig\nclass PeopleConfig(AppConfig):\n    name = 'store.people'\n    label = 'members'\n",
      "store/people/models/__init__.py": "from .person import Person\n",
      "store/people/models/person.py": "class Person: pass\n",
      "members/models.py": "",
      "members/Person.py": "",
    });
    try {
      const { graph } = await buildDependencyGraph({ repoPath: root });
      const direct = graph.dependenciesOf("config/settings.py");
      assert.ok(direct.includes("store/people/models/__init__.py"), JSON.stringify(direct));
      assert.ok(graph.transitiveDependenciesOf("config/settings.py").includes("store/people/models/person.py"));
      assert.ok(!direct.some((file) => file.startsWith("members/")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves Django settings and aliased includes in the owning backend only (#87)", async () => {
    const root = fixture({
      "one/manage.py": "import django.core.management\n",
      "one/config/settings.py": "ROOT_URLCONF: str = 'config.urls'\n",
      "one/config/urls.py": "from django.urls import include as mount\nmount('store.urls')\n",
      "one/store/urls.py": "",
      "two/manage.py": "import django.core.management\n",
      "two/config/settings.py": "ROOT_URLCONF = 'config.urls'\n",
      "two/config/urls.py": "import django.urls as routes\nroutes.include('store.urls')\n",
      "two/store/urls.py": "",
      "config/urls.py": "",
      "store/urls.py": "",
      "tools/settings.py": "ROOT_URLCONF = 'config.urls'\n",
      "tools/routes.py": "from django.urls import include\ninclude('store.urls')\n",
    });
    try {
      const { graph } = await buildDependencyGraph({ repoPath: root });
      for (const dir of ["one", "two"]) {
        assert.deepEqual(graph.dependenciesOf(dir + "/config/settings.py"), [dir + "/config/urls.py"]);
        assert.deepEqual(graph.dependenciesOf(dir + "/config/urls.py"), [dir + "/store/urls.py"]);
      }
      assert.deepEqual(graph.dependenciesOf("tools/settings.py"), []);
      assert.deepEqual(graph.dependenciesOf("tools/routes.py"), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads the app, configuration and models for literal lists, concatenation and += (#87)", async () => {
    const root = fixture({
      "manage.py": "import django.core.management\n",
      "settings.py": "INSTALLED_APPS = ['shop'] + ['orders']\nINSTALLED_APPS += ['shipping']\n",
      "shop/__init__.py": "",
      "shop/apps.py": "",
      "shop/models.py": "",
      "orders/__init__.py": "",
      "orders/models/__init__.py": "",
      "shipping/__init__.py": "",
      "shipping/models.py": "",
    });
    try {
      const { graph } = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.dependenciesOf("settings.py").sort(), [
        "orders/__init__.py", "orders/models/__init__.py", "shipping/__init__.py", "shipping/models.py",
        "shop/__init__.py", "shop/apps.py", "shop/models.py",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps namespace package includes local even when another Django project provides a missing module (#87)", async () => {
    const root = fixture({
      "backend/manage.py": "import django.core.management\n",
      "backend/apps/shop/__init__.py": "",
      "backend/apps/shop/urls.py": "from django.urls import include\ninclude('apps.shop.public')\ninclude('apps.shop.private')\n",
      "backend/apps/shop/public.py": "",
      "other/manage.py": "import django.core.management\n",
      "other/pyproject.toml": "[project]\nname = 'other'\n",
      "other/apps/shop/__init__.py": "",
      "other/apps/shop/urls.py": "from django.urls import include\ninclude('apps.shop.public')\n",
      "other/apps/shop/public.py": "",
      "other/apps/shop/private.py": "",
    });
    try {
      const { graph } = await buildDependencyGraph({ repoPath: root });
      for (const dir of ["backend", "other"]) {
        const files = graph.dependenciesOf(dir + "/apps/shop/urls.py");
        assert.ok(files.includes(dir + "/apps/shop/public.py"), JSON.stringify(files));
        assert.ok(files.every((file) => file.startsWith(dir + "/")), JSON.stringify(files));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("follows the URL module in a namespaced Django include tuple (#87)", async () => {
    const root = fixture({
      "manage.py": "import django.core.management\n",
      "config/urls.py": "from django.urls import include\nurlpatterns = [include(('shop.urls', 'store'), namespace='store')]\n",
      "shop/urls.py": "",
      "store.py": "",
    });
    try {
      const { graph } = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.dependenciesOf("config/urls.py"), ["shop/urls.py"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires full validation when a nested Django project uses an app at the repository root (#87)", async () => {
    const root = fixture({
      "backend/manage.py": "import django.core.management\n",
      "backend/config/settings.py": "INSTALLED_APPS = ['shared']\n",
      "shared/models.py": "class Product: pass\n",
      "tests/test_other.py": "",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.ok(graph.graph.dependenciesOf("backend/config/settings.py").includes("shared/models.py"));
      const impact = new ImpactAnalyzer().analyze(delta([{ path: "shared/models.py", changeType: "modified" }]), graph, graph.profile);
      assert.ok(impact.fallbackRequired && impact.fallbackReasons.some((reason) => /Django.*backend\/manage\.py/.test(reason)), impact.fallbackReasons.join("; "));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves an ambiguous user model label unresolved instead of importing a same-named package (#87)", async () => {
    const root = fixture({
      "manage.py": "import django.core.management\n",
      "settings.py": "INSTALLED_APPS = ['a.accounts', 'b.accounts']\nAUTH_USER_MODEL = 'accounts.User'\n",
      "a/accounts/models.py": "",
      "b/accounts/models.py": "",
      "accounts/models.py": "",
      "accounts/User.py": "",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const files = graph.graph.dependenciesOf("settings.py");
      assert.ok(!files.some((file) => file.startsWith("accounts/")), JSON.stringify(files));
      assert.ok(graph.adapterBlockers?.some((reason) => /ambiguous.*accounts/i.test(reason)), JSON.stringify(graph.adapterBlockers));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves computed Django targets under full validation and ignores unrelated include functions (#87)", async () => {
    const root = fixture({
      "pytest.ini": "[pytest]\nDJANGO_SETTINGS_MODULE = shop.settings\n",
      "shop/settings.py": "ROOT_URLCONF = get_urls()\nMIDDLEWARE = [build_middleware()]\n",
      "shop/urls.py": "from django.urls import include\ninclude(choose_urlconf())\n",
      "shop/other.py": "def include(name): pass\ninclude('shop.unrelated')\nother.include('shop.unrelated')\n",
      "shop/unrelated.py": "",
      "tests/test_other.py": "",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.graph.dependenciesOf("shop/other.py"), []);
      const impact = new ImpactAnalyzer().analyze(delta([{ path: "shop/unrelated.py", changeType: "modified" }]), graph, graph.profile);
      assert.ok(impact.fallbackRequired && impact.fallbackReasons.some((reason) => reason.includes("Django")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores an unrelated standalone manage.py (#87)", () => {
    const root = fixture({ "manage.py": "print('manage files')\n", "requirements.txt": "click\n" });
    try {
      assert.equal(classifyRepositoryProject(root).capable, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves a plain pytest project selective despite inactive Django settings and an unrelated manage.py (#87)", async () => {
    const root = fixture({
      "manage.py": "# from django.core.management import execute_from_command_line\nprint('DJANGO_SETTINGS_MODULE')\n",
      "pytest.ini": "[pytest]\n# DJANGO_SETTINGS_MODULE = ignored\n",
      "pyproject.toml": '[tool.pytest.ini_options]\nDJANGO_SETTINGS_MODULE = "shadowed.settings"\n',
      "setup.cfg": "[metadata]\nDJANGO_SETTINGS_MODULE = ignored\n",
      ".venv/bin/manage.py": "import django.core.management\n",
      "src/shop.py": "price = 1\n",
      "tests/test_shop.py": "from shop import price\n",
      "tests/test_other.py": "",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const impact = new ImpactAnalyzer().analyze(delta([{ path: "src/shop.py", changeType: "modified" }]), graph, graph.profile);
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
      assert.deepEqual(impact.affectedTests.map((test) => test.path), ["tests/test_shop.py"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("selects the pytest files a change reaches and runs them with the interpreter it found", async () => {
    const root = fixture({
      "pyproject.toml": "[project]\nname = \"shop\"\n[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n",
      "src/shop/__init__.py": "",
      "src/shop/cart.py": "from .pricing import total\n\nclass Cart:\n    pass\n",
      "src/shop/pricing.py": "def total(items):\n    return sum(items)\n",
      "src/shop/emails.py": "import smtplib\n",
      "tests/test_cart.py": "from shop.cart import Cart\n\ndef test_cart():\n    assert Cart\n",
      "tests/test_pricing.py": "from shop.pricing import total\n\ndef test_total():\n    assert total([1, 2]) == 3\n",
      "tests/test_emails.py": "import shop.emails\n\ndef test_emails():\n    pass\n",
    });
    try {
      assert.deepEqual(classifyRepositoryProject(root), { capable: true, reason: "Python project tested with pytest (file-level import analysis)" });
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers ?? [], [], JSON.stringify(graph.adapterBlockers));
      assert.deepEqual(graph.profile.pythonTests, ["tests/test_cart.py", "tests/test_emails.py", "tests/test_pricing.py"]);
      const analyze = (files: ChangedFile[]) => new ImpactAnalyzer().analyze(delta(files), graph, graph.profile, { repositoryFiles: new Set(graph.graph.nodes.map((node) => node.path)) });

      const pricing = analyze([{ path: "src/shop/pricing.py", changeType: "modified" }]);
      assert.equal(pricing.fallbackRequired, false, pricing.fallbackReasons.join("; "));
      assert.deepEqual(pricing.affectedTests.map((t) => t.path), ["tests/test_cart.py", "tests/test_pricing.py"]);
      const plan = planSelectiveTestCommands(graph.profile, pricing.affectedTests.map((t) => t.path));
      const interpreter = graph.profile.pythonInterpreter;
      assert.ok(interpreter, "the analysis records the interpreter it found");
      assert.ok(PYTHON_INTERPRETER_CANDIDATES.some((candidate) => candidate.join(" ") === interpreter.join(" ")), `unexpected interpreter ${interpreter.join(" ")}`);
      // No adapter blockers above: this interpreter already ran the import analysis, so it is a working Python 3.
      assert.deepEqual(plan.commands, [{ executable: interpreter[0], args: [...interpreter.slice(1), "-m", "pytest", "tests/test_cart.py", "tests/test_pricing.py"] }]);
      // The runner follows whatever the analysis recorded, including the Windows launcher.
      const launcher = planSelectiveTestCommands({ ...graph.profile, pythonInterpreter: ["py", "-3"] }, ["tests/test_cart.py"]);
      assert.deepEqual(launcher.commands, [{ executable: "py", args: ["-3", "-m", "pytest", "tests/test_cart.py"] }]);

      const emails = analyze([{ path: "src/shop/emails.py", changeType: "modified" }]);
      assert.deepEqual(emails.affectedTests.map((t) => t.path), ["tests/test_emails.py"]);

      const project = analyze([{ path: "pyproject.toml", changeType: "modified" }]);
      assert.equal(project.fallbackRequired, true, "a changed pyproject.toml runs everything");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const [config, contents, folder = "engine"] of [
    ["pyproject.toml", '[tool.setuptools]\npackage-dir = { "" = "py" }\n'],
    ["pyproject.toml", "[tool.setuptools.package-dir]\n'' = './py/'\n"],
    ["pyproject.toml", '[tool.setuptools.packages.find]\nwhere = [\n  "other", # more roots\n  "py",\n]\n'],
    ["setup.cfg", "[options]\npackage_dir =\n    = py\n"],
    ["setup.cfg", "[options.packages.find]\nwhere = py\n"],
    ["setup.py", "setuptools.setup(package_dir={'': 'py'})\nraise RuntimeError('must not execute')\n"],
    ["setup.py", "setup(package_dir={'engine': 'py/renamed'})\n", "renamed"],
    ["sdk/pyproject.toml", '[tool.setuptools]\npackage-dir = { "" = "py" }\n'],
  ]) {
    it("follows a package initializer through " + config + " " + contents.split("\n")[0] + " (#553)", async () => {
      const dir = (config.startsWith("sdk/") ? "sdk/py/" : "py/") + folder;
      const compiler = dir + "/dynamo/_compiler.py";
      const root = fixture({
        "pytest.ini": "[pytest]\n",
        [config]: contents,
        [dir + "/__init__.py"]: "from . import dynamo\n",
        [dir + "/dynamo/__init__.py"]: "from ._compiler import compile\n",
        [compiler]: "def compile(): pass\n",
        "tests/test_models.py": "import engine as trt\n",
        "tests/test_other.py": "import unrelated\n",
      });
      try {
        const graph = await buildDependencyGraph({ repoPath: root });
        const impact = new ImpactAnalyzer().analyze(delta([{ path: compiler, changeType: "modified" }]), graph, graph.profile);
        assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
        assert.deepEqual(impact.affectedTests.map((test) => test.path), ["tests/test_models.py"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  for (const [name, subpackage] of [["logging", "app/logging"], ["redis", "app/integrations/redis"]]) {
    it("keeps import " + name + " external beside the subpackage " + subpackage + " (#553)", async () => {
      const root = fixture({
        "pyproject.toml": '[project]\nname = "app"\ndependencies = ["redis>=5"]\n',
        "app/__init__.py": "",
        "app/integrations/__init__.py": "",
        [subpackage + "/__init__.py"]: "",
        "app/service.py": "import " + name + "\n",
        "tests/test_service.py": "from app import service\n",
        "tests/test_other.py": "",
      });
      try {
        const graph = await buildDependencyGraph({ repoPath: root });
        const impact = new ImpactAnalyzer().analyze(delta([{ path: "app/service.py", changeType: "modified" }]), graph, graph.profile);
        assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
        assert.deepEqual(impact.affectedTests.map((test) => test.path), ["tests/test_service.py"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it("falls back for changes in a package missing the imported module or in its importer, and keeps unrelated changes selective (#553)", async () => {
    const root = fixture({
      "setup.py": "setup(package_dir={'': choose_root()})\n",
      "custom/engine/__init__.py": "",
      "custom/engine/compiler.py": "",
      "alternate/engine/__init__.py": "",
      "tests/test_models.py": "from engine._generated import compile\nimport external\n",
      "other/util.py": "",
      "other/test_util.py": "import util\n",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const analyze = (path: string) => new ImpactAnalyzer().analyze(delta([{ path, changeType: "modified" }]), graph, graph.profile);
      for (const path of ["custom/engine/compiler.py", "alternate/engine/__init__.py", "tests/test_models.py"]) {
        const impact = analyze(path);
        assert.equal(impact.fallbackRequired, true, path);
        assert.ok(impact.fallbackReasons.includes("Unresolved first-party Python import in tests/test_models.py: engine._generated"), impact.fallbackReasons.join("; "));
      }
      assert.equal(graph.scopedAdapterBlockers?.length, 1, "a genuinely external import adds no blocker");
      const other = analyze("other/util.py");
      assert.equal(other.fallbackRequired, false, other.fallbackReasons.join("; "));
      assert.deepEqual(other.affectedTests.map((test) => test.path), ["other/test_util.py"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Poetry's `from` is one of many settings DiffCI doesn't read; the import itself names the file.
  const poetry = '[tool.poetry]\npackages = [{ include = "shop", from = "lib" }]\n';
  for (const [layout, files, changed] of [
    ["a package", { "lib/shop/__init__.py": "", "lib/shop/cart.py": "", "tests/test_a.py": "from shop.cart import total\n" }, "lib/shop/cart.py"],
    ["a package's initializer", { "lib/shop/__init__.py": "", "lib/shop/cart.py": "", "tests/test_a.py": "from shop.cart import total\n" }, "lib/shop/__init__.py"],
    ["a namespace package", { "lib/shop/cart.py": "", "tests/test_a.py": "from shop.cart import total\n" }, "lib/shop/cart.py"],
    ["a module named by from-import", { "lib/shop/cart.py": "", "tests/test_a.py": "from shop import cart\n" }, "lib/shop/cart.py"],
    ["a single module", { "lib/cart.py": "", "tests/test_a.py": "import cart\n" }, "lib/cart.py"],
    ["every possible root", { "lib/cart.py": "", "other/cart.py": "", "tests/test_a.py": "import cart\n" }, "other/cart.py"],
    ["an indirect import", { "lib/shop/cart.py": "from shop.price import total\n", "lib/shop/price.py": "", "tests/test_a.py": "import shop.cart\n" }, "lib/shop/price.py"],
  ] as Array<[string, Record<string, string>, string]>) {
    it("selects the importer of " + layout + " under a root it can't infer: " + changed + " (#553)", async () => {
      const root = fixture({ "pyproject.toml": poetry, "tests/test_b.py": "import external\n", ...files });
      try {
        const graph = await buildDependencyGraph({ repoPath: root });
        const impact = new ImpactAnalyzer().analyze(delta([{ path: changed, changeType: "modified" }]), graph, graph.profile);
        assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
        assert.deepEqual(impact.affectedTests.map((test) => test.path), ["tests/test_a.py"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  for (const lookalike of ["examples/logging/__init__.py", "tests/logging/__init__.py", "examples/redis/__init__.py", "scripts/redis.py"]) {
    it("stays selective beside " + lookalike + ", named like an installed module (#553)", async () => {
      const root = fixture({
        "pyproject.toml": '[project]\nname = "app"\ndependencies = ["redis>=5"]\n',
        "app/__init__.py": "",
        "app/service.py": "import logging\nimport redis\n",
        "tests/test_service.py": "from app import service\n",
        "tests/test_other.py": "",
        [lookalike]: "",
      });
      try {
        const graph = await buildDependencyGraph({ repoPath: root });
        const impact = new ImpactAnalyzer().analyze(delta([{ path: "app/service.py", changeType: "modified" }]), graph, graph.profile);
        assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("; "));
        assert.deepEqual(impact.affectedTests.map((test) => test.path), ["tests/test_service.py"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it("keeps Prefect-style optional and generated imports from blocking unrelated pytest changes (#391)", async () => {
    const root = fixture({
      ".gitignore": "src/integrations/*/**/_version.py\n",
      "pyproject.toml": "[project]\nname = \"prefect-like\"\n[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n",
      "src/prefect/__init__.py": "",
      "src/prefect/bundles/__init__.py": "",
      "src/prefect/bundles/_zip_extractor.py": "def extract():\n    return 1\n",
      "src/integrations/prefect-aws/prefect_aws/bundles/execute.py": "try:\n    from prefect.bundles import _zip_extractor\nexcept ImportError:\n    from prefect._experimental.bundles import _zip_extractor\n",
      "src/integrations/prefect-azure/prefect_azure/__init__.py": "from ._version import __version__\n",
      "src/integrations/prefect-redis/prefect_redis/tasks.py": "from .database import database\n",
      "tests/test_zip.py": "from prefect.bundles import _zip_extractor\n\ndef test_zip():\n    assert _zip_extractor\n",
      "tests/test_exceptions.py": "import pytest\n\nwith pytest.raises(ModuleNotFoundError):\n    import prefect.foo\n",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const missingDatabase = "Unresolved relative import in src/integrations/prefect-redis/prefect_redis/tasks.py: .database";
      assert.deepEqual(graph.adapterBlockers ?? [], [], JSON.stringify(graph.adapterBlockers));
      assert.deepEqual(graph.scopedAdapterBlockers, [{
        reason: missingDatabase,
        directories: ["src/integrations/prefect-redis/prefect_redis"],
      }]);
      const analyze = (path: string) => new ImpactAnalyzer().analyze(delta([{ path, changeType: "modified" }]), graph, graph.profile, {
        repositoryFiles: new Set(graph.graph.nodes.map((node) => node.path)),
      });

      const coreChange = analyze("src/prefect/bundles/_zip_extractor.py");
      assert.equal(coreChange.fallbackRequired, false, coreChange.fallbackReasons.join("; "));
      assert.deepEqual(coreChange.affectedTests.map((test) => test.path), ["tests/test_zip.py"]);

      const brokenPackageChange = analyze("src/integrations/prefect-redis/prefect_redis/tasks.py");
      assert.equal(brokenPackageChange.fallbackRequired, true);
      assert.ok(brokenPackageChange.fallbackReasons.includes(missingDatabase), brokenPackageChange.fallbackReasons.join("; "));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("parses Prefect's class-import fallback and TYPE_CHECKING imports without a blocker (#416)", async () => {
    const root = fixture({
      "pyproject.toml": ["[project]", "name = \"prefect-416\"", "[tool.pytest.ini_options]", "testpaths = [\"tests\"]", ""].join("\n"),
      "src/prefect/__init__.py": "",
      "src/prefect/bundles/__init__.py": "",
      "src/prefect/bundles/_zip_extractor.py": ["class ZipExtractor:", "    pass", ""].join("\n"),
      "src/prefect/bundles/execute.py": ["def execute_bundle():", "    return 1", ""].join("\n"),
      "src/integrations/prefect-aws/prefect_aws/bundles/execute.py": [
        "try:",
        "    from prefect.bundles._zip_extractor import ZipExtractor",
        "    from prefect.bundles.execute import execute_bundle",
        "except ImportError:",
        "    from prefect._experimental.bundles._zip_extractor import ZipExtractor",
        "",
      ].join("\n"),
      "src/integrations/prefect-redis/prefect_redis/__init__.py": "",
      "src/integrations/prefect-redis/prefect_redis/tasks.py": [
        "from typing import TYPE_CHECKING",
        "import typing",
        "if TYPE_CHECKING:",
        "    from .database import RedisDatabase",
        "if typing.TYPE_CHECKING:",
        "    from .other import Other",
        "else:",
        "    from .runtime_missing import Missing",
        "",
      ].join("\n"),
      "tests/test_zip.py": ["from prefect.bundles._zip_extractor import ZipExtractor", "", "def test_zip():", "    assert ZipExtractor", ""].join("\n"),
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers ?? [], [], JSON.stringify(graph.adapterBlockers));
      // Only the else branch of TYPE_CHECKING runs, so its missing import is still a hole.
      assert.deepEqual((graph.scopedAdapterBlockers ?? []).map((blocker) => blocker.reason), ["Unresolved relative import in src/integrations/prefect-redis/prefect_redis/tasks.py: .runtime_missing"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps mixed handlers and unproved from-import fallbacks conservative (#391)", async () => {
    const root = fixture({
      "pyproject.toml": "[project]\nname = \"prefect-fallback-safety\"\n[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n",
      "src/prefect/__init__.py": "",
      "src/prefect/bundles/__init__.py": "",
      "src/prefect/bundles/_zip_extractor.py": "",
      "src/prefect/package_only.py": "",
      "src/integrations/prefect-mixed/prefect_mixed/execute.py": "try:\n    from prefect.bundles import _zip_extractor\nexcept (ImportError, OSError):\n    from prefect._experimental.bundles import _zip_extractor\n",
      "src/integrations/prefect-leaf/prefect_leaf/execute.py": "try:\n    from prefect.package_only import missing_leaf\nexcept ImportError:\n    from prefect._legacy import missing_leaf\n",
      "tests/test_zip.py": "from prefect.bundles import _zip_extractor\n\ndef test_zip():\n    assert _zip_extractor\n",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const mixedHandler = "Unresolved first-party Python import in src/integrations/prefect-mixed/prefect_mixed/execute.py: prefect._experimental.bundles";
      // Since #416 a missing fallback is optional once its protected module exists, whatever names it imports.
      assert.deepEqual(graph.adapterBlockers ?? [], [], JSON.stringify(graph.adapterBlockers));
      const scoped = new Map((graph.scopedAdapterBlockers ?? []).map(({ reason, directories }) => [reason, directories]));
      assert.equal(scoped.size, 1, JSON.stringify(graph.scopedAdapterBlockers));
      assert.deepEqual(scoped.get(mixedHandler), ["src/integrations/prefect-mixed/prefect_mixed"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still selects a JavaScript test that runs a Python script by name", async () => {
    const root = fixture({
      "package.json": JSON.stringify({ name: "mixed", devDependencies: { vitest: "^3.0.0" }, scripts: { test: "vitest run" } }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" }, include: ["src", "test"] }),
      "pyproject.toml": "[tool.ruff]\nline-length = 100\n",
      "src/index.ts": "export const one = 1;\n",
      "test/build.test.ts": "import { execFileSync } from 'node:child_process';\nimport { test } from 'vitest';\ntest('build', () => { execFileSync('python', ['scripts/build.py']); });\n",
      "scripts/build.py": "print('built')\n",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const files = new Set([...graph.graph.nodes.map((node) => node.path), "test/build.test.ts", "scripts/build.py", "package.json"]);
      const read = (path: string) => { try { return readFileSync(join(root, path), "utf8"); } catch { return undefined; } };
      const result = new ImpactAnalyzer().analyze(delta([{ path: "scripts/build.py", changeType: "modified" }]), graph, graph.profile, { repositoryFiles: files, readRepositoryFile: read });
      assert.ok(result.affectedTests.some((t) => t.path === "test/build.test.ts"), JSON.stringify({ tests: result.affectedTests.map((t) => t.path), fallback: result.fallbackReasons }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not let an unreachable computed import force pytest full, and always selects a test that reaches one", async () => {
    const root = fixture({
      "pyproject.toml": "[project]\nname = \"computed\"\n[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n",
      "src/app.py": "def value():\n    return 1\n",
      "src/loader.py": "import importlib\n\ndef load(name):\n    return importlib.import_module(name)\n",
      "benches/bench_import.py": "import importlib\npackage = \"app\"\nimportlib.import_module(package)\n",
      "tests/test_app.py": "from app import value\n\ndef test_value():\n    assert value() == 1\n",
      "tests/test_loader.py": "from loader import load\n\ndef test_loader():\n    assert load(\"app\").value() == 1\n",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers ?? [], [], JSON.stringify(graph.adapterBlockers));
      assert.deepEqual(graph.unresolved.filter((entry) => entry.computed).map((entry) => entry.importer).sort(), ["benches/bench_import.py", "src/loader.py"]);
      const analyze = (path: string) => new ImpactAnalyzer().analyze(delta([{ path, changeType: "modified" }]), graph, graph.profile, {
        repositoryFiles: new Set(graph.graph.nodes.map((node) => node.path)),
      });

      const sourceChange = analyze("src/app.py");
      assert.equal(sourceChange.fallbackRequired, false, sourceChange.fallbackReasons.join("; "));
      assert.deepEqual(sourceChange.affectedTests.map((test) => test.path), ["tests/test_app.py", "tests/test_loader.py"]);
      assert.ok(sourceChange.evidence.some((entry) => entry.reason === "COMPUTED_IMPORT" && entry.changedFile === "src/loader.py"), JSON.stringify(sourceChange.evidence));

      const benchmarkChange = analyze("benches/bench_import.py");
      assert.equal(benchmarkChange.fallbackRequired, false, benchmarkChange.fallbackReasons.join("; "));
      assert.ok(benchmarkChange.evidence.some((entry) => entry.reason === "COMPUTED_IMPORT" && entry.changedFile === "benches/bench_import.py" && /0 test/.test(entry.message)), JSON.stringify(benchmarkChange.evidence));
      assert.ok(!benchmarkChange.affectedTests.some((test) => test.evidence.some((entry) => entry.changedFile === "benches/bench_import.py")), JSON.stringify(benchmarkChange.affectedTests));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("scopes a Python computed import to changes Python can load: not unnamed TypeScript-only changes (#461)", async () => {
    // dify's shape: api/ is a pytest project whose tests reach an importlib loader, web/ a TypeScript app.
    const root = fixture({
      "package.json": JSON.stringify({ name: "dify", private: true, workspaces: ["web"] }),
      "api/pyproject.toml": "[project]\nname = \"api\"\n[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n",
      "api/core/__init__.py": "",
      "api/core/loader.py": "import importlib\n\ndef load(name):\n    return importlib.import_module(name)\n",
      "api/core/assets.py": "TEMPLATE = \"web/components/named.ts\"\n",
      "api/core/models.py": "def value():\n    return 1\n",
      "api/config.yaml": "debug: false\n",
      "api/tests/test_loader.py": "from core.loader import load\n\ndef test_loader():\n    assert load(\"core.models\").value() == 1\n",
      "web/package.json": JSON.stringify({ name: "web", private: true, scripts: { test: "vitest run" }, devDependencies: { vitest: "^3.0.0" } }),
      "web/tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react-jsx", module: "esnext", moduleResolution: "bundler" } }),
      "web/components/button.tsx": "export function Button() { return <button />; }\n",
      "web/components/button.test.tsx": "import { Button } from \"./button\";\nimport { test } from \"vitest\";\ntest(\"button\", () => { Button(); });\n",
      "web/components/named.ts": "export const named = 1;\n",
      "web/i18n/en.json": "{\"hello\": \"Hello\"}\n",
    });
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.unresolved.filter((entry) => entry.computed).map((entry) => entry.importer), ["api/core/loader.py"]);
      const repositoryFiles = new Set(Object.keys({
        "package.json": 0, "api/pyproject.toml": 0, "api/core/__init__.py": 0, "api/core/loader.py": 0, "api/core/assets.py": 0, "api/core/models.py": 0,
        "api/config.yaml": 0, "api/tests/test_loader.py": 0, "web/package.json": 0, "web/tsconfig.json": 0, "web/components/button.tsx": 0,
        "web/components/button.test.tsx": 0, "web/components/named.ts": 0, "web/i18n/en.json": 0,
      }));
      const analyze = (paths: string[], read = true) => new ImpactAnalyzer().analyze(delta(paths.map((path) => ({ path, changeType: "modified" }))), graph, graph.profile, {
        repositoryFiles,
        ...(read ? { readRepositoryFile: (path: string) => { try { return readFileSync(join(root, path), "utf8"); } catch { return undefined; } } } : {}),
      });
      const pytestViaComputed = (result: ReturnType<typeof analyze>) => result.affectedTests.some((test) => test.path === "api/tests/test_loader.py" && test.reasons.includes("COMPUTED_IMPORT"));

      const webOnly = analyze(["web/components/button.tsx"]);
      assert.ok(!pytestViaComputed(webOnly), JSON.stringify(webOnly.affectedTests));
      assert.ok(webOnly.affectedTests.some((test) => test.path === "web/components/button.test.tsx"), JSON.stringify(webOnly.affectedTests));
      assert.ok(webOnly.evidence.some((entry) => entry.reason === "COMPUTED_IMPORT" && /no Python file names/.test(entry.message)), JSON.stringify(webOnly.evidence));

      // Without the repository's contents nothing shows that no Python file names it.
      assert.ok(pytestViaComputed(analyze(["web/components/button.tsx"], false)));
      // A TypeScript file a Python file names, a Python change, and data or config changes keep the rule.
      for (const paths of [["web/components/named.ts"], ["api/core/models.py"], ["web/i18n/en.json"], ["api/config.yaml"], ["web/components/button.tsx", "api/config.yaml"]]) {
        const result = analyze(paths);
        assert.ok(pytestViaComputed(result), `${paths.join(", ")}: ${JSON.stringify(result.affectedTests.map((test) => [test.path, test.reasons]))} ${result.fallbackReasons.join("; ")}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps built Sphinx pages and workflow files no Python file names out of computed imports (#561)", async () => {
    // Torch-TensorRT's shape: every test imports a package that loads a module by a computed name, and docs/ holds the built site.
    const files: Record<string, string> = {
      "pyproject.toml": "[project]\nname = \"shop\"\n[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n",
      "shop/__init__.py": "import importlib\n\ndef load(name):\n    return importlib.import_module(name)\n",
      "shop/server.py": "INDEX = \"/index.html\"\n",
      "shop/help.py": "import os\nPAGE = os.path.join(\"..\", \"docs\", \"help.html\")\nGUIDE = \"docs/guide/start.html\"\n",
      "shop/ci.py": "WORKFLOW = \".github/workflows/release.yml\"\n",
      "shop/templates/base.html": "<body></body>\n",
      "tests/test_shop.py": "import shop\n\ndef test_shop():\n    assert shop.load(\"shop.server\")\n",
      "docs/objects.inv": "", "docs/searchindex.js": "Search.setIndex({})\n", "docs/index.html": "", "docs/help.html": "", "docs/guide/start.html": "",
      "docs/_sources/index.rst.txt": "", "docs/_downloads/examples_python.zip": "", "docs/_downloads/example.py": "",
      "docs/v1/objects.inv": "", "docs/v1/searchindex.js": "", "docs/v1/index.html": "",
      "site/index.html": "", "site/objects.inv": "", "notes/data.txt": "", "vendor/plugins.zip": "",
      ".github/workflows/lint.yml": "on: push\njobs: {}\n", ".github/workflows/release.yml": "on: push\njobs: {}\n",
    };
    const root = fixture(files);
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      // Pages under docs/ are documentation by themselves; the search index, inventory and archives beside them are not.
      const analyze = (paths: string[], options: { list?: boolean } = {}) => new ImpactAnalyzer().analyze(
        delta(paths.map((path) => ({ path, changeType: "modified" }))), graph, graph.profile, {
          ...(options.list === false ? {} : { repositoryFiles: new Set(Object.keys(files)) }),
          readRepositoryFile: (path: string) => { try { return readFileSync(join(root, path), "utf8"); } catch { return undefined; } },
        });
      const viaComputed = (paths: string[], options: { list?: boolean } = {}) => analyze(paths, options).affectedTests
        .some((test) => test.path === "tests/test_shop.py" && test.reasons.includes("COMPUTED_IMPORT"));

      const site = ["docs/index.html", "docs/objects.inv", "docs/searchindex.js", "docs/_sources/index.rst.txt", "docs/_downloads/examples_python.zip"];
      for (const paths of [site, ["docs/v1/searchindex.js", "docs/v1/objects.inv"], [".github/workflows/lint.yml"], [...site, ".github/workflows/lint.yml"]]) {
        assert.equal(viaComputed(paths), false, paths.join(", "));
      }
      const pages = analyze(site);
      assert.equal(pages.fallbackRequired, false, pages.fallbackReasons.join("; "));
      assert.deepEqual(pages.affectedTests, []);
      for (const [paths, why] of [
        [["docs/searchindex.js", "docs/help.html"], "named by directory and basename"],
        [["docs/searchindex.js", "docs/guide/start.html"], "named by path"],
        [["docs/_downloads/example.py"], "Python in the site"],
        [["site/objects.inv"], "not a complete Sphinx build"],
        [["shop/templates/base.html"], "a template"],
        [["notes/data.txt"], "a data file"],
        [["vendor/plugins.zip"], "an importable archive"],
        [[".github/workflows/release.yml"], "a workflow Python names"],
        [[...site, "shop/server.py"], "mixed with Python"],
        [[...site, "notes/data.txt"], "mixed with data"],
      ] as Array<[string[], string]>) assert.equal(viaComputed(paths), true, why);
      assert.equal(viaComputed(["docs/searchindex.js", "docs/objects.inv"], { list: false }), true, "no repository file list");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not claim a JavaScript repository with a stray Python script", () => {
    assert.equal(pythonAdapter.detect({ repoPath: ".", files: ["package.json", "tsconfig.json", "src/a.ts", "scripts/train.py"], profile: {} as never }), false);
  });
});

describe("Python layouts from the GPU-CI study (#451-#454)", () => {
  const graphOf = (parsed: Record<string, PythonFileImports>, tests: string[] = [], layout = {}) =>
    resolvePythonGraph(Object.keys(parsed), parsed, defaults, new Set(tests), () => false, layout);
  const targets = (edges: Array<{ from: string; to: string }>, from: string) => edges.filter((edge) => edge.from === from).map((edge) => edge.to).sort();

  it("resolves PEP 420 namespace packages, absolute and relative (#451)", () => {
    const { edges, unresolved } = graphOf({
      // LlamaFactory: parallelization/ has modules and no __init__.py.
      "src/llamafactory/__init__.py": { imports: [] },
      "src/llamafactory/v1/__init__.py": { imports: [] },
      "src/llamafactory/v1/plugins/parallelization/hook.py": { imports: [] },
      "src/llamafactory/v1/plugins/parallelization/ulysses.py": { imports: [["hook", 1, ["x"]]] },
      "src/llamafactory/v1/trainer.py": { imports: [["llamafactory.v1.plugins.parallelization", 0, ["hook"]]] },
      // TritonBench: tools/ is a package, tools/mslk/ is not.
      "tools/__init__.py": { imports: [] },
      "tools/mslk/install.py": { imports: [] },
      // Helion: no __init__.py anywhere under benchmarks/.
      "benchmarks/cute/better_benchmark/common.py": { imports: [] },
      "benchmarks/run.py": { imports: [["tools.mslk", 0, ["install"]], ["benchmarks.cute.better_benchmark", 0, ["common"]], ["benchmarks.cute", 0, []]] },
    });
    assert.deepEqual(unresolved, []);
    assert.deepEqual(targets(edges, "src/llamafactory/v1/trainer.py"), ["src/llamafactory/__init__.py", "src/llamafactory/v1/__init__.py", "src/llamafactory/v1/plugins/parallelization/hook.py"]);
    assert.deepEqual(targets(edges, "src/llamafactory/v1/plugins/parallelization/ulysses.py"), ["src/llamafactory/v1/plugins/parallelization/hook.py"]);
    assert.deepEqual(targets(edges, "benchmarks/run.py"), ["benchmarks/cute/better_benchmark/common.py", "tools/__init__.py", "tools/mslk/install.py"]);
  });

  it("still reports a module missing from a namespace package (#451)", () => {
    const { unresolved } = graphOf({
      "benchmarks/cute/common.py": { imports: [] },
      "benchmarks/run.py": { imports: [["benchmarks.cute.missing", 0, []]] },
    });
    assert.deepEqual(unresolved.map((entry) => entry.reason), ["Unresolved first-party Python import in benchmarks/run.py: benchmarks.cute.missing"]);
  });

  it("lets a declared dependency win over a namespace-only directory of the same name (#452)", () => {
    const parsed: Record<string, PythonFileImports> = {
      // TensorRT: packaging/ holds build scripts, the PyPI `packaging` is a dependency.
      "packaging/smoke_test_windows.py": { imports: [] },
      "py/torch_tensorrt/__init__.py": { imports: [] },
      "py/torch_tensorrt/_utils.py": { imports: [["packaging.version", 0, ["Version"]]] },
    };
    assert.equal(graphOf(parsed).unresolved.length, 1, "undeclared: still a hole");
    assert.deepEqual(graphOf(parsed, [], { dependencies: new Set(["packaging"]) }).unresolved, []);
    // A regular first-party package of that name is not overridden.
    const regular = graphOf({ ...parsed, "packaging/__init__.py": { imports: [] } }, [], { dependencies: new Set(["packaging"]) });
    assert.equal(regular.unresolved.length, 1);
  });

  it("reads declared dependencies from pyproject.toml, setup.py and requirements files (#452)", () => {
    const files: Record<string, string> = {
      "pyproject.toml": "[project]\ndependencies = [\n  \"packaging>=23.1\",\n  \"Ruamel.Yaml[jinja2] ; python_version<'3.13'\",\n]\n",
      "setup.py": "setup(install_requires=['numpy', 'torch>=2.0'])\n",
      "requirements/dev.txt": "# tools\npytest==8.0\n-r base.txt\n",
      "requirements-docs.txt": "sphinx\n",
    };
    const names = declaredPythonDependencies(Object.keys(files), (path) => files[path]);
    for (const name of ["packaging", "ruamel_yaml", "numpy", "torch", "pytest", "sphinx"]) assert.ok(names.has(name), name);
  });

  it("treats nested project directories as import roots (#453)", () => {
    const all = [
      "pyproject.toml", "src/holosoma/pyproject.toml", "src/holosoma/holosoma/__init__.py", "src/holosoma/holosoma/utils/name_tags.py",
      "src/holosoma/holosoma/config_types/action.py", "packages/lib/setup.py", "packages/lib/src/lib/core.py", "node_modules/x/setup.py",
    ];
    const roots = pythonProjectRoots(all);
    assert.deepEqual(roots, ["packages/lib", "packages/lib/src", "src/holosoma"]);
    const { edges, unresolved } = graphOf({
      "src/holosoma/holosoma/__init__.py": { imports: [] },
      "src/holosoma/holosoma/utils/name_tags.py": { imports: [] },
      "src/holosoma/holosoma/config_types/action.py": { imports: [["holosoma.utils.name_tags", 0, []]] },
    }, [], { projectRoots: roots });
    assert.deepEqual(unresolved, []);
    assert.deepEqual(targets(edges, "src/holosoma/holosoma/config_types/action.py"), ["src/holosoma/holosoma/__init__.py", "src/holosoma/holosoma/utils/name_tags.py"]);
  });

  it("skips a guarded import only when its module is absent from the tree (#454)", () => {
    const { unresolved } = graphOf({
      "tritonbench/__init__.py": { imports: [] },
      "tritonbench/utils/__init__.py": { imports: [] },
      "tritonbench/utils/env.py": { imports: [] },
      "tritonbench/run.py": { imports: [
        ["tritonbench.utils.fb.rocm_utils", 0, ["LIBS"], { guarded: true }],
        // Present directory, missing module, guarded: utils/ exists, env2 does not. Still absent.
        ["tritonbench.utils.env2", 0, [], { guarded: true }],
        // Unguarded: still a hole.
        ["tritonbench.utils.fb.other", 0, []],
      ] },
      "helion/__init__.py": { imports: [] },
      "helion/_compat.py": { imports: [["fb.mtia_tunables", 1, ["x"], { guarded: true }]] },
    });
    assert.deepEqual(unresolved.map((entry) => entry.reason), ["Unresolved first-party Python import in tritonbench/run.py: tritonbench.utils.fb.other"]);
  });
});

describe("Python guards end to end (#454, #462)", { skip: pythonAvailable ? false : "no Python 3 interpreter on PATH" }, () => {
  it("parses runtime checks and ImportError-protected try bodies as guards, comparisons and TYPE_CHECKING else not", async () => {
    const root = mkdtempSync(join(tmpdir(), "diffci-python-"));
    const files: Record<string, string> = {
      "pyproject.toml": "[project]\nname = \"guards\"\ndependencies = [\"packaging\"]\n",
      "packaging/build_helper.py": "",
      "pkg/__init__.py": "",
      "pkg/core.py": [
        "import sys",
        "from packaging.version import Version",
        "if is_fbcode():",
        "    from pkg.fb import internal",
        "if not IS_OSS:",
        "    from pkg.fb import other",
        "def load(loader):",
        "    if loader == \"jagged\" and is_fbcode():",
        "        from .input_loaders.fb.jagged import InputLoader",
        "    if loader == \"x\" or is_fbcode():",
        "        from pkg.missing_or import thing",
        "def probe():",
        "    try:",
        "        from .fb.mtia import tunables",
        "        return tunables()",
        "    except ImportError:",
        "        return None",
        "if sys.version_info >= (3, 99):",
        "    from pkg.compat_future import thing",
        "",
      ].join("\n"),
      "tests/test_core.py": "from pkg.core import probe\n\ndef test_probe():\n    assert probe() is None\n",
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers ?? [], [], JSON.stringify(graph.adapterBlockers));
      assert.deepEqual((graph.scopedAdapterBlockers ?? []).map((blocker) => blocker.reason).sort(), ["Unresolved first-party Python import in pkg/core.py: pkg.compat_future", "Unresolved first-party Python import in pkg/core.py: pkg.missing_or"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("a missing import under `except Exception` (#568)", () => {
    const base = {
      "pyproject.toml": "[project]\nname = \"conf\"\n",
      "pkg/__init__.py": "",
      "tests/test_conf.py": "from pkg.conf import DEBUG\n\ndef test_debug():\n    assert DEBUG is False\n",
      "tests/test_other.py": "def test_other():\n    assert True\n",
    };
    const build = async <T>(files: Record<string, string>, check: (graph: Awaited<ReturnType<typeof buildDependencyGraph>>) => T) => {
      const root = mkdtempSync(join(tmpdir(), "diffci-python-except-"));
      try {
        for (const [path, content] of Object.entries({ ...base, ...files })) {
          mkdirSync(dirname(join(root, path)), { recursive: true });
          writeFileSync(join(root, path), content);
        }
        return check(await buildDependencyGraph({ repoPath: root }));
      } finally { rmSync(root, { recursive: true, force: true }); }
    };
    const missing = (conf: string, files: Record<string, string> = {}) => build({ "pkg/conf.py": `DEBUG = False\n${conf}`, ...files }, (graph) => {
      assert.deepEqual(graph.adapterBlockers ?? [], []);
      return (graph.scopedAdapterBlockers ?? []).map((blocker) => blocker.reason);
    });

    it("is expected, as under `except ImportError`", async () => {
      for (const handler of ["ImportError", "Exception", "Exception as error", "(ImportError, Exception)"]) {
        assert.deepEqual(await missing(`try:\n    from pkg.local_conf import *\nexcept ${handler}:\n    pass\n`), [], handler);
      }
      assert.deepEqual(await missing("def load():\n    try:\n        from .local_conf import X\n        return X\n    except Exception:\n        return None\n"), []);
    });

    it("still counts when the handler raises, or the import runs outside the try", async () => {
      for (const conf of [
        "try:\n    from pkg.local_conf import X\nexcept Exception as error:\n    raise RuntimeError('build first') from error\n",
        "try:\n    from pkg.local_conf import X\nexcept Exception:\n    if DEBUG:\n        raise\n",
        "try:\n    def load():\n        from pkg.local_conf import X\nexcept Exception:\n    pass\n",
        "try:\n    pass\nexcept Exception:\n    from pkg.local_conf import X\n",
        "try:\n    pass\nexcept Exception:\n    pass\nelse:\n    from pkg.local_conf import X\n",
        "try:\n    from pkg.local_conf import X\nexcept ValueError:\n    pass\n",
      ]) assert.deepEqual(await missing(conf), ["Unresolved first-party Python import in pkg/conf.py: pkg.local_conf"], conf);
    });

    it("still counts when the tree holds a file the module could be built from", async () => {
      const optional = "try:\n    from pkg.local_conf import X\nexcept Exception:\n    pass\n";
      for (const path of ["pkg/local_conf.pyx", "pkg/local_conf.c", "pkg/local_conf.py.in", "pkg/src/confmodule.c"]) {
        assert.equal((await missing(optional, { [path]: "" })).length, 1, path);
      }
      assert.equal((await missing(optional.replace("pkg.local_conf", ".local_conf"), { "pkg/local_conf.pyx": "" })).length, 1);
      // A template to copy by hand, a dotfile, a source elsewhere and a file named after the package are not such files.
      assert.deepEqual(await missing(optional, { "pkg/local_conf.py.example": "", "pkg/.gitkeep": "", "native/other.c": "", "pkg.json": "{}" }), []);
    });

    it("counts under `except ImportError` too when the tree holds the module's source, however it is imported (#579)", async () => {
      const forms = {
        "from pkg._fast import f": "Unresolved first-party Python import in pkg/conf.py: pkg._fast",
        "import pkg._fast": "Unresolved first-party Python import in pkg/conf.py: pkg._fast",
        "from pkg import _fast": "Unresolved first-party Python import in pkg/conf.py: pkg._fast",
        "from ._fast import f": "Unresolved relative import in pkg/conf.py: ._fast",
        "from . import _fast": "Unresolved relative import in pkg/conf.py: ._fast",
      };
      for (const handler of ["ImportError", "ModuleNotFoundError", "Exception"]) {
        for (const [form, reason] of Object.entries(forms)) {
          const conf = `try:\n    ${form}\nexcept ${handler}:\n    pass\n`;
          assert.deepEqual(await missing(conf, { "pkg/_fast.pyx": "" }), [reason], `${handler}: ${form}`);
          assert.deepEqual(await missing(conf), [], `${handler}: ${form}, no source`);
        }
      }
    });

    it("does not take a name the package defines for a module when only data shares it (#579)", async () => {
      const conf = "try:\n    from pkg import limits\nexcept ImportError:\n    limits = None\n";
      assert.deepEqual(await missing(conf, { "pkg/limits.json": "{}", "pkg/src/other.c": "" }), []);
      assert.deepEqual(await missing(conf, { "pkg/limits.py": "" }), []);
    });

    it("leaves an import behind a runtime check as it was (#454)", async () => {
      assert.deepEqual(await missing("if is_internal():\n    from pkg._fast import f\n", { "pkg/_fast.pyx": "" }), []);
    });

    it("keeps the edges of the protected import and of the handler's fallback", async () => {
      await build({
        "pkg/conf.py": "DEBUG = False\ntry:\n    from pkg.new import X\nexcept Exception:\n    from pkg.old import X\n",
        "pkg/new.py": "X = 1\n", "pkg/old.py": "X = 2\n",
      }, (graph) => {
        for (const path of ["pkg/new.py", "pkg/old.py"]) assert.ok(graph.graph.transitiveDependentsOf(path).includes("tests/test_conf.py"), path);
      });
    });

    it("plans the importer's tests for a change, and the same for a deleted module as under `except ImportError`", async () => {
      const plan = (handler: string, file: ChangedFile) => build({ "pkg/conf.py": `DEBUG = False\ntry:\n    from pkg.local_conf import *\nexcept ${handler}:\n    pass\n` }, (graph) => {
        const files = [file];
        const removed = file.changeType === "deleted" ? 1 : 0;
        const delta: GitDelta = {
          baseSha: "base", headSha: "head", files, directories: [],
          summary: { total: 1, added: 0, modified: 1 - removed, deleted: removed, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
          analysis: computeAnalysis(files),
        };
        const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile, { repositoryFiles: new Set([...Object.keys(base), "pkg/conf.py"]) });
        return { full: impact.fallbackRequired, tests: impact.affectedTests.map((test) => test.path) };
      });
      assert.deepEqual(await plan("Exception", { path: "pkg/conf.py", changeType: "modified" }), { full: false, tests: ["tests/test_conf.py"] });
      const deleted: ChangedFile = { path: "pkg/local_conf.py", changeType: "deleted" };
      const result = await plan("Exception", deleted);
      assert.deepEqual(result, await plan("ImportError", deleted));
      assert.ok(result.full || result.tests.includes("tests/test_conf.py"), JSON.stringify(result));
    });
  });

  it("treats a guard clause on a probe and a helper only called under one as guards (#462)", async () => {
    const root = mkdtempSync(join(tmpdir(), "diffci-python-"));
    const files: Record<string, string> = {
      "pyproject.toml": "[project]\nname = \"ops\"\n",
      "pkg/__init__.py": "",
      "pkg/triton_op.py": [
        "def gemm_shapes(prefill=False):",
        "    if not is_fbcode():",
        "        return",
        "    from .fb.fp8_gemm_rowwise_shapes import read_shapes",
        "    return read_shapes(prefill)",
        "def compared(loader):",
        "    if loader != \"x\":",
        "        return",
        "    from pkg.missing_clause import thing",
        "def too_early():",
        "    from pkg.missing_before import thing",
        "    if not is_fbcode():",
        "        return",
        "class Op:",
        "    def hw_roofline(self):",
        "        def _get_mtia_device_name():",
        "            from pkg.fb.mtia_utils import get_mtia_device_name",
        "            return get_mtia_device_name()",
        "        return (\"AMD\" if torch.version.hip else _get_mtia_device_name() if is_mtia() else \"cuda\")",
        "    def always(self):",
        "        def _helper():",
        "            from pkg.missing_helper import thing",
        "        return _helper()",
        "    def callback(self):",
        "        def _cb():",
        "            from pkg.missing_callback import thing",
        "        register(_cb)",
        "        return _cb() if is_mtia() else None",
        "",
      ].join("\n"),
      "tests/test_op.py": "from pkg.triton_op import gemm_shapes\n\ndef test_shapes():\n    assert gemm_shapes() is None\n",
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers ?? [], [], JSON.stringify(graph.adapterBlockers));
      assert.deepEqual((graph.scopedAdapterBlockers ?? []).map((blocker) => blocker.reason).sort(), [
        "Unresolved first-party Python import in pkg/triton_op.py: pkg.missing_before",
        "Unresolved first-party Python import in pkg/triton_op.py: pkg.missing_callback",
        "Unresolved first-party Python import in pkg/triton_op.py: pkg.missing_clause",
        "Unresolved first-party Python import in pkg/triton_op.py: pkg.missing_helper",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("parsing Python files in several processes (#566)", () => {
  const interpreter = pythonInterpreter(process.cwd());
  const withFiles = (contents: Record<string, string>, check: (root: string, files: string[]) => void) => {
    const root = mkdtempSync(join(tmpdir(), "diffci-python-parallel-"));
    try {
      for (const [path, content] of Object.entries(contents)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
      }
      check(root, Object.keys(contents));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("returns exactly what one process returns, in the same order", { skip: !interpreter }, () => {
    const contents: Record<string, string> = {
      "shop/settings.py": "ROOT_URLCONF = 'shop.urls'\nINSTALLED_APPS = ['cart']\n",
      "broken.py": "def (\n",
      "empty.py": "",
      "caf\u00e9.py": "# caf\u00e9\nimport json\n",
      "loader.py": "import importlib\ndef load(name):\n    return importlib.import_module(name)\n",
      "large.py": `import os\n${"value = 1\n".repeat(5_000)}`,
    };
    for (let i = 0; i < 20; i++) contents[`pkg/m${i}.py`] = `from pkg import m${(i + 1) % 20}\nfrom . import x${i}\n`;
    withFiles(contents, (root, files) => {
      const single = parsePythonFiles(interpreter!, root, files, ["shop"], 1);
      const parallel = parsePythonFiles(interpreter!, root, files, ["shop"], 3);
      assert.equal(typeof single, "object", String(single));
      assert.deepEqual(Object.keys(single), files);
      assert.equal(JSON.stringify(parallel), JSON.stringify(single));
    });
  });

  it("fails as a whole when one process fails, so no plan uses a graph with files missing", { skip: !interpreter }, () => {
    // Too deeply nested for the script's own recursion. Where a Python version refuses to parse it at
    // all, both forms report that file's error instead; either way they must agree.
    withFiles({
      "a.py": "import json\n",
      "deep.py": `if ${"not ".repeat(1_500)}flag():\n    import os\n`,
      "z.py": "import json\n",
    }, (root, files) => {
      const single = parsePythonFiles(interpreter!, root, files, [], 1);
      const parallel = parsePythonFiles(interpreter!, root, files, [], 2);
      assert.deepEqual(parallel, single);
    });
  });

  it("names the file count and the limit when time runs out", { skip: !interpreter }, () => {
    withFiles({ "a.py": "import json\n", "b.py": "import json\n" }, (root, files) => {
      assert.equal(parsePythonFiles(interpreter!, root, files, [], 2, 0),
        "Python import analysis did not finish: 2 Python files took longer than the 0-second limit");
    });
  });
});

describe("imports that put the repository's name before a root folder (#576)", { skip: pythonAvailable ? false : "no Python 3 interpreter on PATH" }, () => {
  // jax-ml/jax: `jax/` and `tests/` are both at the root, and tests import `jax.tests.numerics`.
  const contents = {
    "pyproject.toml": "[tool.pytest.ini_options]\naddopts = '--import-mode=importlib'\n",
    "jax/__init__.py": "",
    "tests/helpers/util.py": "def one(): return 1\n",
    "tests/helpers/other.py": "def two(): return 2\n",
    "tests/unit/test_name.py": "from jax.tests.helpers import util\n\ndef test_one(): assert util.one() == 1\n",
    "tests/unit/test_module.py": "import jax.tests.helpers.util as util\n\ndef test_one(): assert util.one() == 1\n",
    "tests/plain/test_jax.py": "import jax\n\ndef test_jax(): assert jax\n",
  };
  const analyze = async (changed: string) => {
    const root = mkdtempSync(join(tmpdir(), "diffci-python-prefix-"));
    try {
      for (const [path, text] of Object.entries(contents)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      }
      const graph = await buildDependencyGraph({ repoPath: root });
      const files: ChangedFile[] = [{ path: changed, changeType: "modified" }];
      const delta: GitDelta = {
        baseSha: "base", headSha: "head", files, directories: [],
        summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
        analysis: computeAnalysis(files),
      };
      const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile, { repositoryFiles: new Set(Object.keys(contents)) });
      return { full: impact.fallbackRequired, reasons: impact.fallbackReasons.join("; "), tests: impact.affectedTests.map((test) => test.path).sort() };
    } finally { rmSync(root, { recursive: true, force: true }); }
  };

  it("a change to the file reaches the tests that import it, and still needs the full suite", async () => {
    const result = await analyze("tests/helpers/util.py");
    assert.deepEqual(result.tests, ["tests/unit/test_module.py", "tests/unit/test_name.py"]);
    assert.equal(result.full, true);
    assert.match(result.reasons, /Unresolved first-party Python import in tests\/unit\/test_name\.py: jax\.tests\.helpers/);
  });

  it("leaves changes that do not reach such an import selective", async () => {
    for (const [changed, tests] of [["tests/plain/test_jax.py", ["tests/plain/test_jax.py"]], ["tests/helpers/other.py", []]] as const) {
      const result = await analyze(changed);
      assert.equal(result.full, false, `${changed}: ${result.reasons}`);
      assert.deepEqual(result.tests, tests, changed);
    }
  });
});
