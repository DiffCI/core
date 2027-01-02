# DiffCI/core#586: does DiffCI plan the right unit tests in Android builds? Plans only: it runs no test and no Gradle.
# Runs on Kaggle CPU with Internet on, no tokens. It clones DiffCI/core at CORE and, for each public repository in REPOS:
#  audit:   plans an edit of each sampled source, resource, asset and manifest. Every unit test whose imports reach the file,
#           directly or through other files, must be selected. That list comes from imports alone, not from Gradle or DiffCI.
#  removed: plans a deletion beside each sampled source, and an edit of each build file.
#  history: plans the last COMMITS first-parent commits of the repositories whose plans can narrow.
import concurrent.futures as cf, json, os, re, shutil, subprocess, time

CORE = "019efbdb80888129a898535a53d92c5c5b6fde14"; COMMITS = 40; HISTORY = 8
REPOS = ["airbnb/lottie-android", "square/picasso", "android/sunflower", "google/gson"]
H = "/tmp/an"; OUT = "/kaggle/working"
shutil.rmtree(H, ignore_errors=True); os.makedirs(H)
env = {k: v for k, v in os.environ.items() if k not in ("GITHUB_ACTIONS", "KAGGLE_USER_SECRETS_TOKEN")}
env.update(DO_NOT_TRACK="1", CI="1", NO_COLOR="1", PATH=f"{H}/node/bin:" + env["PATH"],
           GIT_AUTHOR_NAME="r", GIT_AUTHOR_EMAIL="r@example.invalid", GIT_COMMITTER_NAME="r", GIT_COMMITTER_EMAIL="r@example.invalid")

def sh(cmd, cwd=H, check=True, quiet=False, timeout=900):
    t = time.time()
    try:
        p = subprocess.run(["bash", "-c", cmd], cwd=cwd, env=env, capture_output=True, text=True, errors="replace", timeout=timeout)
        code, out, err = p.returncode, p.stdout, p.stderr
    except subprocess.TimeoutExpired:
        code, out, err = 124, "", "timeout"
    if not quiet: print(f"[{time.time()-t:.0f}s, exit {code}] {cmd[:140]}", flush=True)
    if check and code: raise SystemExit((out + err)[-3000:])
    return code, out, err

print(os.cpu_count(), "CPUs", flush=True)
sh("curl -fsSL https://nodejs.org/dist/v24.13.0/node-v24.13.0-linux-x64.tar.xz | tar xJ && mv node-v24.13.0-linux-x64 node")
sh(f"git clone -q https://github.com/DiffCI/core.git core && cd core && git checkout -q {CORE} && npm ci --ignore-scripts --no-audit --no-fund")
# stdin: {repo, base, cases: [{id, head} | {id, path}]}; a `path` case plans an edit of that file without one being made.
open(f"{H}/core/zz-plan.ts", "w").write('''
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { analyzeGitDelta, computeAnalysis } from "./src/git/git-diff.js";
import { repositoryFileReader } from "./src/repo/file-references.js";
import { buildDependencyGraph } from "./src/repo/graph.js";
import { ImpactAnalyzer } from "./src/repo/impact.js";
import { createTaskRegistry } from "./src/planner/task-registry.js";
import { DefaultCIPlanner } from "./src/planner/planner.js";
import { commandSpecToString } from "./src/planner/test-command.js";
const input = JSON.parse(readFileSync(0, "utf8"));
const repoPath = input.repo;
const git = (...a: string[]) => execFileSync("git", ["-C", repoPath, ...a], { encoding: "utf8", maxBuffer: 1 << 28 }).trim();
const files = git("ls-files").split("\\n");
const t = Date.now();
const graph = await buildDependencyGraph({ repoPath, excludeDirs: ["node_modules", ".git"] });
const graphMs = Date.now() - t;
const out: object[] = [];
for (const c of input.cases) {
  let delta: any;
  if (c.head) { const d = await analyzeGitDelta({ repoPath, baseSha: c.base, headSha: c.head }); if (!d.success) { out.push({ id: c.id, error: "delta" }); continue; } delta = d; }
  else { const f = [{ path: c.path, changeType: c.change ?? "modified" }]; delta = { delta: { baseSha: "b", headSha: "h", files: f, directories: [], summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 }, analysis: computeAnalysis(f as never) } }; }
  const impact = new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: new Set(delta.inventory?.files ?? files), readRepositoryFile: repositoryFileReader(repoPath) } as never);
  const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: delta.delta, impact, profile: graph.profile });
  out.push({ id: c.id, mode: plan.mode, changed: delta.delta.files.map((f: any) => f.path), tests: impact.affectedTests.map((x) => x.path).sort(), reasons: impact.fallbackReasons, outside: (impact.testsOutsideFullSuite ?? []).map((x) => x.path).sort(), commands: plan.commandSpecs.map(commandSpecToString) });
}
console.log("PLAN" + JSON.stringify({ graphMs, tests: graph.profile.testFilePaths, confidence: graph.confidence, unresolved: graph.unresolved.slice(0, 20), unresolvedCount: graph.unresolved.length, blockers: graph.profile.adapterBlockers ?? [], device: graph.profile.instrumentedTests ?? [], tasks: graph.profile.gradleTestTasks ?? {}, adapters: (graph.profile.adapters ?? []).map((a) => a.id), cases: out }));
''')

def plan(repo, cases):
    p = subprocess.run(["npx", "tsx", "zz-plan.ts"], cwd=f"{H}/core", env=env, input=json.dumps({"repo": repo, "cases": cases}), capture_output=True, text=True, timeout=1500)
    line = [x for x in p.stdout.split("\n") if x.startswith("PLAN")]
    if not line: print("PLAN FAILED", (p.stdout + p.stderr)[-1500:], flush=True); return None
    return json.loads(line[0][4:])


def result(**row): print("RESULT", json.dumps(row), flush=True)

JVM = re.compile(r"\.(?:java|kt)$")
UNIT = re.compile(r"(?:^|/)src/test[A-Z]?\w*/(?:java|kotlin)/")
DEVICE = re.compile(r"(?:^|/)src/androidTest\w*/")
RES = re.compile(r"(?:^|/)src/\w+/(?:(?:res|assets)/|AndroidManifest\.xml$)")

BUILD = re.compile(r"(?:^|/)(?:[^/]+\.gradle(?:\.kts)?|gradle\.properties|[^/]+\.versions\.toml|gradle-wrapper\.properties|pom\.xml)$")
MAVEN_TEST = re.compile(r"/(?:(?:Test|IT)[^/]*|[^/]*(?:Test|Tests|TestCase|IT|ITCase))\.java$")
def truth(d, tracked):
    """Unit tests by every file their imports reach, directly or through other files. Uses no Gradle file and nothing from DiffCI."""
    declared, packages, text = {}, {}, {}
    for p in tracked:
        if not JVM.search(p): continue
        try: s = open(f"{d}/{p}", encoding="utf8", errors="replace").read()
        except OSError: continue
        s = re.sub(r"/\*.*?\*/", " ", s, flags=re.S); text[p] = s
        m = re.search(r"^\s*package\s+([\w.]+)", s, re.M); pkg = m[1] if m else ""
        packages.setdefault(pkg, set()).add(p)
        names = set(re.findall(r"^(?:[\w@()\"., ]*\s)?(?:class|interface|object|enum|record|@interface)\s+(\w+)", s, re.M)) | {os.path.basename(p).rsplit(".", 1)[0]}
        if p.endswith(".kt"): names |= set(re.findall(r"^(?:[\w@() ]*\s)?(?:fun|val|var|typealias)\s+(?:<[^>]*>\s*)?(?:[\w<>?, ]+\.)?(\w+)", s, re.M))
        for n in names: declared.setdefault(f"{pkg}.{n}", set()).add(p)
    edges = {}
    for p, s in text.items():
        to = set()
        for imp in re.findall(r"^\s*import\s+(?:static\s+)?([\w.]+)", s, re.M):
            parts = imp.split(".")
            for n in range(len(parts), 1, -1):
                hit = declared.get(".".join(parts[:n]))
                # Gradle never compiles `src/androidTest` into anything but the device tests.
                if hit: to |= {h for h in hit if DEVICE.search(p) or not DEVICE.search(h)}; break
        edges[p] = to - {p}
    reach = {}
    # Maven runs only classes with these names (Surefire and Failsafe defaults); Gradle looks inside every class.
    maven = "pom.xml" in tracked
    for t in (p for p in text if UNIT.search(p) and (not maven or MAVEN_TEST.search(p))):
        seen, todo = {t}, [t]
        while todo:
            for n in edges.get(todo.pop(), ()):
                # A name declared twice (one file per variant) is ambiguous; both files are followed.
                if n not in seen: seen.add(n); todo.append(n)
        for f in seen: reach.setdefault(f, set()).add(t)
    return reach

def one(name):
    d = f"{H}/{name.replace('/', '-')}"
    code, _, err = sh(f"git clone -q --depth 400 --single-branch https://github.com/{name} {d}", check=False, quiet=True)
    if code: return name, d, None, err[-200:]
    sha = sh("git rev-parse HEAD", d, quiet=True)[1].strip()
    tracked = sh("git -c core.quotepath=off ls-files", d, quiet=True)[1].strip().split("\n")
    jvm = [p for p in tracked if JVM.search(p)]; res = [p for p in tracked if RES.search(p)]
    step = max(1, len(jvm) // 200); rstep = max(1, len(res) // 50)
    try: got = plan(d, [{"id": p, "path": p} for p in jvm[::step] + res[::rstep]]
                       + [{"id": "deleted " + p, "path": p.rsplit("/", 1)[0] + "/DiffciGone." + p.rsplit(".", 1)[1], "change": "deleted"} for p in jvm[::step]]
                       + [{"id": "build " + p, "path": p} for p in tracked if BUILD.search(p)])
    except Exception as e: return name, d, None, str(e)[-200:]
    return name, d, dict(sha=sha, tracked=tracked, got=got), None

open_repos = []
with cf.ThreadPoolExecutor(4) as ex:
    for name, d, r, err in ex.map(one, REPOS):
        if not r or not r["got"]: result(part="audit", repo=name, error=err or "plan failed"); continue
        g = r["got"]; reach = truth(d, r["tracked"]); cases = [c for c in g["cases"] if " " not in c["id"]]; sel = [c for c in cases if c["mode"] == "SELECTIVE"]
        missed, pairs = {}, 0
        for c in sel:
            expect = reach.get(c["id"], set()); pairs += len(expect)
            gone = expect - set(c["tests"])
            if gone: missed[c["id"]] = sorted(gone)[:4]
        # A file deleted beside `p` must select at least what editing `p` does; a build file must run everything.
        edited = {c["id"]: c for c in cases}; gone = [c for c in g["cases"] if c["id"].startswith("deleted ")]; built = [c for c in g["cases"] if c["id"].startswith("build ")]
        short = [c["id"] for c in gone if c["mode"] == "SELECTIVE" and not (edited[c["id"][8:]]["mode"] == "SELECTIVE" and set(edited[c["id"][8:]]["tests"]) <= set(c["tests"]))]
        result(part="removed", repo=name, deletions=len(gone), selective=sum(c["mode"] == "SELECTIVE" for c in gone), short=len(short), short_sample=short[:4], build_files=len(built), build_selective=[c["id"] for c in built if c["mode"] == "SELECTIVE"][:5])
        reasons = {}
        for c in cases:
            for x in c["reasons"]: k = re.sub(r"(Unknown changed file: ).*", r"\1*", x)[:170]; reasons[k] = reasons.get(k, 0) + 1
        unit = [t for t in g["tests"] if t not in set(g["device"])]
        result(part="audit", repo=name, sha=r["sha"][:10], adapters=g["adapters"], unit=len(unit), device=len(g["device"]), device_as_unit=[t for t in unit if DEVICE.search(t)][:3],
               unit_dirs_not_listed=len([p for p in r["tracked"] if JVM.search(p) and UNIT.search(p) and p not in set(unit)]), edits=len(cases), selective=len(sel), res_edits=sum(bool(RES.search(c["id"])) for c in cases), res_selective=sum(bool(RES.search(c["id"])) for c in sel),
               mean_share=round(sum(len(c["tests"]) for c in sel) / max(1, len(sel) * len(unit)), 3) if unit else None, pairs=pairs, missed=len(missed), missed_sample=missed,
               tasks=dict(list(g["tasks"].items())[:3]), graph_ms=g["graphMs"], reasons=dict(sorted(reasons.items(), key=lambda x: -x[1])[:8]))
        if sel and unit: open_repos.append((name, d))

def history(item):
    name, d = item; rows = []
    for h in sh(f"git log --first-parent --format=%H -n{COMMITS}", d, quiet=True)[1].split():
        b = sh(f"git rev-parse {h}^1", d, check=False, quiet=True)[1].strip()
        sh(f"git checkout -qf {h} && git clean -qfd", d, quiet=True)
        try: p = plan(d, [{"id": h[:10], "base": b, "head": h}])
        except Exception as e: p = None
        if not p or p["cases"][0].get("error"): rows.append(dict(commit=h[:10], error=True)); continue
        c = p["cases"][0]; device = set(p["device"])
        rows.append(dict(commit=h[:10], mode=c["mode"], files=len(c["changed"]), changed=c["changed"][:4], selected=len(c["tests"]), total=len([t for t in p["tests"] if t not in device]), device=len(c["outside"]), reasons=c["reasons"][:2], command=(c["commands"] or [""])[0][:200]))
    return name, rows

print(len(open_repos), "repositories with narrowed edits:", [n for n, _ in open_repos], flush=True)
with cf.ThreadPoolExecutor(4) as ex:
    for name, rows in ex.map(history, open_repos[:HISTORY]):
        for row in rows: result(part="history", repo=name, **row)
print("ALL DONE", flush=True)
