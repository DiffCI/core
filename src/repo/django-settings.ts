// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import type { GitDeltaAnalysis } from "../git/types.js";
import type { RepositoryProfile } from "./types.js";
import { PYTHON_INTERPRETER_CANDIDATES } from "./adapters/python.js";

// Compare syntax only. No evaluation, imports of project modules or setting values in the output.
// A setting referenced elsewhere in settings.py can feed another setting, so don't isolate it.
const COMPARE = String.raw`
import ast, json, sys

def assignment(stmt):
    if not isinstance(stmt, ast.Assign) or len(stmt.targets) != 1 or not isinstance(stmt.targets[0], ast.Name):
        return
    if not all(isinstance(n, (ast.Constant, ast.Tuple, ast.List, ast.Dict, ast.Set, ast.Load)) for n in ast.walk(stmt.value)):
        return
    name = stmt.targets[0].id
    if name.isupper():
        return name

def assigned(tree):
    return {target.id for stmt in tree.body if isinstance(stmt, ast.Assign)
            for target in stmt.targets if isinstance(target, ast.Name) and target.id.isupper()}

def changed(old, new):
    for tree in (old, new):
        if any(isinstance(n, ast.ImportFrom) and any(a.name == "*" for a in n.names) for n in ast.walk(tree)):
            return "wildcard import in settings"
    if len(old.body) != len(new.body):
        return
    names = set()
    for a, b in zip(old.body, new.body):
        if ast.dump(a) == ast.dump(b):
            continue
        name = assignment(a)
        if not name or name != assignment(b):
            return
        names.add(name)
    for tree in (old, new):
        if sum(isinstance(n, ast.Name) and n.id in names for n in ast.walk(tree)) != len(names):
            return "dependent or reassigned setting"
    return sorted(names)

out = {}
for path, before, after in json.load(sys.stdin):
    try:
        old, new = ast.parse(before), ast.parse(after)
        result = {"assigned": sorted(assigned(old) & assigned(new))}
        change = changed(old, new)
        if change:
            result["reason" if isinstance(change, str) else "changed"] = change
        out[path] = result
    except (SyntaxError, ValueError, RecursionError):
        pass
print(json.dumps(out))
`;

/** Only modified settings.py files need comparison. Missing results retain full validation. */
export function changedPythonSettings(pairs: [string, string, string][]): GitDeltaAnalysis["pythonSettingsChanges"] {
  if (!pairs.length) return undefined;
  const input = JSON.stringify(pairs);
  for (const [executable, ...args] of PYTHON_INTERPRETER_CANDIDATES) {
    const run = spawnSync(executable!, [...args, "-I", "-S", "-X", "utf8", "-c", COMPARE], { input, encoding: "utf8", timeout: 10_000, windowsHide: true });
    if (run.status !== 0) continue;
    try { return JSON.parse(run.stdout); } catch { return undefined; }
  }
  return undefined;
}

// Built-ins can affect Django even when a repository declares them as its own. See
// https://docs.djangoproject.com/en/6.0/ref/settings/ and retain older projects' settings too.
const DJANGO_SETTINGS = new Set(`
ABSOLUTE_URL_OVERRIDES ADMINS ALLOWED_HOSTS APPEND_SLASH ASGI_APPLICATION AUTHENTICATION_BACKENDS
AUTH_PASSWORD_VALIDATORS AUTH_USER_MODEL CACHES CACHE_BACKEND CACHE_MIDDLEWARE_ALIAS
CACHE_MIDDLEWARE_KEY_PREFIX CACHE_MIDDLEWARE_SECONDS CSRF_COOKIE_AGE CSRF_COOKIE_DOMAIN
CSRF_COOKIE_HTTPONLY CSRF_COOKIE_NAME CSRF_COOKIE_PATH CSRF_COOKIE_SAMESITE CSRF_COOKIE_SECURE
CSRF_FAILURE_VIEW CSRF_HEADER_NAME CSRF_TRUSTED_ORIGINS CSRF_USE_SESSIONS DATABASES DATABASE_ROUTERS
DATA_UPLOAD_MAX_MEMORY_SIZE DATA_UPLOAD_MAX_NUMBER_FIELDS DATA_UPLOAD_MAX_NUMBER_FILES DATETIME_FORMAT
DATETIME_INPUT_FORMATS DATE_FORMAT DATE_INPUT_FORMATS DEBUG DEBUG_PROPAGATE_EXCEPTIONS
DECIMAL_SEPARATOR DEFAULT_AUTO_FIELD DEFAULT_CHARSET DEFAULT_CONTENT_TYPE DEFAULT_EXCEPTION_REPORTER
DEFAULT_EXCEPTION_REPORTER_FILTER DEFAULT_FILE_STORAGE DEFAULT_FROM_EMAIL DEFAULT_HASHING_ALGORITHM
DEFAULT_INDEX_TABLESPACE DEFAULT_TABLESPACE DISALLOWED_USER_AGENTS EMAIL_BACKEND EMAIL_FILE_PATH
EMAIL_HOST EMAIL_HOST_PASSWORD EMAIL_HOST_USER EMAIL_PORT EMAIL_SSL_CERTFILE EMAIL_SSL_KEYFILE
EMAIL_SUBJECT_PREFIX EMAIL_TIMEOUT EMAIL_USE_LOCALTIME EMAIL_USE_SSL EMAIL_USE_TLS
FILE_CHARSET FILE_UPLOAD_DIRECTORY_PERMISSIONS FILE_UPLOAD_HANDLERS
FILE_UPLOAD_MAX_MEMORY_SIZE FILE_UPLOAD_PERMISSIONS FILE_UPLOAD_TEMP_DIR FIRST_DAY_OF_WEEK
FIXTURE_DIRS FORCE_SCRIPT_NAME FORMAT_MODULE_PATH FORM_RENDERER IGNORABLE_404_URLS INSTALLED_APPS
INTERNAL_IPS LANGUAGES LANGUAGES_BIDI LANGUAGE_CODE LANGUAGE_COOKIE_AGE
LANGUAGE_COOKIE_DOMAIN LANGUAGE_COOKIE_HTTPONLY LANGUAGE_COOKIE_NAME LANGUAGE_COOKIE_PATH
LANGUAGE_COOKIE_SAMESITE LANGUAGE_COOKIE_SECURE LOCALE_PATHS LOGGING LOGGING_CONFIG LOGIN_REDIRECT_URL
LOGIN_URL LOGOUT_REDIRECT_URL MANAGERS MEDIA_ROOT MEDIA_URL MESSAGE_LEVEL MESSAGE_STORAGE MESSAGE_TAGS
MIDDLEWARE MIDDLEWARE_CLASSES MIGRATION_MODULES MONTH_DAY_FORMAT NUMBER_GROUPING PASSWORD_HASHERS
PASSWORD_RESET_TIMEOUT PASSWORD_RESET_TIMEOUT_DAYS PREPEND_WWW ROOT_URLCONF SECRET_KEY
SECRET_KEY_FALLBACKS SECURE_CONTENT_TYPE_NOSNIFF SECURE_CROSS_ORIGIN_OPENER_POLICY SECURE_CSP
SECURE_CSP_REPORT_ONLY SECURE_HSTS_INCLUDE_SUBDOMAINS SECURE_HSTS_PRELOAD SECURE_HSTS_SECONDS
SECURE_PROXY_SSL_HEADER SECURE_REDIRECT_EXEMPT SECURE_REFERRER_POLICY SECURE_SSL_HOST
SECURE_SSL_REDIRECT SERIALIZATION_MODULES SERVER_EMAIL SESSION_CACHE_ALIAS SESSION_COOKIE_AGE
SESSION_COOKIE_DOMAIN SESSION_COOKIE_HTTPONLY SESSION_COOKIE_NAME SESSION_COOKIE_PATH
SESSION_COOKIE_SAMESITE SESSION_COOKIE_SECURE SESSION_ENGINE SESSION_EXPIRE_AT_BROWSER_CLOSE
SESSION_FILE_PATH SESSION_SAVE_EVERY_REQUEST SESSION_SERIALIZER SETTINGS_MODULE SHORT_DATETIME_FORMAT
SHORT_DATE_FORMAT SIGNING_BACKEND SILENCED_SYSTEM_CHECKS SITE_ID STATICFILES_DIRS STATICFILES_FINDERS
STATICFILES_STORAGE STATIC_ROOT STATIC_URL STORAGES TASKS TEMPLATES TEST_NON_SERIALIZED_APPS
TEST_RUNNER THOUSAND_SEPARATOR TIME_FORMAT TIME_INPUT_FORMATS TIME_ZONE URLIZE_ASSUME_HTTPS USE_I18N
USE_L10N USE_THOUSAND_SEPARATOR USE_TZ USE_X_FORWARDED_HOST USE_X_FORWARDED_PORT WSGI_APPLICATION
X_FRAME_OPTIONS YEAR_MONTH_FORMAT
`.trim().split(/\s+/));

/** A project declaration establishes ownership only. Any uncertain edit keeps all the project's
 * discovered Python tests in the advisory list. Execution always retains the Django blocker. */
export function djangoSettingsImpact(path: string, analysis: GitDeltaAnalysis, profile: RepositoryProfile) {
  if (!path.endsWith(".py")) return;
  const parts = path.split("/");
  const splitPackage = parts.includes("settings");
  if (!splitPackage && parts.at(-1) !== "settings.py") return;
  const owner = (file: string) => profile.djangoSettings?.find(({ root }) => !root || file.startsWith(root + "/"));
  const project = owner(path);
  if (!project) return;
  const reasons: string[] = [];
  const readers: Array<{ file: string; name: string; because: string }> = [];
  const edit = analysis.pythonSettingsChanges?.[path];
  const declarations = profile.diffciConfig?.django?.projectSettings ?? [];
  const claims = declarations.filter((entry) => entry.module === path);
  if (splitPackage) {
    reasons.push("split settings package");
  } else if (project.files.length !== 1 || project.files[0] !== path) {
    reasons.push("cannot identify a unique settings module");
  } else if (edit?.reason) {
    reasons.push(edit.reason);
  } else {
    for (const { module } of declarations) {
      if (!profile.pythonSources?.includes(module)) reasons.push(`declared module ${module} is missing`);
    }
    if (edit) for (const { names } of claims) for (const name of names) {
      if (!edit.assigned.includes(name)) reasons.push(`declared setting ${name} is not assigned at both base and head`);
    }
    if (!edit?.changed?.length) reasons.push("cannot isolate independent literal setting edits");
    if (project.derivedModule) reasons.push(`${project.derivedModule} may derive settings from ${path}`);
    if (project.readers.some((reader) => reader.dynamic)) reasons.push("dynamic settings access");
    for (const name of edit?.changed ?? []) {
      const claim = claims.find((entry) => entry.names.includes(name));
      const matches = project.readers.filter((reader) => reader.names.includes(name));
      if (DJANGO_SETTINGS.has(name)) reasons.push(`${name} is a Django setting that can affect the whole project`);
      else if (!claim) reasons.push(`${name} may be read by an installed package`);
      else if (!matches.length) reasons.push(`${name} has no known reader`);
      else for (const { file } of matches) readers.push({ file, name, because: claim.because });
    }
  }
  const tests = reasons.length ? profile.testFilePaths.filter((test) => {
    if (!test.endsWith(".py")) return false;
    const testProject = owner(test);
    return !testProject || testProject === project;
  }) : [];
  return { reasons, tests, readers: reasons.length ? [] : readers };
}
