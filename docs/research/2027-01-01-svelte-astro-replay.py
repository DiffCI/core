# DiffCI/core#585: does DiffCI select the right tests in Svelte, SvelteKit, Astro and MDX projects?
# Runs on Kaggle CPU with Internet on, no tokens. build_component_faults.py wraps this file in a notebook.
# It clones DiffCI/core at CORE and, for each public repository in REPOS:
#  1. plans the last PLANS commits that touch the source, each from a clean checkout with nothing installed;
#  2. installs at a pinned commit, puts one small bug at a time into FAULTS source files (half of them in components),
#     runs every Vitest test, commits the bug and plans it. A test file that fails and was not selected is a miss,
#     unless it also fails without the bug or passes again with it.
import json, os, subprocess, sys, threading, time
from concurrent.futures import ThreadPoolExecutor

CORE = "357cacedb8f7037aab28c09de3a44c8fad84e1ff"
PLANS, FAULTS, MINUTES, SEED = 20, 40, 75, 585
REPOS = [{'id': 'plandev', 'repo': 'NASA-AMMOS/plandev-ui', 'sha': '0e9830d833cdbbf5af80c7e99d443aac3ec38e8c', 'source': 'src', 'tests': '^src/.*\\.test\\.ts$', 'node': 'v22.23.2', 'install': 'npm ci --ignore-scripts --no-audit --no-fund --legacy-peer-deps && npx svelte-kit sync', 'args': '--minWorkers=2 --maxWorkers=2 --testTimeout=30000', 'files': '^src/.*\\.(svelte|ts)$'}, {'id': 'picsure', 'repo': 'hms-dbmi/PIC-SURE-Frontend', 'sha': '78a1f47b234babc2765bceac524c46601b33a43a', 'source': 'src', 'tests': '^(src|tests/support)/.*\\.test\\.ts$', 'node': 'v24.11.1', 'tools': 'pnpm@11', 'install': 'pnpm install --frozen-lockfile --ignore-scripts && pnpm exec svelte-kit sync', 'args': '--maxWorkers=2 --testTimeout=30000', 'files': '^src/.*\\.(svelte|ts)$'}, {'id': 'zfl', 'repo': 'digitalservicebund/zfl-website', 'sha': '9cb3b2d8948a9a2d75d61a4c1eb55de8da9335e2', 'source': 'src', 'tests': '^src/(?!.*\\.browser\\.test).*\\.test\\.ts$', 'node': 'v26.15.1', 'tools': 'pnpm@12.31.0', 'install': 'pnpm install --frozen-lockfile --ignore-scripts && pnpm exec astro sync', 'args': '--maxWorkers=2 --testTimeout=30000', 'files': '^src/.*\\.(astro|svelte|ts)$'}]
ROOT = "/tmp/cf"
OUT = "/kaggle/working"
os.makedirs(ROOT, exist_ok=True)
env = {**os.environ, "DO_NOT_TRACK": "1", "ASTRO_TELEMETRY_DISABLED": "1", "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD": "1", "NO_COLOR": "1", "HUSKY": "0", "LEFTHOOK": "0"}
for k in ("CI", "GITHUB_ACTIONS", "KAGGLE_USER_SECRETS_TOKEN"):
    env.pop(k, None)
lock = threading.Lock()


def say(*a):
    with lock:
        print(time.strftime("%H:%M:%S"), *a, flush=True)


def sh(cmd, cwd=ROOT, timeout=1800, path=None, check=True):
    e = {**env, "PATH": f"{path}:{env['PATH']}"} if path else env
    r = subprocess.run(cmd, cwd=cwd, env=e, shell=True, capture_output=True, text=True, timeout=timeout)
    if check and r.returncode:
        raise RuntimeError(f"{cmd[:120]} exit {r.returncode}: {(r.stdout + r.stderr)[-1800:]}")
    return r


def node(version, tools):
    d = f"{ROOT}/node-{version}"
    if not os.path.exists(f"{d}/bin/node"):
        os.makedirs(d, exist_ok=True)
        sh(f"curl -fsSL https://nodejs.org/dist/{version}/node-{version}-linux-x64.tar.gz | tar -xz -C {d} --strip-components=1")
    p = f"{d}/bin"
    if tools:
        t = f"{ROOT}/tools-{version}-{tools.replace('@', '-')}"
        sh(f"npm install -g --prefix {t} {tools}", path=p)
        p = f"{t}/bin:{p}"
    return p


PLAN = '''import { analyzeCheckout } from "./src/analyze.js";
const [repoPath, base, head] = process.argv.slice(2);
const t0 = Date.now();
try {
  const { plan, impact } = await analyzeCheckout({ repoPath, base, head });
  console.log("PLAN " + JSON.stringify({ mode: plan.mode, tests: [...plan.selectedTests].sort(), reasons: plan.fallbackReasons,
    unresolved: [...new Set(JSON.stringify(impact).match(/References to [^"]* could not be resolved: [^"]*/g) ?? [])].slice(0, 3).map((text) => text.slice(0, 500)), ms: Date.now() - t0 }));
} catch (error) { console.log("PLAN " + JSON.stringify({ mode: "ERROR", tests: [], reasons: [String(error).slice(0, 600)], ms: Date.now() - t0 })); }
'''

FAULT_JS = r'''// usage: node faults.cjs <typescript> <seed> <count> <file regex>: prints one planned bug per line, half in components.
const fs = require("fs"), { createHash } = require("crypto"), { execFileSync } = require("child_process");
const [, , tsPath, seed, count, pattern] = process.argv, ts = require(tsPath), K = ts.SyntaxKind;
const chance = (name) => createHash("sha256").update(`${seed}\0${name}`).digest().readUInt32BE(0) / 2 ** 32;
/** The code ranges of a file: all of it, or a component's scripts. Written without DiffCI's own reader, to check it. */
function ranges(path, text) {
  if (!/\.(svelte|astro)$/.test(path)) return [[0, text.length]];
  const found = [];
  const front = path.endsWith(".astro") && /^\s*---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (front) { const at = front[0].indexOf(front[1]); found.push([at, at + front[1].length]); }
  for (const m of text.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) { const at = m.index + m[0].indexOf(">") + 1; found.push([at, at + m[1].length]); }
  return found;
}
const swap = { [K.EqualsEqualsEqualsToken]: "!==", [K.ExclamationEqualsEqualsToken]: "===", [K.AmpersandAmpersandToken]: "||", [K.BarBarToken]: "&&", [K.LessThanToken]: ">=", [K.GreaterThanToken]: "<=", [K.MinusToken]: "+" };
function sites(path, text) {
  const all = [];
  for (const [from, to] of ranges(path, text)) {
    const source = ts.createSourceFile("x.ts", text.slice(from, to), ts.ScriptTarget.Latest, true);
    const add = (kind, n, r) => all.push([kind, from + n.getStart(source), from + n.end, r]);
    const visit = (n) => {
      if (ts.isTypeNode(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isImportDeclaration(n) || n.modifiers?.some((m) => m.kind === K.DeclareKeyword)) return;
      if (ts.isIfStatement(n)) add("negate-condition", n.expression, `!(${n.expression.getText(source)})`);
      if (ts.isConditionalExpression(n)) add("negate-condition", n.condition, `!(${n.condition.getText(source)})`);
      if (ts.isBinaryExpression(n) && swap[n.operatorToken.kind]) add("swap-operator", n.operatorToken, swap[n.operatorToken.kind]);
      if (ts.isReturnStatement(n) && n.expression) add("return-undefined", n.expression, "undefined");
      if (ts.isStringLiteral(n) && n.text.length > 2 && !ts.isPropertyAssignment(n.parent)) add("change-string", n, JSON.stringify(n.text + "-fault"));
      if (n.kind === K.TrueKeyword) add("flip-boolean", n, "false");
      if (n.kind === K.FalseKeyword) add("flip-boolean", n, "true");
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  return all;
}
const include = new RegExp(pattern);
const files = execFileSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\n")
  .filter((f) => include.test(f) && !/\.d\.ts$|__tests__|(^|\/)tests?\/|\.(test|spec)\.|\/(mocks?|fixtures|stories)\//.test(f)).sort((a, b) => chance(a) - chance(b));
const pick = (list, n) => {
  const out = [];
  for (const path of list) {
    if (out.length >= n) break;
    const text = fs.readFileSync(path, "utf8"), all = sites(path, text);
    if (!all.length) continue;
    const kinds = [...new Set(all.map((s) => s[0]))].sort(), kind = kinds[Math.floor(chance(`${path} kind`) * kinds.length)];
    const same = all.filter((s) => s[0] === kind), [, start, end, replacement] = same[Math.floor(chance(`${path} place`) * same.length)];
    out.push({ path, line: text.slice(0, start).split("\n").length, kind, start, end, replacement, before: text.slice(start, end).slice(0, 100) });
  }
  return out;
};
const isComponent = (f) => /\.(svelte|astro)$/.test(f), half = Math.ceil(count / 2);
const components = pick(files.filter(isComponent), half), code = pick(files.filter((f) => !isComponent(f)), count - half);
for (let i = 0; i < half; i++) for (const f of [components[i], code[i]]) if (f) console.log(JSON.stringify(f));
'''

core_path = node("v24.11.1", "")
sh(f"git clone -q --filter=blob:none --no-checkout https://github.com/DiffCI/core.git {ROOT}/core && cd {ROOT}/core && git checkout -q {CORE}")
sh("npm ci --ignore-scripts --no-audit --no-fund", cwd=f"{ROOT}/core", path=core_path)
open(f"{ROOT}/core/replay-plan.ts", "w").write(PLAN)
open(f"{ROOT}/faults.cjs", "w").write(FAULT_JS)
say("core", CORE[:12], os.cpu_count(), "CPUs")


def plan(repo_dir, base, head):
    r = sh(f"npx tsx replay-plan.ts {repo_dir} {base} {head}", cwd=f"{ROOT}/core", path=core_path, check=False, timeout=600)
    line = next((l for l in r.stdout.splitlines() if l.startswith("PLAN ")), None)
    return json.loads(line[5:]) if line else {"mode": "ERROR", "tests": [], "reasons": [(r.stdout + r.stderr)[-600:]], "ms": 0}


def plans(repo):
    name, d = repo["repo"], f"{ROOT}/{repo['id']}"
    sh(f"git clone -q --filter=blob:none --no-checkout https://github.com/{name}.git {d}")
    log = sh(f"git log --first-parent --format=%H -n {PLANS} {repo['sha']} -- {repo['source']}", cwd=d).stdout.split()
    rows = []
    for sha in log:
        sh(f"git checkout -q -f {sha} && git clean -fdxq", cwd=d)
        base = sh(f"git rev-parse {sha}^", cwd=d).stdout.strip()
        changed = sh(f"git diff --name-only {base} {sha}", cwd=d).stdout.split("\n")[:-1]
        tests = [f for f in sh("git ls-files", cwd=d).stdout.splitlines() if __import__("re").search(repo["tests"], f)]
        p = plan(d, base, sha)
        mine = [t for t in p["tests"] if t in set(tests)]
        row = {"repo": name, "sha": sha, "mode": p["mode"], "selected": len(mine), "total": len(tests), "changed": len(changed),
               "components_changed": sum(f.endswith((".svelte", ".astro", ".mdx")) for f in changed), "reasons": p["reasons"][:4], "unresolved": p.get("unresolved", []), "ms": p["ms"]}
        rows.append(row)
        say("PLAN", json.dumps(row))
    return rows


def vitest(repo, d, path, name, files=()):
    report = f"{ROOT}/{repo['id']}-{name}.json"
    if os.path.exists(report):
        os.remove(report)
    t0 = time.time()
    r = sh(f"CI=1 timeout -k 10 600 node node_modules/vitest/vitest.mjs run {repo.get('args', '')} {' '.join(files)} --reporter=json --outputFile={report}", cwd=d, path=path, check=False, timeout=700)
    try:
        rows = [(os.path.relpath(t["name"], os.path.realpath(d)), t["status"]) for t in json.load(open(report))["testResults"]]
    except Exception:
        rows = None
    return {"ran": rows and sorted({x[0] for x in rows}), "failed": sorted({x[0] for x in rows or [] if x[1] == "failed"}), "exit": r.returncode, "s": round(time.time() - t0), "tail": (r.stdout + r.stderr)[-1500:]}


def faults(repo):
    d = f"{ROOT}/{repo['id']}"
    path = node(repo["node"], repo.get("tools", ""))
    sh(f"git checkout -q -f {repo['sha']} && git clean -fdxq", cwd=d)
    sh(repo["install"], cwd=d, path=path)
    git = "git -c user.name=replay -c user.email=replay@example.com -c core.hooksPath=/dev/null"
    clean = vitest(repo, d, path, "clean")
    say("CLEAN", repo["repo"], "files", clean["ran"] and len(clean["ran"]), "failed", clean["failed"][:10], "seconds", clean["s"])
    if not clean["ran"]:
        raise RuntimeError("the clean run wrote no report: " + clean["tail"])
    known, rows, stop = set(clean["failed"]), [], time.time() + MINUTES * 60
    dirty = sh("git status --porcelain", cwd=d).stdout
    if dirty.strip():
        say("NOTE", repo["repo"], "the install or the tests changed the checkout:", dirty[:300])
        sh(f"{git} add -A && {git} commit -qm setup", cwd=d)
    base = sh("git rev-parse HEAD", cwd=d).stdout.strip()
    todo = [json.loads(l) for l in sh(f"node {ROOT}/faults.cjs {ROOT}/core/node_modules/typescript {SEED} {FAULTS} '{repo['files']}'", cwd=d, path=path).stdout.splitlines()]
    for f in todo:
        if time.time() > stop:
            say("TIME", repo["repo"], "stopped after", len(rows), "of", len(todo))
            break
        file = f"{d}/{f['path']}"
        text = open(file, encoding="utf-8", newline="").read()
        raw = text.encode("utf-16-le")  # JavaScript offsets are UTF-16 units
        open(file, "w", encoding="utf-8", newline="").write((raw[:2 * f["start"]] + f["replacement"].encode("utf-16-le") + raw[2 * f["end"]:]).decode("utf-16-le"))
        full = vitest(repo, d, path, "full")
        row = {"repo": repo["repo"], "path": f["path"], "line": f["line"], "kind": f["kind"], "before": f["before"]}
        failed = [t for t in full["failed"] if t not in known]
        if full["ran"] is None:
            row["outcome"] = "no-report"
        elif not failed:
            row["outcome"] = "no-test-fails"
        else:
            sh(f"git checkout -q -- . 2>/dev/null; true", cwd=d)
            open(file, "w", encoding="utf-8", newline="").write((raw[:2 * f["start"]] + f["replacement"].encode("utf-16-le") + raw[2 * f["end"]:]).decode("utf-16-le"))
            sh(f"{git} add -A && {git} commit -qm fault", cwd=d)
            p = plan(d, base, "HEAD")
            row.update(mode=p["mode"], selected=len([t for t in p["tests"] if t in set(full["ran"])]), total=len(full["ran"]), failed=len(failed), reasons=p["reasons"][:3])
            left = [t for t in failed if p["mode"] == "SELECTIVE" and t not in set(p["tests"])]
            if p["mode"] not in ("SELECTIVE", "FULL"):
                row["outcome"] = "plan-" + p["mode"].lower()
            elif left:
                again = vitest(repo, d, path, "again", left)
                sh(f"git reset -q --hard {base}", cwd=d)
                without = vitest(repo, d, path, "without", left)
                row["missed"] = [t for t in left if t in again["failed"] and t not in without["failed"]]
                row["unselected"] = left
                row["outcome"] = "MISSED" if row["missed"] else "flaky-unselected"
            else:
                row["outcome"] = "caught" if p["mode"] == "SELECTIVE" else "full-run"
        sh(f"git reset -q --hard {base}", cwd=d)
        rows.append(row)
        say("FAULT", json.dumps(row))
    return {"repo": repo["repo"], "sha": repo["sha"], "clean": {"files": len(clean["ran"]), "failed": clean["failed"], "seconds": clean["s"]}, "planned": len(todo), "faults": rows}


def one(job):
    fn, repo = job
    try:
        return fn(repo)
    except Exception as e:
        say("ERROR", repo["repo"], fn.__name__, str(e)[-2500:])
        return {"repo": repo["repo"], "error": str(e)[-2500:]}


result = {"core": CORE, "seed": SEED}
with ThreadPoolExecutor(len(REPOS)) as ex:
    result["plans"] = list(ex.map(one, [(plans, r) for r in REPOS]))
    json.dump(result, open(f"{OUT}/result.json", "w"))
    for rows in result["plans"]:
        if isinstance(rows, list) and rows:
            sel = [r for r in rows if r["mode"] == "SELECTIVE"]
            say("SUMMARY plans", rows[0]["repo"], f"{len(sel)}/{len(rows)} narrowed,", sum(r["selected"] for r in rows), "of", sum(r["total"] for r in rows), "test files")
    result["faults"] = list(ex.map(one, [(faults, r) for r in REPOS])) if FAULTS else []
json.dump(result, open(f"{OUT}/result.json", "w"))
for r in result["faults"]:
    if "faults" in r:
        count = {}
        for f in r["faults"]:
            count[f["outcome"]] = count.get(f["outcome"], 0) + 1
        say("SUMMARY faults", r["repo"], json.dumps(count))
say("FINISHED")
