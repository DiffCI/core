// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, posix } from "node:path";
import type { DjangoSettingsProject } from "../types.js";
import { NATIVE_SOURCE } from "../file-references.js";
import { rootGitIgnoreMatcher } from "../gitignore.js";
import { contribution, type AdapterContext, type AdapterContribution, type RepositoryAdapter } from "./types.js";

/**
 * Python repositories tested with pytest (2026-11-06).
 *
 * WHY. The ML-pipelines expansion and most outside design-partner candidates run Python; until now a
 * Python change was an unknown file and every run was the full suite.
 *
 * WHAT. The import graph comes from Python's own `ast` module, run once over every `.py` file (a short
 * script on stdin; no repository code is imported or executed, unlike `pytest --collect-only`, which runs
 * conftest.py). DiffCI resolves each import against the repository root, `src/`, pytest's `pythonpath`, literal setuptools roots,
 * every nested project directory (its own `pyproject.toml` or `setup.py`, and its `src/`; #453) and each file's basedir: its own directory when that has no `__init__.py`, otherwise the first
 * directory above its package (pytest's default `prepend` import mode puts the basedir on sys.path). Importing `a.b.c` also reaches `a/__init__.py` and `a/b/__init__.py`,
 * which run on import. Tests follow pytest's `python_files` and `testpaths`, plus the modules a CI script runs by name
 * with `python -m unittest` (#554); each test also depends on
 * every `conftest.py` from its directory up to the root, which pytest loads before it, and on every
 * plugin module that `addopts` loads with `-p`. A directory of modules without `__init__.py` is a PEP 420
 * namespace package (#451); one that only namespace directories provide yields to a declared dependency of
 * the same name, as an installed regular package does in Python (#452). An import guarded by a runtime check
 * whose module is absent from the tree is internal-only code, not a hole (#454); so is one in a `try` that catches
 * ImportError, or Exception without raising, when nothing in the tree looks like its source (#568, #579); so is one
 * after a guard clause on such a check, or in a local helper its function only calls under one (#462).
 * A compiled extension module the build declares (`setup.py` `Extension(...)` names, CMake targets with a
 * literal package destination) resolves to its build inputs instead (#455, pythonNativeExtensions).
 *
 * A computed `importlib.import_module` / `__import__` / `pytest_plugins` entry has no static edge, so it
 * is recorded for the shared computed-import selector: every test that reaches it runs on code changes,
 * while an unreachable benchmark or helper does not block the repository. Full validation remains for no
 * Python interpreter, a file that does not parse, and pytest configuration this reader cannot follow. An
 * unresolved first-party module scopes validation to its importer and any unlocated package directories. An import
 * found under no known root depends on every file in the repository it could name (#553). Ruff's or
 * Tach's import maps could replace the `ast` script later; neither is needed for correctness.
 */

const PARSE_SCRIPT = String.raw`
import ast, json, sys

def leaf_name(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr

# Read literal Django configuration only. Dynamic values remain covered by the project blocker (#87).
def django_settings_reads(tree, parents):
    aliases = set()
    for node in ast.walk(tree):
        # pytest-django injects settings as an argument. A local module can re-export it, too.
        if isinstance(node, ast.arg) and node.arg == "settings":
            aliases.add(node.arg)
        elif isinstance(node, ast.ImportFrom):
            aliases.update(a.asname or a.name for a in node.names if a.name == "settings")
            if not node.level and node.module == "django":
                aliases.update((a.asname or a.name) + ".settings" for a in node.names if a.name == "conf")
        elif isinstance(node, ast.Import):
            for a in node.names:
                if a.name in ("django", "django.conf"):
                    aliases.add((a.asname or a.name) + (".conf.settings" if a.name == "django" else ".settings"))
    if not aliases:
        return
    names, dynamic = set(), False
    for node in ast.walk(tree):
        if not isinstance(node, ast.Name) or not isinstance(node.ctx, ast.Load):
            continue
        name, target = node.id, node
        parent = parents.get(id(node))
        while name not in aliases and isinstance(parent, ast.Attribute):
            name += "." + parent.attr
            target, parent = parent, parents.get(id(parent))
        if name not in aliases:
            continue
        if isinstance(parent, ast.Attribute) and parent.attr.isupper() and isinstance(parent.ctx, ast.Load):
            names.add(parent.attr)
        elif (isinstance(parent, ast.Call) and isinstance(parent.func, ast.Name) and parent.func.id == "getattr"
              and len(parent.args) in (2, 3) and parent.args[0] is target and isinstance(parent.args[1], ast.Constant)
              and isinstance(parent.args[1].value, str) and parent.args[1].value.isidentifier() and parent.args[1].value.isupper()):
            names.add(parent.args[1].value)
        else:
            # getattr(settings, key), passing the object to a helper, or rebinding it.
            dynamic = True
    if names or dynamic:
        return {"names": sorted(names), "dynamic": dynamic}

# The first argument of each call to Django's include(), wherever the module imports it. Names are resolved,
# including aliases, so an unrelated helper called include is ignored.
def django_includes(tree):
    includes = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and not node.level and node.module in ("django.urls", "django.conf.urls"):
            includes.update("include" if a.name == "*" else a.asname or a.name for a in node.names if a.name in ("include", "*"))
        elif isinstance(node, ast.ImportFrom) and not node.level and node.module in ("django", "django.conf"):
            includes.update((a.asname or a.name) + ".include" for a in node.names if a.name == "urls")
        elif isinstance(node, ast.Import):
            includes.update((a.asname or a.name) + ".include" for a in node.names if a.name in ("django.urls", "django.conf.urls"))
    targets = []
    for node in ast.walk(tree) if includes else ():
        if not isinstance(node, ast.Call) or not node.args:
            continue
        func, parts = node.func, []
        while isinstance(func, ast.Attribute):
            parts.append(func.attr)
            func = func.value
        if not isinstance(func, ast.Name) or ".".join([func.id] + parts[::-1]) not in includes:
            continue
        target = node.args[0]
        # include((urlconf, app_name), namespace=...) loads only the first item.
        if isinstance(target, ast.Tuple) and len(target.elts) == 2:
            target = target.elts[0]
        targets.append(target)
    return targets

# Whether an include() may load a module by a name this file computes (#568). A list of patterns, an imported
# module and an object's attribute (router.urls) are reached by ordinary imports.
def computed_include(tree, targets):
    imported, assigned, stores = set(), {}, {}
    for node in ast.walk(tree) if targets else ():
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            imported.update((a.asname or a.name).split(".")[0] for a in node.names)
        elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            for t in node.targets if isinstance(node, ast.Assign) else [node.target]:
                if isinstance(t, ast.Name):
                    assigned.setdefault(t.id, []).append(node.value)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            stores[node.id] = stores.get(node.id, 0) + 1
    def computed(value, seen):
        if isinstance(value, (ast.Constant, ast.List, ast.ListComp)):
            return bool(seen) and isinstance(value, ast.Constant)
        if isinstance(value, ast.Attribute):
            return value.attr.isupper()
        if isinstance(value, ast.BinOp) and isinstance(value.op, ast.Add):
            return computed(value.left, seen) or computed(value.right, seen)
        if not isinstance(value, ast.Name) or value.id in seen:
            return True
        values = assigned.get(value.id, [])
        if not stores.get(value.id):
            return value.id not in imported or value.id.isupper()
        # A loop, parameter or with target is stored without an assignment to read.
        return len(values) != stores[value.id] or any(computed(v, seen | {value.id}) for v in values)
    return any(computed(target, frozenset()) for target in targets)

# Report only static runner signals. Never import manage.py or the settings module.
def django_runner(tree):
    info, bindings, urlconfs, settings_modules = {}, set(), [], []
    for node in ast.walk(tree):
        # os.environ.setdefault("DJANGO_SETTINGS_MODULE", X) or os.environ["DJANGO_SETTINGS_MODULE"] = X
        if isinstance(node, ast.Call) and leaf_name(node.func) == "setdefault" and len(node.args) == 2:
            key, value = node.args
            if isinstance(key, ast.Constant) and key.value == "DJANGO_SETTINGS_MODULE":
                settings_modules.append(value)
        elif isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Subscript) and any(isinstance(n, ast.Constant) and n.value == "DJANGO_SETTINGS_MODULE" for n in ast.walk(t.slice)):
                    settings_modules.append(node.value)
        # A settings module assigns ROOT_URLCONF. A test can pass it to override_settings() or self.settings().
        if isinstance(node, ast.keyword) and node.arg == "ROOT_URLCONF":
            if not (isinstance(node.value, ast.Name) and node.value.id == "__name__"):
                urlconfs.append(node.value)
        elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            if any(isinstance(t, ast.Name) and t.id == "ROOT_URLCONF" for t in targets):
                urlconfs.append(node.value)
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            bindings.add(node.id)
        elif isinstance(node, ast.ImportFrom):
            bindings.update(a.asname or a.name for a in node.names)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            bindings.add(node.name)
        if isinstance(node, ast.Call) and leaf_name(node.func) == "execute_from_command_line":
            info["management"] = True
    if "TEST_RUNNER" in bindings:
        info["customRunner"] = True
    if "load_tests" in bindings:
        info["loadTests"] = True
    if any(isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name.startswith("test") for n in tree.body):
        info["functionTests"] = True
    # None marks a computed value.
    literal = lambda v: v.value if isinstance(v, ast.Constant) and isinstance(v.value, str) else None
    if urlconfs:
        info["urlconfs"] = [literal(v) for v in urlconfs]
    if settings_modules:
        info["settingsModules"] = [literal(v) for v in settings_modules]
    if computed_include(tree, django_includes(tree)):
        info["computedInclude"] = True
    if any(name.isupper() for name in bindings):
        # Django loads middleware, context processors, backends and more by the dotted names in its settings,
        # however the lists are built. Its own modules are never in the repository.
        names = {n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str)
                 and "." in n.value and not n.value.startswith("django.") and all(part.isidentifier() for part in n.value.split("."))}
        if names:
            info["dottedNames"] = sorted(names)
    return info

def django_references(tree, root):
    modules, apps, user_labels, configs = [], [], [], []
    def dotted(node):
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and all(part.isidentifier() for part in node.value.split(".")):
            return node.value
    def items(node):
        if isinstance(node, (ast.List, ast.Tuple)):
            yield from node.elts
        elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            yield from items(node.left)
            yield from items(node.right)
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and any(leaf_name(base) == "AppConfig" for base in node.bases):
            attrs = {t.id: dotted(stmt.value) for stmt in node.body if isinstance(stmt, ast.Assign)
                     for t in stmt.targets if isinstance(t, ast.Name) and t.id in ("name", "label")}
            if attrs.get("name") and ("label" not in attrs or attrs["label"]):
                configs.append([node.name, attrs["name"], attrs.get("label")])
        if not isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            continue
        if isinstance(node, ast.AugAssign) and not isinstance(node.op, ast.Add):
            continue
        targets = node.targets if isinstance(node, ast.Assign) else [node.target]
        for target in targets:
            if not isinstance(target, ast.Name):
                continue
            value = dotted(node.value)
            if target.id == "ROOT_URLCONF" and value:
                modules.append(value)
            elif target.id == "AUTH_USER_MODEL" and value and value.count(".") == 1:
                user_labels.append(value.split(".")[0])
            elif target.id in ("INSTALLED_APPS", "MIDDLEWARE"):
                for item in items(node.value):
                    value = dotted(item)
                    if value and target.id == "INSTALLED_APPS":
                        apps.append(value)
                    elif value and "." in value:
                        modules.append(value.rsplit(".", 1)[0])
    modules.extend(target.value for target in django_includes(tree) if dotted(target))
    if modules or apps or configs or user_labels:
        return {"root": root, "modules": modules, "apps": apps, "userLabels": user_labels, "configs": configs}

out = {}
# Bytes, because Windows would decode the text with a legacy code page.
files, django_roots = json.load(sys.stdin.buffer)
for path in files:
    try:
        with open(path, "rb") as handle:
            tree = ast.parse(handle.read(), filename=path)
    except Exception as error:
        out[path] = {"error": type(error).__name__}
        continue
    imports, dynamic = [], False
    package_dirs = []
    parents = {}
    for parent in ast.walk(tree):
        for child in ast.iter_child_nodes(parent):
            parents[id(child)] = parent
    def is_import_error(node):
        if isinstance(node, ast.Tuple):
            return bool(node.elts) and all(is_import_error(item) for item in node.elts)
        return leaf_name(node) in ("ImportError", "ModuleNotFoundError")
    def catches_import_error(node):
        return is_import_error(node)
    def absorbs_any_error(handler):
        # except Exception: a missing module is expected here too, unless the handler raises: then the
        # code needs the module, however it is made (#568).
        caught = handler.type.elts if isinstance(handler.type, ast.Tuple) else [handler.type]
        return any(leaf_name(item) == "Exception" for item in caught) and not any(isinstance(node, ast.Raise) for node in ast.walk(handler))
    def pytest_raises_import_error(expr):
        if not isinstance(expr, ast.Call) or not expr.args:
            return False
        func = expr.func
        return isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id == "pytest" and func.attr == "raises" and is_import_error(expr.args[0])
    def imports_in(statement):
        if isinstance(statement, ast.Import):
            return [[alias.name, 0, []] for alias in statement.names]
        if isinstance(statement, ast.ImportFrom):
            return [[statement.module or "", statement.level, [alias.name for alias in statement.names]]]
        return []
    def fallback_when(handler):
        attempt = parents.get(id(handler))
        # Only model the conventional import-only try/except fallback. A broader try block can
        # catch an ImportError from arbitrary execution, so treating its handler as unreachable
        # would hide a real dependency.
        if not isinstance(attempt, ast.Try) or not attempt.body or not all(isinstance(statement, (ast.Import, ast.ImportFrom)) for statement in attempt.body):
            return []
        imports = []
        for statement in attempt.body:
            imports.extend(imports_in(statement))
        return imports
    def is_type_checking(test):
        return leaf_name(test) == "TYPE_CHECKING"
    def is_runtime_check(test):
        # An environment probe such as is_fbcode(), IS_OSS, config.internal or not is_oss(). A comparison
        # (sys.version_info >= ...) is left out: its branches are ordinary code paths of the repository.
        if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
            return is_runtime_check(test.operand)
        # loader == "jagged" and is_fbcode(): the branch runs only when the probe holds. An "or" needs every side to be one.
        if isinstance(test, ast.BoolOp):
            checks = [is_runtime_check(value) for value in test.values]
            return any(checks) if isinstance(test.op, ast.And) else all(checks)
        return isinstance(test, (ast.Call, ast.Name, ast.Attribute))
    def runtime_guard(test):
        return not is_type_checking(test) and is_runtime_check(test)
    def exits(statements):
        return bool(statements) and isinstance(statements[-1], (ast.Return, ast.Raise, ast.Continue, ast.Break))
    def after_guard_clause(parent, current):
        # if not is_fbcode(): return  ... then the import: it runs only when the probe holds (#462).
        for value in ast.iter_fields(parent):
            block = value[1]
            if isinstance(block, list) and any(statement is current for statement in block):
                for statement in block:
                    if statement is current:
                        return False
                    if isinstance(statement, ast.If) and not statement.orelse and runtime_guard(statement.test) and exits(statement.body):
                        return True
        return False
    def gated_step(parent, current):
        if isinstance(parent, ast.If) and runtime_guard(parent.test) and any(statement is current for statement in parent.body + parent.orelse):
            return True
        if isinstance(parent, ast.IfExp) and current is not parent.test and runtime_guard(parent.test):
            return True
        return after_guard_clause(parent, current)
    def gated_within(node, scope):
        current = node
        while current is not scope and id(current) in parents:
            parent = parents[id(current)]
            if gated_step(parent, current):
                return True
            current = parent
        return False
    def probe_gated_helper(function):
        # A local helper that its enclosing function only calls under a probe, such as
        # "_get_mtia_device_name() if is_mtia() else ...": its body runs only when the probe holds (#462).
        scope = parents.get(id(function))
        while scope is not None and not isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Module, ast.ClassDef)):
            scope = parents.get(id(scope))
        if not isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return False
        uses = [name for name in ast.walk(scope) if isinstance(name, ast.Name) and name.id == function.name]
        calls = [use for use in uses if isinstance(parents.get(id(use)), ast.Call) and parents[id(use)].func is use]
        return bool(calls) and len(calls) == len(uses) and all(gated_within(parents[id(call)], scope) for call in calls)
    def import_options(node):
        fallback_imports, expected_missing, type_checking, guarded, errors_absorbed = [], False, False, False, False
        current = node
        deferred = False
        while id(current) in parents:
            parent = parents[id(current)]
            if after_guard_clause(parent, current) or (isinstance(parent, (ast.FunctionDef, ast.AsyncFunctionDef)) and probe_gated_helper(parent)):
                guarded = True
            if isinstance(parent, ast.ExceptHandler) and catches_import_error(parent.type):
                fallback_imports = fallback_when(parent)
            if isinstance(parent, ast.If) and is_type_checking(parent.test) and any(statement is current for statement in parent.body):
                type_checking = True
            elif isinstance(parent, ast.If) and not is_type_checking(parent.test) and is_runtime_check(parent.test) and any(statement is current for statement in parent.body + parent.orelse):
                guarded = True
            if isinstance(parent, ast.Try) and any(statement is current for statement in parent.body) and any(handler.type is not None and catches_import_error(handler.type) for handler in parent.handlers):
                errors_absorbed = True
            # The body of a function defined in the try runs later, outside it.
            if isinstance(parent, ast.Try) and not deferred and any(statement is current for statement in parent.body) and any(handler.type is not None and absorbs_any_error(handler) for handler in parent.handlers):
                errors_absorbed = True
            deferred = deferred or isinstance(parent, (ast.FunctionDef, ast.AsyncFunctionDef))
            if isinstance(parent, (ast.With, ast.AsyncWith)) and any(pytest_raises_import_error(item.context_expr) for item in parent.items):
                expected_missing = True
            current = parent
        options = {}
        if fallback_imports:
            options["fallbackWhen"] = fallback_imports
        if expected_missing:
            options["expectedMissing"] = True
        if type_checking:
            options["typeChecking"] = True
        if guarded:
            options["guarded"] = True
        if errors_absorbed:
            options["errorsAbsorbed"] = True
        return options
    def add_import(module, level, names, node):
        options = import_options(node)
        value = [module, level, names]
        if options:
            value.append(options)
        imports.append(value)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                add_import(alias.name, 0, [], node)
        elif isinstance(node, ast.ImportFrom):
            add_import(node.module or "", node.level, [alias.name for alias in node.names], node)
        elif isinstance(node, ast.Call):
            func = node.func
            name = leaf_name(func)
            if name == "setup" and (path == "setup.py" or path.endswith("/setup.py")):
                for arg in node.keywords:
                    if arg.arg != "package_dir" or not isinstance(arg.value, ast.Dict):
                        continue
                    for key, value in zip(arg.value.keys, arg.value.values):
                        if all(isinstance(item, ast.Constant) and isinstance(item.value, str) for item in (key, value)):
                            package_dirs.append([key.value, value.value])
            if name in ("import_module", "__import__"):
                first = node.args[0] if node.args else None
                if isinstance(first, ast.Constant) and isinstance(first.value, str) and not first.value.startswith("."):
                    imports.append([first.value, 0, []])
                else:
                    dynamic = True
        elif isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "pytest_plugins" for t in node.targets):
            values = node.value.elts if isinstance(node.value, (ast.List, ast.Tuple)) else [node.value]
            for value in values:
                if isinstance(value, ast.Constant) and isinstance(value.value, str):
                    imports.append([value.value, 0, []])
                else:
                    dynamic = True
    out[path] = {"imports": imports, "dynamic": dynamic}
    if django_roots:
        # A shared app outside the project directory can read its settings too.
        if any(isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store) and n.id.isupper() for n in ast.walk(tree)):
            out[path]["definesSettings"] = True
        reads = django_settings_reads(tree, parents)
        if reads:
            out[path]["settingsReads"] = reads
        # A project's settings can import a shared module outside its directory.
        runner = django_runner(tree)
        request_modules = (django_references(tree, "") or {}).get("modules")
        if request_modules:
            runner["requestModules"] = request_modules
        if runner:
            out[path]["runner"] = runner
    for root in django_roots:
        if not root or path.startswith(root + "/"):
            references = django_references(tree, root)
            if references:
                out[path]["django"] = references
            break
    if package_dirs:
        out[path]["packageDirs"] = package_dirs
json.dump(out, sys.stdout)
`;

/** Below this many files one process is quicker than starting several. */
const PARALLEL_PARSE_MIN_FILES = 1_000;
const MAX_PARSE_WORKERS = 8;
const PARSE_TIMEOUT_MS = 120_000;

/**
 * Runs PARSE_SCRIPT over parts of the file list in several processes and joins what they print, in the
 * order of the list, so the output is the same as one process printing it all (#566). Files are parsed
 * independently of each other. Any part that fails, or the deadline, fails the whole parse: a graph with
 * files missing must never be used. The parts are cut by size, several per worker, to keep workers busy.
 */
const PARALLEL_PARSE_SCRIPT = String.raw`
import json, os, subprocess, sys, threading, time
from concurrent.futures import ThreadPoolExecutor

script, files, django_roots, workers, seconds = json.load(sys.stdin.buffer)
deadline = time.monotonic() + seconds
sizes = []
for path in files:
    try:
        sizes.append(os.path.getsize(path) + 1)
    except OSError:
        sizes.append(1)
target = sum(sizes) / (workers * 4)
parts, current, size = [], [], 0
for path, file_size in zip(files, sizes):
    current.append(path)
    size += file_size
    if size >= target:
        parts.append(current)
        current, size = [], 0
if current:
    parts.append(current)

running, lock, failures = set(), threading.Lock(), []

def fail(message):
    with lock:
        failures.append(message)
        for process in running:
            process.kill()

def parse(part):
    if time.monotonic() >= deadline:
        fail("timed out")
    with lock:
        if failures:
            return ""
        process = subprocess.Popen([sys.executable, "-c", script], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        running.add(process)
    try:
        output, errors = process.communicate(json.dumps([part, django_roots]).encode(), timeout=max(0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        fail("timed out")
        process.communicate()
        return ""
    finally:
        with lock:
            running.discard(process)
    text = output.decode().strip()
    if process.returncode != 0 or not (text.startswith("{") and text.endswith("}")):
        lines = errors.decode(errors="replace").strip().splitlines()
        fail(lines[-1] if lines else "a parser process stopped with exit code %s" % process.returncode)
        return ""
    return text[1:-1]

with ThreadPoolExecutor(workers) as pool:
    outputs = list(pool.map(parse, parts))
if failures:
    sys.exit(failures[0])
sys.stdout.write("{" + ", ".join(output for output in outputs if output) + "}")
`;

/**
 * Parses `files` with Python's `ast`, or says why it could not. `workers` and `timeoutMs` are parameters
 * for tests; one worker is a single process.
 */
export function parsePythonFiles(
  interpreter: readonly string[], cwd: string, files: readonly string[], djangoRoots: readonly string[],
  workers = files.length < PARALLEL_PARSE_MIN_FILES ? 1 : Math.min(MAX_PARSE_WORKERS, availableParallelism()),
  timeoutMs = PARSE_TIMEOUT_MS,
): Record<string, PythonFileImports> | string {
  const parallel = workers > 1;
  const run = spawnSync(interpreter[0]!, [...interpreter.slice(1), "-c", parallel ? PARALLEL_PARSE_SCRIPT : PARSE_SCRIPT], {
    cwd, input: JSON.stringify(parallel ? [PARSE_SCRIPT, files, djangoRoots, workers, timeoutMs / 1000] : [files, djangoRoots]),
    // The parallel script stops its own processes at the deadline; killing it from here would leave them running.
    encoding: "utf8", timeout: parallel ? timeoutMs + 10_000 : timeoutMs, maxBuffer: 256 * 1024 * 1024, windowsHide: true,
  });
  if (run.status !== 0) {
    const detail = (run.stderr || run.error?.message || "").trim().split(/\r?\n/).pop() || "unknown error";
    if (detail === "timed out" || (run.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
      return `Python import analysis did not finish: ${files.length} Python files took longer than the ${timeoutMs / 1000}-second limit`;
    }
    return `Python import analysis failed: ${detail}`;
  }
  try { return JSON.parse(run.stdout) as Record<string, PythonFileImports>; }
  catch { return "Python import analysis produced unreadable output"; }
}

/** A static import from the protected `try` block of an ImportError fallback. */
export type PythonImportTarget = [module: string, level: number, names: string[]];

/** Metadata for imports whose failure is expected by Python's own control flow or a pytest assertion. */
export interface PythonImportOptions {
  /** The fallback is unreachable when every import in this protected try block resolves. */
  fallbackWhen?: PythonImportTarget[];
  /** The import is inside `with pytest.raises(ImportError|ModuleNotFoundError)`. */
  expectedMissing?: boolean;
  /** The import is in the body of `if TYPE_CHECKING:` (or `typing.TYPE_CHECKING`), which never runs. */
  typeChecking?: boolean;
  /**
   * The import runs only behind a runtime check (`if is_fbcode():`, `if not IS_OSS:`). Open-source mirrors
   * of internal code guard modules absent from the public tree this way (#454).
   */
  guarded?: boolean;
  /** The import is inside a `try` that catches ImportError, or Exception in a handler that does not raise (#568). */
  errorsAbsorbed?: boolean;
}

export type PythonImport = [module: string, level: number, names: string[], options?: PythonImportOptions];
export interface PythonFileImports {
  imports?: PythonImport[];
  /** A module importing settings.py and assigning uppercase names may derive new settings. */
  definesSettings?: boolean;
  runner?: {
    customRunner?: boolean; management?: boolean; loadTests?: boolean; functionTests?: boolean;
    /** ROOT_URLCONF values, null when computed. */
    urlconfs?: Array<string | null>;
    /** URL configurations and middleware named by string, which Django loads to serve a request. */
    requestModules?: string[];
    /** DJANGO_SETTINGS_MODULE values this file sets, null when computed. */
    settingsModules?: Array<string | null>;
    /** An include() whose module name the file computes. */
    computedInclude?: boolean;
    /** Every dotted name written as a string in a module that assigns uppercase names. */
    dottedNames?: string[];
  };
  /** Reads through django.conf.settings, including possible fixtures and re-exports. */
  settingsReads?: { names: string[]; dynamic: boolean };
  /** Literal references and AppConfig declarations within a detected Django project (#87). */
  django?: {
    root: string;
    modules: string[];
    apps: string[];
    userLabels: string[];
    configs: [className: string, name: string, label: string | null][];
  };
  dynamic?: boolean;
  error?: string;
  /** Literal entries of setup(package_dir=...), collected without running setup.py. */
  packageDirs?: [name: string, path: string][];
}

const EXCLUDED_DIRS = new Set([".venv", "venv", "env", ".env", ".tox", ".nox", "site-packages", "__pycache__", ".eggs", ".mypy_cache", ".pytest_cache", ".ruff_cache"]);
const PROJECT_FILES = ["pyproject.toml", "setup.py", "setup.cfg", "pytest.toml", ".pytest.toml", "pytest.ini", ".pytest.ini", "tox.ini", "conftest.py"];

export function isPythonSource(path: string): boolean {
  return path.endsWith(".py") && !path.split("/").some((part) => EXCLUDED_DIRS.has(part) || part.endsWith(".egg-info"));
}

/** The interpreters `pythonInterpreter()` tries, in order: `python3`, `python`, then the Windows launcher `py -3`. */
export const PYTHON_INTERPRETER_CANDIDATES: readonly (readonly string[])[] = [["python3"], ["python"], ["py", "-3"]];

/**
 * The first of `PYTHON_INTERPRETER_CANDIDATES` that runs Python 3. Each call probes again, so two calls
 * can disagree when a launcher is slow or flaky (a Windows `python3` alias stub); use the interpreter
 * the analysis recorded (`profile.pythonInterpreter`) rather than a second probe (#304).
 */
export function pythonInterpreter(cwd: string): string[] | undefined {
  for (const entry of PYTHON_INTERPRETER_CANDIDATES) {
    const candidate = [...entry];
    const result = spawnSync(candidate[0]!, [...candidate.slice(1), "-c", "import sys; print(sys.version_info[0])"], { cwd, encoding: "utf8", timeout: 10_000, windowsHide: true });
    if (result.status === 0 && result.stdout.trim() === "3") return candidate;
  }
  return undefined;
}

export interface PytestSettings {
  pythonFiles: string[];
  testpaths: string[];
  pythonpath: string[];
  /** Plugin modules `addopts` loads with `-p`; every test depends on them. */
  plugins?: string[];
  /** Active pytest configuration that selects pytest-django. */
  djangoConfig?: string;
  /** A key that is present but could not be read; its file makes the analysis fall back. */
  unreadable?: string;
}

function splitList(value: string): string[] {
  return value.split(/[\s,]+/).map((entry) => entry.replace(/^["']|["']$/g, "")).filter(Boolean);
}

/**
 * The strings of a TOML array of strings that starts with `[` at `start`. Comments, commas and line breaks
 * between the strings are skipped, and a `]`, `,` or `#` inside a quoted string stays part of the value.
 * Anything else (a nested array, a number, a multi-line string, an escape it cannot read, no closing `]`)
 * returns undefined, so the caller can fall back instead of guessing.
 */
function readTomlStringArray(text: string, start: number): string[] | undefined {
  const values: string[] = [];
  const escapes: Record<string, string> = { "\\": "\\", '"': '"', b: "\b", t: "\t", n: "\n", f: "\f", r: "\r" };
  let index = start + 1;
  let expectValue = true;
  while (index < text.length) {
    const char = text[index]!;
    if (char === " " || char === "\t" || char === "\r" || char === "\n") index += 1;
    else if (char === "#") {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end;
    } else if (char === "]") return values;
    else if (char === ",") {
      if (expectValue) return undefined;
      expectValue = true;
      index += 1;
    } else if ((char === '"' || char === "'") && expectValue) {
      if (text.startsWith(char.repeat(3), index)) return undefined;
      let value = "";
      index += 1;
      for (;;) {
        const next = text[index];
        if (next === undefined || next === "\n") return undefined;
        if (next === char) break;
        if (next === "\\" && char === '"') {
          const escaped = escapes[text[index + 1] ?? ""];
          if (escaped === undefined) return undefined;
          value += escaped;
          index += 2;
        } else {
          value += next;
          index += 1;
        }
      }
      index += 1;
      values.push(value);
      expectValue = false;
    } else return undefined;
  }
  return undefined;
}

const isToml = (file: string) => file.endsWith(".toml");
function section(file: string, text: string, header: string): string | undefined {
  const escape = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  const comment = isToml(file) ? "#" : "#;";
  return new RegExp(`^[ \\t]*\\[${escape(header)}\\][ \\t]*(?:[${comment}].*)?$([\\s\\S]*?)(?=^[ \\t]*\\[|(?![\\s\\S]))`, "m").exec(text)?.[1];
}

/** pytest's own configuration, from the first file pytest would use. Only the keys selection depends on. */
export function readPytestSettings(read: (path: string) => string | undefined): PytestSettings {
  const settings: PytestSettings = { pythonFiles: ["test_*.py", "*_test.py"], testpaths: [], pythonpath: [] };
  const keys = ["python_files", "testpaths", "pythonpath", "addopts"] as const;
  const djangoOption = /^[ \t]*(?:DJANGO_SETTINGS_MODULE|DJANGO_CONFIGURATION|django_find_project|django_debug_mode)[ \t]*=/m;
  const apply = (file: string, key: (typeof keys)[number], values: string[]) => {
    if (key === "python_files") settings.pythonFiles = values;
    else if (key === "addopts") {
      // `-p name` and `-pname` import a plugin module before collection; `-p no:name` disables one.
      const plugins = values.flatMap((value, index) => value === "-p" ? [values[index + 1] ?? ""] : value.startsWith("-p") && !value.startsWith("--") ? [value.slice(2)] : [])
        .filter((name) => !name.startsWith("no:"));
      if (plugins.length) settings.plugins = plugins;
      if (plugins.includes("pytest_django.plugin") || values.some((arg) => /^--ds(?:=|$)/.test(arg))) settings.djangoConfig = file;
    } else settings[key] = values;
  };
  // A table header may be indented and followed by a comment (`[pytest] # selection`). TOML also allows
  // spaces inside the brackets and quoted keys (`[ pytest ]`, `[tool."pytest"]`), which this reader doesn't
  // match: a header that only matches with spaces and quotes removed makes the file unreadable instead.
  const looseHeader = (file: string, text: string, header: string): boolean =>
    isToml(file) && [...text.matchAll(/^[ \t]*\[([^\]\n]*)\]/gm)].some((match) =>
      match[1]!.replace(/[\s"']/g, "") === header && section(file, match[0]!.trim(), header) === undefined);
  const hasEntries = (body: string) => /^[ \t]*[^\s#]/m.test(body);
  const keyAt = (key: string) => `^[ \\t]*${key}[ \\t]*=`;
  // A quoted or dotted key (`"testpaths" = …`, `ini_options.testpaths = …`) can't be told apart from the
  // keys selection reads, so a TOML table with one is unreadable.
  const unclassified = (body: string) => /^[ \t]*(?:"[^"\n]*"|'[^'\n]*'|[A-Za-z0-9_-]+)[ \t]*\./m.test(body) ||
    /^[ \t]*(?:"[^"\n]*"|'[^'\n]*')[ \t]*=/m.test(body);
  // pytest 9's native TOML mode (`pytest.toml`, `[tool.pytest]`): every key selection reads is a list of
  // strings, and each `addopts` item is one argument. Any other type is an error in pytest, so it can't be read.
  const readNative = (file: string, body: string) => {
    if (djangoOption.test(body)) settings.djangoConfig = file;
    if (unclassified(body)) { settings.unreadable = `${file} key DiffCI can't classify`; return settings; }
    for (const key of keys) {
      const array = new RegExp(`${keyAt(key)}[ \\t]*(?=\\[)`, "m").exec(body);
      if (array) {
        const values = readTomlStringArray(body, array.index + array[0].length);
        if (values) apply(file, key, values);
        else settings.unreadable = `${file} ${key}`;
      } else if (new RegExp(keyAt(key), "m").test(body)) settings.unreadable = `${file} ${key}`;
    }
    return settings;
  };
  const order = [["pytest.toml", "pytest"], [".pytest.toml", "pytest"], ["pytest.ini", "pytest"], [".pytest.ini", "pytest"], ["pyproject.toml", "tool.pytest.ini_options"], ["tox.ini", "pytest"], ["setup.cfg", "tool:pytest"]] as const;
  // pytest before 9 ignores `pytest.toml`, `.pytest.toml` and `[tool.pytest]`, and uses the first of the
  // other files that matches. When a native config wins and such a file also exists, the answer depends on
  // the installed pytest, so it can't be read.
  const olderPytestFile = (from: number): string | undefined => {
    for (const [file, header] of order.slice(from)) {
      const text = read(file);
      if (text === undefined || file === ".pytest.toml") continue;
      if (file === "pytest.ini" || file === ".pytest.ini" || section(file, text, header) !== undefined) return file;
    }
    return undefined;
  };
  const native = (file: string, body: string | undefined, index: number) => {
    const older = olderPytestFile(index);
    if (older) { settings.unreadable = `${file} is ignored before pytest 9, which reads ${older}`; return settings; }
    return body === undefined ? settings : readNative(file, body);
  };
  // pytest's search order. `pytest.toml`, `.pytest.toml`, `pytest.ini` and `.pytest.ini` match even when
  // empty or without their `[pytest]` table, and then pytest uses its defaults; the other files only match
  // with their section. The first match wins and options are never merged.
  for (const [index, [file, header]] of order.entries()) {
    const text = read(file);
    if (text === undefined) continue;
    if (looseHeader(file, text, "pytest") || looseHeader(file, text, "tool.pytest") || looseHeader(file, text, "tool.pytest.ini_options")) {
      settings.unreadable = `${file} pytest table header DiffCI can't read`;
      return settings;
    }
    if (file === "pytest.toml" || file === ".pytest.toml") {
      const body = section(file, text, "pytest");
      // pytest rejects options written above any table.
      if (body === undefined && hasEntries(text.split(/^[ \t]*\[/m, 1)[0]!)) { settings.unreadable = `${file} options outside [pytest]`; return settings; }
      return native(file, body, index + 1);
    }
    if (file === "pyproject.toml") {
      // `[tool.pytest]` holds native TOML values, `[tool.pytest.ini_options]` INI-style ones. pytest refuses a
      // file that sets both, and an `ini_options` key inside `[tool.pytest]` is a form this reader doesn't parse.
      const nativeBody = section(file, text, "tool.pytest");
      const ini = section(file, text, header);
      if (nativeBody !== undefined && new RegExp(`^[ \\t]*ini_options[ \\t]*[.=]`, "m").test(nativeBody)) { settings.unreadable = `${file} [tool.pytest] ini_options`; return settings; }
      if (nativeBody !== undefined && hasEntries(nativeBody)) {
        if (ini !== undefined && hasEntries(ini)) { settings.unreadable = `${file} [tool.pytest] and [tool.pytest.ini_options]`; return settings; }
        // An empty [tool.pytest.ini_options] beside it is what pytest 8 reads.
        if (ini !== undefined) { settings.unreadable = `${file} [tool.pytest] is ignored before pytest 9, which reads [tool.pytest.ini_options]`; return settings; }
        return native(file, nativeBody, index + 1);
      }
    }
    const body = section(file, text, header);
    if (body === undefined) {
      if (file === "pytest.ini" || file === ".pytest.ini") return settings;
      continue;
    }
    if (djangoOption.test(body)) settings.djangoConfig = file;
    if (file === "pyproject.toml" && unclassified(body)) { settings.unreadable = `${file} key DiffCI can't classify`; return settings; }
    for (const key of keys) {
      if (file === "pyproject.toml") {
        const match = new RegExp(`${keyAt(key)}[ \\t]*("[^"]*"|'[^']*')`, "m").exec(body);
        const array = new RegExp(`${keyAt(key)}[ \\t]*(?=\\[)`, "m").exec(body);
        // A multi-line string would otherwise match as an empty one. Its contents are read as one string;
        // a basic string's line-ending backslash only joins lines. An unterminated one cannot be read.
        const multiline = new RegExp(`${keyAt(key)}[ \\t]*("""|'{3})([\\s\\S]*?)\\1`, "m").exec(body);
        if (multiline) apply(file, key, splitList(multiline[1] === '"""' ? multiline[2]!.replace(/\\\r?\n/g, " ") : multiline[2]!));
        else if (new RegExp(`${keyAt(key)}[ \\t]*(?:"""|'{3})`, "m").test(body)) settings.unreadable = `${file} ${key}`;
        else if (array) {
          const values = readTomlStringArray(body, array.index + array[0].length);
          if (values) apply(file, key, key === "addopts" ? values.flatMap(splitList) : values);
          else settings.unreadable = `${file} ${key}`;
        } else if (match) apply(file, key, splitList(match[1]!));
        else if (new RegExp(keyAt(key), "m").test(body)) settings.unreadable = `${file} ${key}`;
      } else {
        // INI values continue on indented lines, so a key starts at the beginning of a line.
        const match = new RegExp(`^${key}\\s*=\\s*(.*(?:\\r?\\n[ \\t]+.*)*)`, "m").exec(body);
        if (match) apply(file, key, splitList(match[1]!));
      }
    }
    return settings;
  }
  return settings;
}

function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${glob.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);
}

/** One path segment against one shell-style glob segment, as Python's `fnmatch` reads it. */
function segmentMatches(glob: string, segment: string): boolean {
  const source = glob.replace(/\[!/g, "[^").replace(/[.+${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  try { return new RegExp(`^${source}$`).test(segment); } catch { return glob === segment; }
}

/** Whether `segments` starts with directories (or is a file) that `glob` names; `**` spans any depth. */
function globPrefixMatches(glob: readonly string[], segments: readonly string[]): boolean {
  if (!glob.length) return true;
  const [head, ...rest] = glob;
  if (head === "**") return segments.some((_, index) => globPrefixMatches(rest, segments.slice(index))) || globPrefixMatches(rest, []);
  return segments.length > 0 && segmentMatches(head!, segments[0]!) && globPrefixMatches(rest, segments.slice(1));
}

export function isPytestFile(path: string, settings: PytestSettings): boolean {
  const base = posix.basename(path);
  if (!settings.pythonFiles.some((glob) => globToRegExp(glob).test(base))) return false;
  if (!settings.testpaths.length) return true;
  return settings.testpaths.some((root) => {
    const clean = root.replace(/^\.\//, "").replace(/\/$/, "");
    if (clean === "." || clean === "") return true;
    // pytest expands each testpaths entry with glob.iglob(entry, recursive=True).
    if (/[*?[]/.test(clean)) return globPrefixMatches(clean.split("/"), path.split("/"));
    return path === clean || path.startsWith(`${clean}/`);
  });
}

/** Sources and templates of a Python module that NATIVE_SOURCE leaves out. */
const MODULE_TEMPLATE = /\.(?:in|tmpl|template|jinja2?|j2|mako|rs|f|f90|pyf|i)$/i;

/** Repository layout the import resolver needs beyond the Python files themselves. */
export interface PythonLayout {
  /** Directories below the root with their own `pyproject.toml` or `setup.py` (and their `src/`), searched after the root (#453). */
  projectRoots?: readonly string[];
  /** Named setuptools package_dir entries can rename the directory that provides a package. */
  mappedPackages?: ReadonlyMap<string, readonly string[]>;
  /** Normalised names of declared dependencies (`pyproject.toml`, `setup.py`, `setup.cfg`, `requirements*.txt`), see `normalizeDistribution`. */
  dependencies?: ReadonlySet<string>;
  /** Dotted names of compiled extension modules the build declares, to the node that stands for their build inputs (#455). */
  nativeModules?: ReadonlyMap<string, string>;
  /** Every repository file, to tell a module that is absent from one a build makes from a file here (#568). */
  allFiles?: readonly string[];
}

/** PEP 503 name normalisation, also applied to import names so `ruamel_yaml` meets `ruamel.yaml`. */
export function normalizeDistribution(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "_");
}

/** Project directories: every non-root directory holding `pyproject.toml` or `setup.py`, plus its `src/` when that holds Python files. */
export function pythonProjectRoots(allFiles: readonly string[]): string[] {
  const pythonDirs = new Set<string>();
  for (const file of allFiles) if (isPythonSource(file)) pythonDirs.add(posix.dirname(file));
  const fileSet = new Set(allFiles);
  const roots: string[] = [];
  for (const file of allFiles) {
    const base = posix.basename(file);
    if (base !== "pyproject.toml" && base !== "setup.py") continue;
    const dir = posix.dirname(file);
    // A `setup.py` inside a regular package is a module of that package (dify's Flask
    // `api/controllers/console/setup.py`), not a project: as a root it made `controllers/console/socketio/`
    // a first-party `socketio` that hid the installed python-socketio (#460).
    if (base === "setup.py" && fileSet.has(`${dir}/__init__.py`)) continue;
    if (dir === "." || dir.split("/").some((part) => EXCLUDED_DIRS.has(part) || part === "node_modules")) continue;
    if (!roots.includes(dir)) roots.push(dir);
    const src = `${dir}/src`;
    if (!roots.includes(src) && [...pythonDirs].some((d) => d === src || d.startsWith(`${src}/`))) roots.push(src);
  }
  return roots.sort();
}

/** Literal setuptools paths are relative to the packaging file, independently of pytest's config search. */
function setuptoolsPackages(allFiles: readonly string[], read: (path: string) => string | undefined, parsed: Record<string, PythonFileImports>) {
  const roots = new Set<string>();
  const mappedPackages = new Map<string, string[]>();
  for (const file of allFiles) {
    const base = posix.basename(file);
    if (!["pyproject.toml", "setup.cfg", "setup.py"].includes(base)) continue;
    const dir = posix.dirname(file);
    if (dir.split("/").some((part) => EXCLUDED_DIRS.has(part) || part === "node_modules")) continue;
    const add = (name: string, path: string) => {
      if (!path || /^(?:[A-Za-z]:|[/\\])/.test(path)) return;
      const root = posix.join(dir, path.replaceAll("\\", "/")).replace(/\/$/, "");
      if (root === ".." || root.startsWith("../")) return;
      if (name) {
        const dirs = mappedPackages.get(name) ?? [];
        dirs.push(root);
        mappedPackages.set(name, dirs);
      } else if (root !== ".") roots.add(root);
    };
    if (base === "setup.py") {
      if (dir !== "." && parsed[posix.join(dir, "__init__.py")]) continue; // A module inside a package (#460).
      for (const [name, path] of parsed[file]?.packageDirs ?? []) add(name, path);
      continue;
    }
    const text = read(file);
    if (!text) continue;
    if (base === "setup.cfg") {
      const option = (header: string, key: string) => {
        const body = section(base, text, header) ?? "";
        const value = new RegExp("^" + key + "[ \\t]*=[ \\t]*(.*(?:\\r?\\n[ \\t]+.*)*)", "im").exec(body)?.[1] ?? "";
        return value.split(/[,\n]/).map((part) => part.trim()).filter((part) => part && !/^[#;]/.test(part));
      };
      for (const entry of option("options", "package[_-]dir")) {
        const match = /^([\w.]*)\s*=\s*(.+)$/.exec(entry);
        if (match) add(match[1]!, match[2]!);
      }
      for (const path of option("options.packages.find", "where")) add("", path);
      continue;
    }
    const setup = section(base, text, "tool.setuptools") ?? "";
    const inline = /^[ \t]*package-dir[ \t]*=[ \t]*\{([^}\n]*)\}/m.exec(setup)?.[1];
    const table = section(base, text, "tool.setuptools.package-dir") ?? "";
    for (const entry of inline?.split(",") ?? table.split("\n")) {
      const match = /^\s*(?:(["'])([\w.]*)\1|(\w+))\s*=\s*(["'])([^"'\\]+)\4\s*(?:#.*)?$/.exec(entry);
      if (match) add(match[2] ?? match[3]!, match[5]!);
    }
    const find = section(base, text, "tool.setuptools.packages.find") ?? "";
    const where = /^[ \t]*where[ \t]*=[ \t]*(?=\[)/m.exec(find);
    if (where) for (const path of readTomlStringArray(find, where.index + where[0].length) ?? []) add("", path);
  }
  return { roots, mappedPackages };
}

/**
 * Distribution names a repository declares. Deliberately loose (any quoted requirement string in the
 * packaging files, every requirement line). This identifies namespace packages that yield to installed
 * distributions (#452) and pytest dependencies that make a Django runner recommendation uncertain.
 */
export function declaredPythonDependencies(allFiles: readonly string[], read: (path: string) => string | undefined, pytestDirs?: string[]): Set<string> {
  const names = new Set<string>();
  for (const file of allFiles) {
    if (file.split("/").some((part) => EXCLUDED_DIRS.has(part) || part === "node_modules")) continue;
    const base = posix.basename(file);
    const requirements = /^requirements[^/]*\.(?:txt|in)$/.test(base) || (/\.(?:txt|in)$/.test(base) && posix.basename(posix.dirname(file)) === "requirements");
    if (!requirements && !["pyproject.toml", "setup.py", "setup.cfg"].includes(base) && !(pytestDirs && base === "Pipfile")) continue;
    const text = read(file);
    if (text === undefined) continue;
    const dir = posix.dirname(file);
    // A requirements/dev.txt can configure a backend below the directory containing requirements/.
    const owner = requirements && posix.basename(dir) === "requirements" ? posix.dirname(dir) : dir;
    const pytestDir = owner === "." ? "" : owner;
    if (pytestDirs && (base === "pyproject.toml" || base === "Pipfile")
      && /^[ \t]*(["']?)pytest(?:[-_.]+django)?\1[ \t]*=/im.test(text)) pytestDirs.push(pytestDir);
    if (base === "Pipfile") continue;
    const add = (name: string | undefined) => {
      if (!name) return;
      const normalized = normalizeDistribution(name);
      names.add(normalized);
      if (normalized === "pytest" || normalized === "pytest_django") pytestDirs?.push(pytestDir);
    };
    if (requirements || base === "setup.cfg") for (const match of text.matchAll(/^[ \t]*([A-Za-z0-9][A-Za-z0-9._-]*)[ \t]*(?:\[[^\]]*\])?[ \t]*(?:[<>=!~;@#]|$)/gm)) add(match[1]);
    if (base !== "setup.cfg") for (const match of text.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)[ \t]*(?:\[[^\]]*\])?[ \t]*(?:[<>=!~;@][^"'\n]*)?["']/g)) add(match[1]);
  }
  return names;
}

const isCMakeFile = (path: string) => posix.basename(path) === "CMakeLists.txt" || path.endsWith(".cmake");

/** One project's compiled extension modules and the files their build reads. */
export interface PythonNativeBuild {
  /** The `setup.py` that declares the extensions. */
  setupPy: string;
  /** Dotted module names, such as `vllm._C`. */
  modules: string[];
  /** Build inputs, sorted: CMake files and native sources. */
  inputs: string[];
  /** The input that stands for the extensions in the graph: importers depend on it and it depends on every other input. */
  node: string;
}

/** The text between the parenthesis at `open` and its match, skipping quoted strings; undefined when unbalanced. */
function callArguments(text: string, open: number): string | undefined {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '"' || char === "'") {
      const end = text.indexOf(char, index + 1);
      if (end === -1) return undefined;
      index = end;
    } else if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  return undefined;
}

/** The strings of a literal Python list `[ "a", 'b', ]`; undefined when any element is not a plain string literal. */
function literalStringList(text: string): string[] | undefined {
  const body = /^\s*\[([^\]]*)\]/.exec(text)?.[1];
  if (body === undefined) return undefined;
  const items = body.split(",").map((item) => item.trim()).filter(Boolean);
  const values = items.map((item) => /^(["'])([^"'\\]*)\1$/.exec(item)?.[2]);
  return values.every((value): value is string => value !== undefined) ? values : undefined;
}

/**
 * Compiled extension modules a Python project builds, read statically (#455). vLLM builds `vllm._C`,
 * `vllm._moe_C` and a dozen more with CMake, driven by `setup.py`; they install as `vllm/_C*.so` with no
 * `.py` source, so every import of one was an unresolved first-party module and kept the plan FULL.
 *
 * Names come from `setup.py`, the source of truth: each `Extension(...)`-style call (`Extension`,
 * `CMakeExtension`, `Pybind11Extension`, torch's `CUDAExtension`, ...) whose name is a string literal,
 * positional or `name=`. A computed name (`f"vllm.{x}"`, a variable) is not recognised, so an import of it
 * stays unresolved and falls back as before, with the module named.
 *
 * What the build reads decides what an extension depends on, and a wrong guess there would be a false
 * green, so the inputs are deliberately wide and a build that can't be bounded is not recognised:
 * - A CMake-driven extension (`CMakeExtension`, or a call with an empty `sources=[]`) depends on every
 *   CMake file of the project (`CMakeLists.txt`, `*.cmake`), every native source under its `csrc/` and
 *   `cmake/`, and every native source in a file or directory any CMake file names. Without CMake files
 *   there is nothing to bound it, so it is not recognised.
 * - Any other extension needs a literal list of source strings (`sources=[...]` or the second positional
 *   argument): it depends on those files and on every native source in their directories (headers beside
 *   them). A computed list (`glob(...)`) is not recognised.
 * Only native sources and CMake files become inputs: a `.json` or `.md` beside them keeps its own handling
 * (readers by name), which modelling it as an extension input would narrow.
 *
 * CMake target names are mapped only where the package destination is written out:
 * `define_extension_target(<name> ... DESTINATION <dir>)` (vLLM's helper) or
 * `install(TARGETS <name> ... DESTINATION <dir>)` for a `pybind11_add_module` / `python_add_library` /
 * `Python_add_library` target, as `<dir as dots>.<name>`. They count only beside a `setup.py` that already
 * declares a CMake-driven extension, whose CMake build installs into the package (vLLM's `_moe_C` and
 * `_rocm_C` are CMake targets setup.py never names). A name that is never imported changes nothing.
 *
 * The root `setup.py` is not an input: a change to it is a Python project file and already runs the full
 * suite. A nested project's `setup.py` is one; when it has a computed import its extensions are not
 * recognised, since depending on it would make every importer reach that computed load.
 * Build-time vendored packages (`vllm.vllm_flash_attn.*`) are not extensions and stay unresolved.
 */
export function pythonNativeExtensions(allFiles: readonly string[], read: (path: string) => string | undefined): PythonNativeBuild[] {
  const fileSet = new Set(allFiles);
  const usable = allFiles.filter((file) => !file.split("/").some((part) => EXCLUDED_DIRS.has(part) || part === "node_modules" || part.endsWith(".egg-info")));
  // Native sources by every directory above them ("" for all), so a lookup is one map read.
  const nativeByDir = new Map<string, string[]>();
  for (const file of usable) {
    if (!NATIVE_SOURCE.test(file)) continue;
    for (let parent = posix.dirname(file); ; parent = posix.dirname(parent)) {
      const key = parent === "." ? "" : parent;
      (nativeByDir.get(key) ?? nativeByDir.set(key, []).get(key)!).push(file);
      if (!key) break;
    }
  }
  const nativeUnder = (prefix: string): readonly string[] => nativeByDir.get(prefix) ?? [];
  const builds: PythonNativeBuild[] = [];
  for (const setupPy of usable) {
    if (posix.basename(setupPy) !== "setup.py") continue;
    const dir = posix.dirname(setupPy) === "." ? "" : posix.dirname(setupPy);
    // A setup.py inside a regular package is a module, not a project (#460).
    if (fileSet.has(dir ? `${dir}/__init__.py` : "__init__.py")) continue;
    const text = read(setupPy);
    if (text === undefined) continue;
    const at = (path: string) => posix.normalize(dir ? `${dir}/${path}` : path).replace(/^\.\//, "");
    const inProject = (file: string) => !dir || file.startsWith(`${dir}/`);
    const cmakeFiles = usable.filter((file) => inProject(file) && isCMakeFile(file));
    const modules = new Set<string>();
    const inputs = new Set<string>();
    let cmakeDriven = false;
    for (const call of text.matchAll(/(^|[^\w])(\w*Extension)\s*\(/g)) {
      // `class CMakeExtension(Extension):` defines the helper; it declares no module.
      if (/\bclass\s+$/.test(text.slice(Math.max(0, call.index! - 16), call.index! + call[1]!.length))) continue;
      const args = callArguments(text, call.index! + call[0].length - 1);
      if (args === undefined) continue;
      const name = /^\s*(["'])([A-Za-z_][\w.]*)\1\s*(?:,|$)/.exec(args)?.[2]
        ?? /(?:^|,)\s*name\s*=\s*(["'])([A-Za-z_][\w.]*)\1\s*(?:,|$)/.exec(args)?.[2];
      if (!name) continue;
      const sourcesText = /(?:^|,)\s*sources\s*=\s*(\[[^\]]*\])/.exec(args)?.[1]
        ?? /^\s*(["'])[A-Za-z_][\w.]*\1\s*,\s*(\[[^\]]*\])/.exec(args)?.[2];
      const sources = sourcesText === undefined ? undefined : literalStringList(sourcesText);
      if (/CMake/.test(call[2]!) || (sources !== undefined && sources.length === 0)) {
        if (!cmakeFiles.length) continue;
        cmakeDriven = true;
        modules.add(name);
        continue;
      }
      if (!sources?.length) continue;
      const files = sources.map(at);
      if (!files.every((file) => fileSet.has(file))) continue;
      modules.add(name);
      for (const file of files) {
        inputs.add(file);
        const parent = posix.dirname(file) === "." ? "" : posix.dirname(file);
        // Headers beside the sources; at the repository root only the listed files themselves.
        if (parent) for (const sibling of nativeUnder(parent)) inputs.add(sibling);
      }
    }
    if (cmakeDriven) {
      for (const file of cmakeFiles) inputs.add(file);
      for (const prefix of ["csrc", "cmake"]) for (const file of nativeUnder(at(prefix))) inputs.add(file);
      for (const cmake of cmakeFiles) {
        const source = read(cmake);
        if (source === undefined) continue;
        const cmakeDir = posix.dirname(cmake) === "." ? "" : posix.dirname(cmake);
        // Every path a CMake file names, relative to it or to the project: a listed source, or a
        // directory whose native sources it globs or adds.
        for (const token of new Set(source.split(/[\s"()]+/))) {
          const path = token.replace(/^\$\{(?:CMAKE_CURRENT_SOURCE_DIR|CMAKE_CURRENT_LIST_DIR|PROJECT_SOURCE_DIR|CMAKE_SOURCE_DIR)\}\/?/, "").replace(/\/\*.*$/, "").replace(/\/$/, "");
          if (!path || path.includes("$") || path.startsWith("/") || path === "." || path.startsWith("..")) continue;
          for (const base of new Set([cmakeDir, dir])) {
            const candidate = posix.normalize(base ? `${base}/${path}` : path);
            if (fileSet.has(candidate) && (NATIVE_SOURCE.test(candidate) || isCMakeFile(candidate))) inputs.add(candidate);
            if (candidate !== "." && candidate !== dir) for (const file of nativeUnder(candidate)) inputs.add(file);
          }
        }
        // Targets installed into the package under a literal destination.
        const destination = (value: string | undefined) => value && !value.includes("$") ? value.replace(/^\.\//, "").replace(/\/$/, "").split("/").filter(Boolean).join(".") : undefined;
        for (const match of source.matchAll(/\bdefine_extension_target\s*\(\s*([A-Za-z_]\w*)\b([^)]*)\)/g)) {
          const target = destination(/\bDESTINATION\s+"?([\w./-]+)"?/.exec(match[2]!)?.[1]);
          if (target) modules.add(`${target}.${match[1]}`);
        }
        const libraries = new Set([...source.matchAll(/\b(?:pybind11_add_module|nanobind_add_module|[Pp]ython3?_add_library)\s*\(\s*([A-Za-z_]\w*)\b/g)].map((match) => match[1]!));
        for (const match of source.matchAll(/\binstall\s*\(\s*TARGETS\s+([^)]*)\)/g)) {
          const target = destination(/\bDESTINATION\s+"?([\w./-]+)"?/.exec(match[1]!)?.[1]);
          if (!target) continue;
          for (const name of match[1]!.split(/\s+/)) if (libraries.has(name)) modules.add(`${target}.${name}`);
        }
      }
    }
    if (!modules.size || !inputs.size) continue;
    if (dir) inputs.add(setupPy);
    const sorted = [...inputs].sort();
    const rootCMake = dir ? `${dir}/CMakeLists.txt` : "CMakeLists.txt";
    const node = inputs.has(rootCMake) ? rootCMake : sorted.find((file) => file !== setupPy) ?? sorted[0]!;
    builds.push({ setupPy, modules: [...modules].sort(), inputs: sorted, node });
  }
  return builds;
}

/** The directory of an installed app, its owning Python file, and the project that installed it. */
interface DjangoApp {
  directory: string;
  owner: string;
  project: string;
}

/**
 * Turns the `ast` imports into repository edges. Pure, so it is tested without an interpreter.
 */
export function resolvePythonGraph(files: readonly string[], parsed: Record<string, PythonFileImports>, settings: PytestSettings, tests: ReadonlySet<string>, isIgnored: (path: string) => boolean = () => false, layout: PythonLayout = {}): {
  edges: Array<{ from: string; to: string }>;
  blockers: string[];
  /** Static missing edges, scoped to the importer and any matching packages outside the search roots. */
  unresolved: Array<{ importer: string; reason: string; packageDirs?: string[] }>;
  computedImportPaths: string[];
  djangoApps: DjangoApp[];
  /** Nodes of `layout.nativeModules` that some import reached (#455). */
  nativeNodes: string[];
} {
  const known = new Set(files);
  const nativeNodes = new Set<string>();
  const djangoApps: DjangoApp[] = [];
  const edges: Array<{ from: string; to: string }> = [];
  const seen = new Set<string>();
  const edge = (from: string, to: string) => {
    const key = `${from}\n${to}`;
    if (from === to || seen.has(key)) return;
    seen.add(key);
    edges.push({ from, to });
  };
  const blockers: string[] = [];
  const unresolved: Array<{ importer: string; reason: string; packageDirs?: string[] }> = [];
  const computedImportPaths: string[] = [];
  const roots = [...new Set(["", "src", ...settings.pythonpath.map((path) => path.replace(/^\.\//, "").replace(/\/$/, "").replace(/^\.$/, "")), ...(layout.projectRoots ?? [])])];
  // Every directory that holds a Python file at any depth: a PEP 420 namespace package when it has no
  // __init__.py. A directory without Python files (TensorRT's build-script `packaging/`) is never one (#452).
  const pythonDirs = new Set<string>();
  for (const file of files) {
    for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir)) {
      if (pythonDirs.has(dir)) break;
      pythonDirs.add(dir);
    }
  }
  const isPackageDir = (dir: string) => known.has(posix.join(dir, "__init__.py"));
  // A package may be installed from a root we could not infer (#553). Index only outermost
  // packages so app/logging does not make the standard library's logging a local import.
  const packageDirs = new Map<string, string[]>();
  for (const dir of pythonDirs) {
    if (!isPackageDir(dir) || isPackageDir(posix.dirname(dir))) continue;
    const name = posix.basename(dir);
    const dirs = packageDirs.get(name) ?? [];
    dirs.push(dir);
    packageDirs.set(name, dirs);
  }
  // Every directory that could be the unknown root of a top-level name: it holds `name.py` or a `name/`
  // directory with Python files, and is not itself a package. Includes modules and namespace packages,
  // which have no __init__.py for `packageDirs` to find.
  const possibleRoots = new Map<string, Set<string>>();
  for (const path of [...files, ...pythonDirs]) {
    const parent = posix.dirname(path);
    if (isPackageDir(parent)) continue;
    const name = posix.basename(path, ".py");
    let dirs = possibleRoots.get(name);
    if (!dirs) possibleRoots.set(name, dirs = new Set());
    dirs.add(parent === "." ? "" : parent);
  }
  const firstParty = new Set<string>();
  for (const file of files) {
    for (const root of roots) {
      const prefix = root ? `${root}/` : "";
      if (!file.startsWith(prefix)) continue;
      const top = file.slice(prefix.length).split("/")[0]!;
      firstParty.add(top.replace(/\.py$/, ""));
    }
  }
  const moduleCandidates = (base: string, parts: string[]): string[] => {
    const dir = [base, ...parts].filter(Boolean).join("/");
    return [`${dir}.py`, `${dir}/__init__.py`];
  };
  const parentInits = (base: string, parts: string[]): string[] => {
    // Parent packages run their __init__.py on import.
    const inits: string[] = [];
    for (let depth = 1; depth < parts.length; depth += 1) {
      const init = [base, ...parts.slice(0, depth), "__init__.py"].filter(Boolean).join("/");
      if (known.has(init)) inits.push(init);
    }
    return inits;
  };
  /** A module file or regular package (`__init__.py`) under one search root. */
  const moduleFiles = (base: string, parts: string[]): string[] | undefined => {
    const candidate = moduleCandidates(base, parts).find((path) => known.has(path));
    return candidate ? [candidate, ...parentInits(base, parts)] : undefined;
  };
  const isNamespaceDir = (base: string, parts: string[]) => parts.length > 0 && pythonDirs.has([base, ...parts].filter(Boolean).join("/"));
  /**
   * Python's own order: a module or regular package in any search root wins; only when none exists do
   * namespace directories (PEP 420, no __init__.py) make the package. Importing one runs no code of its
   * own, so it resolves to the parent packages' __init__.py files alone, possibly none (#451).
   */
  const resolveModule = (bases: readonly string[], parts: string[]): string[] | undefined => {
    for (const base of bases) { const found = moduleFiles(base, parts); if (found) return found; }
    for (const base of bases) if (isNamespaceDir(base, parts)) return parentInits(base, parts);
    return undefined;
  };
  // A named package_dir maps the import prefix itself, leaving relative imports on disk unchanged.
  const resolveAbsolute = (bases: readonly string[], parts: string[]): string[] | undefined => {
    const ordinary = resolveModule(bases, parts);
    if (!layout.mappedPackages?.size) return ordinary;
    // Multiple projects may expose the same name. Keep every plausible edge.
    let targets = ordinary;
    for (let depth = 1; depth <= parts.length; depth++) {
      const dirs = layout.mappedPackages.get(parts.slice(0, depth).join("."));
      for (const dir of dirs ?? []) {
        const path = dir === "." ? [] : dir.split("/");
        const mapped = resolveModule([""], [...path, ...parts.slice(depth)]);
        if (mapped) targets = [...targets ?? [], ...mapped];
      }
    }
    return targets;
  };
  /**
   * The files an import would reach if one of its `possibleRoots` were on sys.path. The build may put any of
   * them there, so all of them count: when none is, the extra edge selects a test too many, never too few.
   */
  const locateModule = (parts: string[], names: readonly string[]): string[] => [...possibleRoots.get(parts[0]!) ?? []].flatMap((root) => {
    const target = resolveModule([root], parts);
    return target ? [...target, ...names.flatMap((name) => resolveModule([root], [...parts, name]) ?? [])] : [];
  });
  /** Whether some segment of the module path exists nowhere under any of `bases`: the code is absent, not mis-resolved (#454). */
  const pathAbsent = (bases: readonly string[], parts: string[]): boolean => bases.every((base) =>
    parts.some((_, index) => !moduleFiles(base, parts.slice(0, index + 1)) && !isNamespaceDir(base, parts.slice(0, index + 1))));
  // What a build could make a missing module from: a file with its name and another extension
  // (`_fast.pyx`, `version.py.in`), or a compiled source below the module's directory. A copy to fill in by
  // hand (`local_settings.py.example`) and prose are not.
  const buildInputs = new Set<string>();
  // The same for `from pkg import _fast`, where the name may be anything the package defines: only a file that
  // is source code or a template of it says that the name is a module (#579).
  const moduleSources = new Set<string>();
  for (const file of layout.allFiles ?? []) {
    if (known.has(file) || /\.(?:example|sample|dist|md|rst|txt)$/i.test(file)) continue;
    const name = posix.basename(file).split(".")[0]!;
    if (name) buildInputs.add(posix.join(posix.dirname(file), name));
    if (name && (NATIVE_SOURCE.test(file) || MODULE_TEMPLATE.test(file))) moduleSources.add(posix.join(posix.dirname(file), name));
    if (NATIVE_SOURCE.test(file)) for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir)) buildInputs.add(`${dir}/`);
  }
  const maybeBuilt = (bases: readonly string[], parts: readonly string[]): boolean => bases.some((base) =>
    parts.some((_, index) => {
      const prefix = parts.slice(0, index + 1);
      // A `config.json` beside the package `config/` says nothing about `config.local_settings`.
      if (moduleFiles(base, prefix) || isNamespaceDir(base, prefix)) return false;
      const path = posix.join(base, ...prefix);
      return buildInputs.has(path) || (index === parts.length - 1 && buildInputs.has(`${posix.dirname(path)}/`));
    }));
  /** A top-level name that only namespace directories provide; an installed regular package of that name wins (#452). */
  const namespaceOnly = (name: string) => roots.every((root) => !moduleFiles(root, [name])) && roots.some((root) => isNamespaceDir(root, [name]));
  // pytest's default `prepend` import mode puts the basedir on sys.path: the file's own directory when
  // it is not in a package, otherwise the first directory above its package (the nearest ancestor
  // without `__init__.py`). Undefined when the package reaches the repository root.
  const basedirOf = (dir: string): string | undefined => {
    let base = dir;
    while (isPackageDir(base)) {
      if (!base) return undefined;
      base = posix.dirname(base) === "." ? "" : posix.dirname(base);
    }
    return base;
  };
  /** The node of a compiled extension module the build declares, by dotted name (#455). */
  const nativeNode = (module: string): string | undefined => layout.nativeModules?.get(module);
  /** The dotted name of `parts` under the package directory `base`, for each search root `base` lies in. */
  const dottedUnder = (base: string, parts: string[]): string[] => roots.flatMap((root) => {
    if (root && base !== root && !base.startsWith(`${root}/`)) return [];
    const inside = root ? base.slice(root.length + 1) : base;
    return [[...(inside ? inside.split("/") : []), ...parts].join(".")];
  });
  for (const file of files) {
    const entry = parsed[file];
    if (!entry || entry.error) { blockers.push(`Python file could not be parsed (${entry?.error ?? "no result"}): ${file}`); continue; }
    // A computed import can only affect a test that reaches this file. Hand it to the shared
    // computed-import rule, which selects those runners for every code change. Making it an adapter
    // blocker instead turned an unused Prefect benchmark into a repository-wide pytest fallback (#382).
    if (entry.dynamic) computedImportPaths.push(file);
    const dir = posix.dirname(file) === "." ? "" : posix.dirname(file);
    const basedir = basedirOf(dir);
    const fileRoots = basedir === undefined || roots.includes(basedir) ? roots : [...roots, basedir];
    const add = (targets: string[] | undefined) => { for (const to of targets ?? []) edge(file, to); };
    // An import of a compiled extension depends on what its build reads, through the build's node.
    const addNative = (names: string[]): boolean => {
      const node = names.map(nativeNode).find(Boolean);
      if (!node) return false;
      edge(file, node);
      nativeNodes.add(node);
      return true;
    };
    // `namesMustBeModules: false` accepts `from module import Name` once the module itself resolves. It
    // proves less than the default, so it only ever silences a missing fallback edge, never a found one.
    const importResolves = (module: string, level: number, names: string[], namesMustBeModules = true): boolean => {
      if (!namesMustBeModules) return importResolves(module, level, [], true);
      if (level > 0) {
        let base = dir;
        for (let up = 1; up < level; up += 1) base = posix.dirname(base) === "." ? "" : posix.dirname(base);
        const parts = module ? module.split(".") : [];
        const target = parts.length ? resolveModule([base], parts) : known.has(base ? `${base}/__init__.py` : "__init__.py") || pythonDirs.has(base) ? [] : undefined;
        // A package alone does not prove `from package import name`: the name can be absent or be
        // conditionally exported. A fallback is suppressible only when every imported name is a
        // concrete sibling module/package (or there are no imported names).
        return names.length
          ? names.every((name) => Boolean(resolveModule([base], [...parts, name])))
          : Boolean(target);
      }
      const parts = module.split(".");
      return Boolean(resolveAbsolute(fileRoots, parts)) && (!names.length || names.every((name) => Boolean(resolveAbsolute(fileRoots, [...parts, name]))));
    };
    if (entry.django) {
      // Try the directory containing manage.py and its own search roots, then shared modules at the
      // repository root. A sibling project's pyproject.toml must not supply a missing URL module.
      const { root, modules, apps, userLabels } = entry.django;
      const bases = root ? [root, ...roots.filter((base) => base.startsWith(root + "/")), ""] : roots;
      const lookup = (name: string) => resolveModule(bases, name.split("."));
      for (const module of modules) add(lookup(module));
      const labelCounts = new Map<string, number>();
      for (const app of new Set(apps)) {
        const explicit = /^(.+)\.apps\.([^.]+)$/.exec(app);
        const pkg = explicit?.[1] ?? app;
        const configuration = lookup(pkg + ".apps");
        add(configuration);
        const configs = configuration?.[0] ? parsed[configuration[0]]?.django?.configs ?? [] : [];
        const config = explicit ? configs.find(([name]) => name === explicit[2]) : configs.length === 1 ? configs[0] : undefined;
        const name = config?.[1] ?? pkg;
        const appFiles = lookup(name);
        const models = lookup(name + ".models");
        add(appFiles);
        add(models);
        // Only a regular package's own initializer establishes its directory. A module file
        // shadows namespace directories, and a namespace app can contain just templates.
        const dirs = bases.map((base) => posix.join(base, ...name.split(".")));
        const regular = dirs.find((dir) => appFiles?.[0] === dir + "/__init__.py");
        const singleFile = dirs.some((dir) => appFiles?.[0] === dir + ".py");
        const candidates = singleFile ? [] : regular ? [regular] : dirs;
        // A namespace import can return a parent's initializer. Use a startup module inside the
        // app when possible, otherwise connect its assets to the file that installed it.
        for (const dir of candidates) {
          const owner = [appFiles?.[0], configuration?.[0], models?.[0]].find((path) => path?.startsWith(dir + "/")) ?? file;
          djangoApps.push({ directory: dir, owner, project: root });
        }
        const label = config?.[2] ?? name.split(".").pop()!;
        labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
      }
      // AUTH_USER_MODEL names an installed app's models module by label. Never resolve label.User
      // as a Python import. A unique match already has its models edge from app loading above.
      for (const label of userLabels) {
        if ((labelCounts.get(label) ?? 0) > 1) {
          const message = `Ambiguous Django app label ${label} for AUTH_USER_MODEL in ${file} requires full validation`;
          unresolved.push({ importer: file, reason: message });
        }
      }
    }
    for (const [module, level, names, options] of entry.imports ?? []) {
      const fallbackIsUnreachable = options?.fallbackWhen?.length
        ? options.fallbackWhen.every(([tryModule, tryLevel, tryNames]) => importResolves(tryModule, tryLevel, tryNames))
        : false;
      // A test that explicitly expects an import error has no source dependency, and a conventional
      // fallback handler is unreachable when every protected import is known to resolve.
      if (options?.expectedMissing || fallbackIsUnreachable) continue;
      // An ImportError fallback whose protected modules all exist is kept for other versions of a
      // dependency (Prefect's integrations import a module older Prefect releases had, #416). Its resolvable
      // targets keep their edges in case a protected name is absent, but a missing one is not a hole: a
      // file that does not exist cannot be changed. An unresolved import under TYPE_CHECKING never runs.
      const optionalFallback = Boolean(options?.fallbackWhen?.length)
        && options!.fallbackWhen!.every(([tryModule, tryLevel, tryNames]) => importResolves(tryModule, tryLevel, tryNames, false));
      // A guarded import of a module whose path is absent from the tree is internal-only code of an
      // open-source mirror (`if is_fbcode(): from pkg.fb import x`); the guard keeps it from running here.
      // A `try` also covers a compiled or generated module that may not be built, so there the tree must hold
      // nothing it could be built from: a change to that source has to keep reaching the importer (#568, #579).
      const recordMissing = (reason: string, absent: boolean, built: () => boolean, candidates?: readonly string[]) => {
        if (optionalFallback || options?.typeChecking || (options?.guarded && absent)) return;
        if (options?.errorsAbsorbed && absent && !built()) return;
        unresolved.push({ importer: file, reason, ...(candidates && { packageDirs: [...candidates] }) });
      };
      if (level > 0) {
        let base = dir;
        for (let up = 1; up < level; up += 1) base = posix.dirname(base) === "." ? "" : posix.dirname(base);
        const parts = module ? module.split(".") : [];
        const init = base ? `${base}/__init__.py` : "__init__.py";
        const target = parts.length ? resolveModule([base], parts) : known.has(init) ? [init] : undefined;
        const submodules = names.map((name) => resolveModule([base], [...parts, name])).filter((found): found is string[] => Boolean(found));
        // `from . import _C` inside the package, or `from ._C import op`.
        const native = (parts.length && !target && addNative(dottedUnder(base, parts)))
          || names.map((name) => !resolveModule([base], [...parts, name]) && addNative(dottedUnder(base, [...parts, name]))).some(Boolean);
        if (native && !target) { for (const found of submodules) add(found); add(parentInits(base, parts)); continue; }
        // `from . import x` in a namespace package has no __init__.py, only the submodule.
        if (!target && !submodules.length) {
          const generated = (parts.length ? moduleCandidates(base, parts) : names.flatMap((name) => moduleCandidates(base, [...parts, name]))).some(isIgnored);
          const absent = parts.length ? pathAbsent([base], parts) : names.every((name) => pathAbsent([base], [name]));
          const built = () => parts.length ? maybeBuilt([base], parts) : names.some((name) => maybeBuilt([base], [name]));
          if (!generated) recordMissing(`Unresolved relative import in ${file}: ${".".repeat(level)}${module}`, absent, built);
          continue;
        }
        add(target);
        for (const found of submodules) add(found);
        if (options?.errorsAbsorbed) for (const name of names) {
          const path = [...parts, name];
          if (!resolveModule([base], path) && moduleSources.has(posix.join(base, ...path)) && !addNative(dottedUnder(base, path))) recordMissing(`Unresolved relative import in ${file}: ${".".repeat(level)}${path.join(".")}`, true, () => true);
        }
        continue;
      }
      const parts = module.split(".");
      const target = resolveAbsolute(fileRoots, parts);
      // `import vllm._C` / `from vllm._C import op`: the module is compiled, so it has no `.py` file. Its
      // parent packages still run their `__init__.py` on import.
      if (!target && addNative([module])) {
        for (const base of fileRoots) add(parentInits(base, parts));
        continue;
      }
      if (!target) {
        const top = parts[0]!;
        const reason = `Unresolved first-party Python import in ${file}: ${module}`;
        const located = locateModule(parts, names);
        add(located);
        // `from jax.tests.numerics import util` in jax-ml/jax means the root's `tests/numerics/`: its Bazel build
        // puts the repository's name before every path (#576). The import stays unresolved, since an installed
        // package could provide it, but a change to that file has to reach the importer.
        if (firstParty.has(top) && parts.length > 1) {
          const rest = parts.slice(1);
          const target = resolveModule([""], rest);
          if (target) add([...target, ...names.flatMap((name) => resolveModule([""], [...rest, name]) ?? [])]);
        }
        // Check bare imports too. An unrecognised root hides even the package initializer.
        if (!firstParty.has(top)) {
          const candidates = layout.mappedPackages?.get(top) ?? (located.length ? undefined : packageDirs.get(top));
          if (candidates) recordMissing(reason, false, () => true, candidates);
          continue;
        }
        // Only check gitignore for a known first-party submodule (#460).
        if (parts.length <= 1) continue;
        const generated = fileRoots.some((root) => moduleCandidates(root, parts).some(isIgnored));
        const external = namespaceOnly(top) && Boolean(layout.dependencies?.has(normalizeDistribution(top)));
        if (!generated && !external) recordMissing(reason, pathAbsent(fileRoots, parts), () => maybeBuilt(fileRoots, parts));
        continue;
      }
      add(target);
      // `from vllm import _C` names the compiled module as an attribute of its package.
      for (const name of names) {
        const found = resolveAbsolute(fileRoots, [...parts, name]);
        if (found) add(found);
        else if (!addNative([`${module}.${name}`]) && options?.errorsAbsorbed && fileRoots.some((root) => moduleSources.has(posix.join(root, ...parts, name)))) {
          recordMissing(`Unresolved first-party Python import in ${file}: ${module}.${name}`, true, () => true);
        }
      }
    }
    // pytest loads every conftest.py from the rootdir down to the test's directory first.
    if (tests.has(file)) {
      // Plugins named by `-p` in addopts are imported before any test is collected.
      for (const plugin of settings.plugins ?? []) {
        const parts = plugin.split(".");
        const target = resolveAbsolute(roots, parts) ?? locateModule(parts, []);
        if (target.length) add(target);
        else if (!plugin || firstParty.has(parts[0]!)) {
          const blocker = `Unresolved pytest plugin in addopts: -p ${plugin}`;
          if (!blockers.includes(blocker)) blockers.push(blocker);
        }
      }
      const segments = dir ? dir.split("/") : [];
      for (let depth = 0; depth <= segments.length; depth += 1) {
        const conftest = [...segments.slice(0, depth), "conftest.py"].join("/");
        if (known.has(conftest)) edge(file, conftest);
      }
    }
  }
  return { edges, blockers, unresolved, computedImportPaths, djangoApps, nativeNodes: [...nativeNodes].sort() };
}

const PYTEST_FILES = ["pytest.toml", ".pytest.toml", "pytest.ini", ".pytest.ini"];
const PYTEST_SECTION = /^[ \t]*\[(?:tool\.pytest(?:\.ini_options)?|pytest|tool:pytest)\][ \t]*(?:[#;].*)?$/m;

/** Whether `dir` ("" for the root) holds a file pytest would take its configuration from. */
function hasPytestConfig(dir: string, fileSet: ReadonlySet<string>, read: (path: string) => string | undefined): boolean {
  const at = (name: string) => dir ? `${dir}/${name}` : name;
  if (PYTEST_FILES.some((name) => fileSet.has(at(name)))) return true;
  return ["pyproject.toml", "tox.ini", "setup.cfg"].some((name) => fileSet.has(at(name)) && PYTEST_SECTION.test(read(at(name)) ?? ""));
}

/**
 * Directories below the root with their own pytest configuration, deepest last, when the root has none:
 * dify keeps `pyproject.toml`, `pytest.ini` and `conftest.py` in `api/` beside a TypeScript app, so the adapter
 * was never detected and every `.py` change was an unknown file (#460). Empty when the root is configured,
 * which keeps the root's settings for the whole repository as before.
 */
export function nestedPytestProjects(allFiles: readonly string[], read: (path: string) => string | undefined): string[] {
  const fileSet = new Set(allFiles);
  return hasPytestConfig("", fileSet, read) ? [] : nestedPytestConfigs(fileSet, read);
}

function nestedPytestConfigs(fileSet: ReadonlySet<string>, read: (path: string) => string | undefined): string[] {
  const dirs = new Set<string>();
  for (const file of fileSet) {
    const dir = posix.dirname(file);
    if (dir === "." || dirs.has(dir) || dir.split("/").some((part) => EXCLUDED_DIRS.has(part) || part === "node_modules")) continue;
    if (![...PYTEST_FILES, "pyproject.toml", "tox.ini", "setup.cfg"].includes(posix.basename(file))) continue;
    if (hasPytestConfig(dir, fileSet, read)) dirs.add(dir);
  }
  return [...dirs].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

/** Files that hold a repository's test commands: CI configuration, shell scripts and task runners. */
function isCommandFile(path: string): boolean {
  const base = posix.basename(path);
  if (/\.(?:sh|bash|mk)$/.test(base) || /^(?:GNUm|[Mm])akefile$|^\.?[Jj]ustfile$|^tox\.ini$/.test(base)) return true;
  return /\.ya?ml$/.test(base) && (!path.includes("/") || path.split("/").slice(0, -1).some((part) => part.startsWith(".")));
}

/** Options of `python -m unittest` whose value is a separate word. */
const UNITTEST_VALUE_OPTIONS = new Set(["-k", "--durations"]);

/** The module or file names that `python -m unittest <name>...` commands in `text` run, without `discover`. */
export function unittestCommandNames(text: string): string[] {
  const names: string[] = [];
  const lines = text.replace(/\\\r?\n/g, " ").split(/\r?\n/).filter((line) => !/^\s*(?:-\s+)?#/.test(line));
  for (const line of lines) {
    for (const match of line.matchAll(/-m["',\s]+unittest(?=["',\s])([^;&|#>]*)/g)) {
      // `"${TEST_MODULE:-test.test_gpu.main}"`: the default is what runs unless the caller overrides it.
      const words = match[1]!.replace(/\$\{\w+:?-([^{}]*)\}/g, "$1").split(/[\s"',[\]]+/).filter(Boolean);
      if (words.includes("discover")) continue;
      for (let index = 0; index < words.length; index++) {
        const word = words[index]!;
        if (UNITTEST_VALUE_OPTIONS.has(word)) index++;
        else if (/^[A-Za-z_][\w./-]*$/.test(word)) names.push(word);
      }
    }
  }
  return names;
}

/**
 * Test modules a CI script runs by name with `python -m unittest`, whatever the file is called.
 *
 * TritonBench's GPU suite is `test/test_gpu/main.py`, run as `python -m unittest test.test_gpu.main`.
 * pytest's `python_files` doesn't match it, so it was in no plan and nothing said so (#554). pytest collects
 * `unittest.TestCase` classes from any file it is given by name, so the planned command runs it. A name
 * resolves from the root, from the script's directory and from each project root; the trailing class and
 * method of `pkg.module.Class.test_name` are dropped.
 */
export function unittestModules(allFiles: readonly string[], read: (path: string) => string | undefined): string[] {
  const sources = new Set(allFiles.filter(isPythonSource));
  const found = new Set<string>();
  let projectRoots: string[] | undefined;
  for (const file of allFiles) {
    if (!isCommandFile(file)) continue;
    const names = unittestCommandNames(read(file) ?? "");
    if (!names.length) continue;
    const scriptDir = posix.dirname(file) === "." ? "" : posix.dirname(file);
    for (const root of new Set(["", "src", scriptDir, ...(projectRoots ??= pythonProjectRoots(allFiles))])) {
      for (const name of names) {
        if (name.endsWith(".py")) {
          const path = posix.join(root, name);
          if (sources.has(path)) found.add(path);
          continue;
        }
        const parts = name.split(".");
        for (let length = parts.length; length > 0 && length >= parts.length - 2; length--) {
          const path = posix.join(root, `${parts.slice(0, length).join("/")}.py`);
          if (sources.has(path)) { found.add(path); break; }
        }
      }
    }
  }
  return [...found].sort();
}

/** Look for Django startup code without importing or executing the project (#87). */
function djangoEntryPoints(files: readonly string[], read: (path: string) => string | undefined): string[] {
  return files.filter((file) => {
    if (!isPythonSource(file) || !/^(?:manage|asgi|wsgi|conftest|celery|runtests)\.py$/.test(posix.basename(file))) return false;
    const text = read(file) ?? "";
    if (posix.basename(file) === "manage.py" && /^[ \t]*(?:from[ \t]+django\.core\.management[ \t]+import\b|import[ \t]+django\.core\.management\b)/m.test(text)) return true;
    return /^[ \t]*(?:os\.)?environ\.setdefault\(\s*["']DJANGO_SETTINGS_MODULE["']\s*,/m.test(text)
      || /^[ \t]*(?:os\.)?environ\[\s*["']DJANGO_SETTINGS_MODULE["']\s*\]\s*=(?!=)/m.test(text);
  });
}

function pythonReader(repoPath: string) {
  return (path: string) => {
    const full = join(repoPath, path);
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  };
}

function pythonProjectSettings(repoPath: string, files: readonly string[]) {
  const read = pythonReader(repoPath);
  const settings = readPytestSettings(read);
  const fileSet = new Set(files);
  // Even with root pytest settings, a nested project can run pytest-django independently. Check its
  // config for Django without changing how the root suite discovers tests or resolves imports (#460).
  const nested = nestedPytestConfigs(fileSet, read).map((dir) => ({
    dir, settings: readPytestSettings((path) => read(posix.join(dir, path))),
  }));
  const rootPytest = hasPytestConfig("", fileSet, read);
  const projects = rootPytest ? [] : nested;

  // manage.py and active pytest-django configuration identify project roots. A startup file like
  // shop/wsgi.py alone doesn't bound the project: apps can be siblings of shop/ (#87).
  const django = new Map<string, string>();
  if (settings.djangoConfig) django.set("", settings.djangoConfig);
  for (const { dir, settings: own } of nested) {
    if (own.djangoConfig) django.set(dir, posix.join(dir, own.djangoConfig));
  }
  const entries = djangoEntryPoints(files, read);
  for (const file of entries) {
    if (posix.basename(file) === "manage.py") django.set(file === "manage.py" ? "" : posix.dirname(file), file);
  }
  if (!django.has("")) {
    const roots = [...django.keys()];
    const unbounded = entries.find((file) => !roots.some((dir) => file.startsWith(dir + "/")));
    if (unbounded) django.set("", unbounded);
  }
  return { read, settings, projects, django, pytestDirs: rootPytest ? [""] : nested.map(({ dir }) => dir) };
}

export function pythonProjectKind(repoPath: string, files: readonly string[]): "Django" | "pytest" | undefined {
  if (!files.some(isPythonSource)) return undefined;
  const { projects, django } = pythonProjectSettings(repoPath, files);
  if (django.size) return "Django";
  return projects.length || PROJECT_FILES.some((file) => files.includes(file)) ? "pytest" : undefined;
}

/** A dotted label must name the selected module, relative to this manage.py. */
function djangoLabel(root: string, path: string, sources: Set<string>): string | undefined {
  const parts = path.slice(root ? root.length + 1 : 0, -3).split("/");
  if (parts.some((part) => !/^[a-zA-Z_]\w*$/.test(part)) || !parts.at(-1)!.startsWith("test")) return;
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = posix.join(dir, part);
    if (!sources.has(dir + "/__init__.py")) return;
  }
  // A package with the same dotted name shadows the selected .py file.
  if (sources.has(path.slice(0, -3) + "/__init__.py")) return;
  return parts.join(".");
}

/** Keep Django candidates in the graph even if a runner or label cannot be established. */
function djangoTestLabels(
  roots: string[], projects: Map<string, string>, files: string[], parsed: Record<string, PythonFileImports>,
  tests: Set<string>, pytestDirs: string[],
): NonNullable<AdapterContribution["djangoTestLabels"]> {
  const sources = new Set(files);
  const reasons = new Map<string, string>();
  const candidates = new Map<string, string>();
  const owner = (path: string) => roots.find((dir) => !dir || path.startsWith(dir + "/"));
  for (const [root, entry] of projects) {
    const startup = parsed[entry];
    if (pytestDirs.some((dir) => !dir || root.startsWith(dir + "/") || owner(dir + "/") === root)) {
      reasons.set(root, "pytest configuration or dependency in this Django project");
    } else if (posix.basename(entry) !== "manage.py" || !startup?.runner?.management
      || !startup.imports?.some(([module]) => module === "django.core.management")) {
      reasons.set(root, "no conventional manage.py entry point");
    }
  }
  for (const path of files) {
    const root = owner(path);
    // An app can replace Django's test command. The command module itself isn't a test.
    if (path.endsWith("/management/commands/test.py")) {
      tests.delete(path);
      for (const dir of root === undefined ? roots : [root]) reasons.set(dir, `custom Django test command in ${path}`);
      continue;
    }
    if (root === undefined) continue;
    const entry = parsed[path];
    const base = posix.basename(path);
    if (base.startsWith("test") && posix.basename(projects.get(root)!) === "manage.py") tests.add(path);
    if (tests.has(path)) candidates.set(path, root);
    if (reasons.has(root)) continue;
    if (entry?.runner?.customRunner) reasons.set(root, `TEST_RUNNER in ${path}`);
    else if (entry?.runner?.loadTests) reasons.set(root, `load_tests hook in ${path}`);
    else if (base === "conftest.py" || entry?.imports?.some(([name]) => name.split(".")[0] === "pytest")) {
      reasons.set(root, `pytest usage in ${path}`);
    } else if (entry?.error) reasons.set(root, `cannot parse ${path}`);
  }
  const routes: NonNullable<AdapterContribution["djangoTestLabels"]> = {};
  for (const [path, root] of candidates) {
    const reason = reasons.get(root);
    const label = djangoLabel(root, path, sources);
    if (reason) routes[path] = { reason };
    else if (!label) routes[path] = { reason: "no unambiguous importable Django test label" };
    else if (parsed[path]?.runner?.functionTests) routes[path] = { reason: "Django's default runner does not collect standalone test functions" };
    else routes[path] = { cwd: root || ".", label };
  }
  return routes;
}

/**
 * Settings can come from shared modules outside the project, and a test can reach a view by URL through
 * Django's test client without importing it. Withholds labels when shared settings make the runner uncertain,
 * and returns the project files that serve requests: a change reaching one can affect any test client user.
 */
function djangoSharedSettings(
  roots: readonly string[], files: readonly string[], parsed: Record<string, PythonFileImports>,
  edges: readonly { from: string; to: string }[], routes: NonNullable<AdapterContribution["djangoTestLabels"]>,
): string[] {
  const owner = (path: string) => roots.find((dir) => !dir || path.startsWith(dir + "/"));
  const known = new Set(files);
  const targets = new Map<string, string[]>();
  for (const { from, to } of edges) {
    const list = targets.get(from);
    if (list) list.push(to);
    else targets.set(from, [to]);
  }
  // Match by path suffix: a shared module may sit under any import root. The project's own copy wins.
  const locate = (module: string, root: string) => {
    const path = module.replaceAll(".", "/");
    const own = [`${path}.py`, `${path}/__init__.py`].map((file) => posix.join(root, file)).filter((file) => known.has(file));
    return own.length ? own : files.filter((file) => `/${file}`.endsWith(`/${path}.py`) || `/${file}`.endsWith(`/${path}/__init__.py`));
  };
  const moduleName = (file: string) => posix.basename(file) === "__init__.py" ? posix.basename(posix.dirname(file)) : posix.basename(file, ".py");
  const moduleNames = new Set(files.map(moduleName));
  // A template loads a tag library by its file name, and Django imports every app's apps.py at startup, where
  // ready() can connect signal handlers. Neither needs an import in the test (#568).
  const requestFiles = new Set(files.filter((file) => /(?:^|\/)(?:templatetags\/.+|apps)\.py$/.test(file)));
  // Projects can use the same module names. An import that this project satisfies isn't its sibling's.
  const siblings = (to: string, root: string) => {
    const other = owner(to);
    return other !== undefined && other !== root && known.has(posix.join(root, to.slice(other ? other.length + 1 : 0)));
  };
  for (const root of roots) {
    const reached = new Set(files.filter((file) => owner(file) === root));
    let reason: string | undefined;
    const settings = new Set([...reached].filter((file) => /(?:^|\/)settings(?:\/|\.py$)/.test(file)));
    // Nothing in the project has to import the settings module manage.py names (#568).
    const manage = posix.join(root, "manage.py");
    for (const module of parsed[manage]?.runner?.settingsModules ?? []) {
      const found = module === null ? [] : locate(module, root);
      if (!found.length) reason ??= module === null ? `computed DJANGO_SETTINGS_MODULE in ${manage}` : `cannot locate settings module ${module} from ${manage}`;
      for (const file of found) { reached.add(file); settings.add(file); }
    }
    // Follow the settings files' own imports, not the apps and URL configurations they name.
    for (const file of settings) {
      const imported = new Set((parsed[file]?.imports ?? []).flatMap(([module, , names]) => [module.split(".").pop()!, ...names]));
      for (const to of targets.get(file) ?? []) {
        if (known.has(to) && parsed[to]?.definesSettings && imported.has(moduleName(to)) && !siblings(to, root)) settings.add(to);
      }
      for (const name of parsed[file]?.runner?.dottedNames ?? []) {
        // The name is a module, or a class or function in one.
        for (const module of [name, name.slice(0, name.lastIndexOf("."))]) {
          if (moduleNames.has(module.split(".").pop()!)) for (const path of locate(module, root)) requestFiles.add(path);
        }
      }
    }
    // A Set also visits the entries added while iterating.
    for (const file of reached) {
      for (const to of targets.get(file) ?? []) {
        if (known.has(to) && !siblings(to, root)) reached.add(to);
      }
      const { runner, imports, definesSettings } = parsed[file] ?? {};
      if (runner?.customRunner) reason ??= `TEST_RUNNER in ${file}`;
      if (runner?.computedInclude) reason ??= `computed include() in ${file}`;
      if (definesSettings || /(?:^|\/)settings(?:\/|\.py$)/.test(file)) {
        // An installed settings package can set TEST_RUNNER or ROOT_URLCONF where DiffCI can't read it.
        for (const [module, level, names, options] of imports ?? []) {
          if (level || options?.guarded || options?.errorsAbsorbed || !names.includes("*") || /^django(?:\.|$)/.test(module) || locate(module, root).length) continue;
          reason ??= `settings imported from ${module} in ${file}, which is outside the repository`;
        }
      }
      for (const urlconf of runner?.urlconfs ?? []) {
        if (urlconf === null) reason ??= `computed ROOT_URLCONF in ${file}`;
        else if (!locate(urlconf, root).length) reason ??= `cannot locate ROOT_URLCONF ${urlconf} from ${file}`;
        else for (const path of locate(urlconf, root)) requestFiles.add(path);
      }
      for (const module of runner?.requestModules ?? []) for (const path of locate(module, root)) requestFiles.add(path);
    }
    if (!reason) continue;
    for (const [path, route] of Object.entries(routes)) {
      if ("cwd" in route && route.cwd === (root || ".")) routes[path] = { reason };
    }
  }
  return [...requestFiles].sort();
}

/** An installed app owns the conventional directories immediately below it, even when the template
 * name refers to a different app (an override). A nested tests/fixtures/ directory is unrelated. */
function addDjangoAssets(files: readonly string[], apps: readonly DjangoApp[], result: AdapterContribution): void {
  if (!apps.length) return;
  const owners = new Map<string, Set<string>>();
  const blockers = new Map(result.directoryBlockers?.map(({ directory, reason }) => [directory, reason]));
  for (const { directory, owner, project } of apps) {
    if (directory.split("/").some((part) => EXCLUDED_DIRS.has(part) || part.endsWith(".egg-info"))) continue;
    const reason = blockers.get(project);
    for (const name of ["templates", "static", "fixtures"]) {
      const path = directory + "/" + name;
      let sources = owners.get(path);
      if (!sources) owners.set(path, sources = new Set());
      sources.add(owner);
      // A deleted asset has no node at HEAD. Cover its old path even when a nested project installs
      // a shared app at the repository root, without blocking unrelated files in the shared package.
      if (reason && !directory.startsWith(project + "/")) result.directoryBlockers?.push({ directory: path, reason });
    }
  }
  for (const file of files) {
    for (let end = file.lastIndexOf("/"); end > 0; end = file.lastIndexOf("/", end - 1)) {
      const sources = owners.get(file.slice(0, end));
      if (!sources) continue;
      result.assetPaths.push(file);
      for (const from of sources) result.edges.push({ from, to: file, kind: "asset" });
      break;
    }
  }
}

export function analyzePythonRepository(context: AdapterContext, parse: (files: string[], djangoRoots: string[]) => Record<string, PythonFileImports> | string): AdapterContribution {
  const result = contribution(pythonAdapter);
  const { read, settings, projects, django, pytestDirs } = pythonProjectSettings(context.repoPath, context.files);
  if (django.size) result.djangoProjectDirectories = [...django.keys()];
  for (const [directory, file] of django) {
    const message = `Django project detected in ${file} requires full validation`;
    if (directory) (result.directoryBlockers ??= []).push({ directory, reason: message });
    else result.blockers.push(message);
  }
  if (settings.unreadable) { result.blockers.push(`pytest configuration DiffCI cannot read: ${settings.unreadable}`); return result; }
  for (const project of projects) {
    if (project.settings.unreadable) { result.blockers.push(`pytest configuration DiffCI cannot read: ${project.dir}/${project.settings.unreadable}`); return result; }
  }
  const files = context.files.filter(isPythonSource);
  // The first matching directory owns the source, so consider the most deeply nested projects first.
  const djangoRoots = [...django.keys()].sort((a, b) => b.length - a.length);
  const parsed = parse(files, djangoRoots);
  if (typeof parsed === "string") {
    // Only the nested projects need the interpreter; a repository whose root is not a Python project keeps
    // its other changes narrow when none is installed.
    const dirs = new Set([...projects.map(({ dir }) => dir), ...django.keys()]);
    if (dirs.size && !dirs.has("") && !PROJECT_FILES.some((file) => context.files.includes(file))) {
      for (const directory of dirs) (result.directoryBlockers ??= []).push({ directory, reason: parsed });
    } else result.blockers.push(parsed);
    return result;
  }
  const projectOf = (file: string) => projects.filter(({ dir }) => file.startsWith(`${dir}/`)).pop();
  const tests = new Set(files.filter((file) => {
    const project = projectOf(file);
    return project ? isPytestFile(file.slice(project.dir.length + 1), project.settings) : isPytestFile(file, settings);
  }));
  for (const module of unittestModules(context.files, read)) {
    if (tests.has(module)) continue;
    // pytest ignores unittest's load_tests hook, so it would not run the suite such a module builds.
    if (/^def load_tests\b/m.test(read(module) ?? "")) result.blockers.push(`Python unittest module ${module} builds its suite with load_tests, which pytest does not run; full validation required`);
    else tests.add(module);
  }
  const dependencies = declaredPythonDependencies(context.files, read, django.size ? pytestDirs : undefined);
  if (django.size) result.djangoTestLabels = djangoTestLabels(djangoRoots, django, files, parsed, tests, pytestDirs);
  const combined: PytestSettings = projects.length ? {
    ...settings,
    pythonpath: [...settings.pythonpath, ...projects.flatMap(({ dir, settings: own }) => own.pythonpath.map((path) => posix.join(dir, path)))],
    plugins: [...new Set([...(settings.plugins ?? []), ...projects.flatMap(({ settings: own }) => own.plugins ?? [])])],
  } : settings;
  const ignores = rootGitIgnoreMatcher(read);
  const ignoredPaths = new Map<string, boolean>();
  const isIgnored = (path: string) => { let ignored = ignoredPaths.get(path); if (ignored === undefined) ignoredPaths.set(path, ignored = ignores(path)); return ignored; };
  // A nested project's setup.py with a computed import can't be an input (pythonNativeExtensions).
  const nativeBuilds = pythonNativeExtensions(context.files, read).filter(({ setupPy }) => setupPy === "setup.py" || !parsed[setupPy]?.dynamic);
  const nativeModules = new Map<string, string>();
  for (const build of nativeBuilds) for (const module of build.modules) if (!nativeModules.has(module)) nativeModules.set(module, build.node);
  const setuptools = setuptoolsPackages(context.files, read, parsed);
  const graph = resolvePythonGraph(files, parsed, combined, tests, isIgnored, {
    projectRoots: [...pythonProjectRoots(context.files), ...setuptools.roots],
    mappedPackages: setuptools.mappedPackages, dependencies, nativeModules, allFiles: context.files,
  });
  result.sourcePaths.push(...files);
  addDjangoAssets(context.files, graph.djangoApps, result);
  if (result.djangoTestLabels) {
    result.djangoRequestFiles = djangoSharedSettings(djangoRoots, files, parsed, graph.edges, result.djangoTestLabels);
  }
  if (django.size) {
    const projectsByRoot = new Map<string, DjangoSettingsProject>(djangoRoots.map((root) => [root, { root, files: [], readers: [] }]));
    const settingsModules = new Map<string, DjangoSettingsProject>();
    for (const file of files) {
      const reads = parsed[file]?.settingsReads;
      if (!reads && posix.basename(file) !== "settings.py") continue;
      const root = djangoRoots.find((dir) => !dir || file.startsWith(dir + "/"));
      if (root !== undefined && posix.basename(file) === "settings.py") {
        const project = projectsByRoot.get(root)!;
        project.files.push(file);
        settingsModules.set(file, project);
      }
      if (!reads) continue;
      // Include a shared reader in every project that installs its app.
      const owners = new Set(root === undefined ? [] : [root]);
      for (const app of graph.djangoApps) if (file.startsWith(app.directory + "/")) owners.add(app.project);
      // Root-level tests and shared utility modules may serve any nested backend.
      for (const owner of owners.size ? owners : djangoRoots) projectsByRoot.get(owner)!.readers.push({ file, ...reads });
    }
    for (const { from, to } of graph.edges) {
      const project = settingsModules.get(to);
      if (project && parsed[from]?.definesSettings) project.derivedModule ??= from;
    }
    result.djangoSettings = [...projectsByRoot.values()];
  }
  // The build inputs of an imported extension are graph nodes that its node depends on, so a change to
  // one selects the extension's importers (#455). They are modelled only once something imports the
  // extension: otherwise they stay unknown files, as before.
  const modelled = new Set(files);
  for (const build of nativeBuilds) {
    if (!graph.nativeNodes.includes(build.node)) continue;
    for (const input of build.inputs) {
      if (!modelled.has(input)) { modelled.add(input); result.sourcePaths.push(input); }
      if (input !== build.node) result.edges.push({ from: build.node, to: input, kind: "import" });
    }
  }
  result.testFiles.push(...tests);
  for (const test of tests) result.testPackages[test] = ".";
  result.edges.push(...graph.edges.map((edge) => ({ ...edge, kind: "import" as const })));
  result.computedImportPaths = graph.computedImportPaths;
  result.blockers.push(...graph.blockers);
  // Without an edge, a change inside a candidate package cannot reach its importer. Scope the
  // blocker to both ends so unrelated changes can still narrow (#391, #553).
  for (const { importer, reason, packageDirs } of graph.unresolved) {
    const dir = posix.dirname(importer);
    for (const directory of [dir === "." ? "" : dir, ...packageDirs ?? []]) {
      (result.directoryBlockers ??= []).push({ directory, reason });
    }
  }
  if (!files.length) result.blockers.push("Python analysis found no Python files");
  return result;
}

export const pythonAdapter: RepositoryAdapter = {
  id: "python", version: "2", kind: "language",
  detect({ files, repoPath }) {
    if (!files.some(isPythonSource)) return false;
    if (PROJECT_FILES.some((file) => files.includes(file))) return true;
    const read = pythonReader(repoPath);
    return nestedPytestProjects(files, read).length > 0 || djangoEntryPoints(files, read).length > 0;
  },
  analyze(context) {
    const interpreter = pythonInterpreter(context.repoPath);
    const result = analyzePythonRepository(context, (files, djangoRoots) => {
      if (!interpreter) return "Python analysis needs a Python 3 interpreter (python3, python or py -3) on PATH";
      return parsePythonFiles(interpreter, context.repoPath, files, djangoRoots);
    });
    if (interpreter) result.interpreter = interpreter;
    return result;
  },
};
