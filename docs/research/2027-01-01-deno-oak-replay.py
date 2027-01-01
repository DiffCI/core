# SPDX-License-Identifier: MIT
# DiffCI core#589 (Deno projects) on public Deno repositories, with Core built here at CORE.
#  A. the latest oak commits: plan each one, run the selected command and the repository's own test task.
#  B. the graph against Deno's own (`deno info --json`): a test that loads a file must be selected when it changes.
#  C. a fault in every oak module some test loads: every failing test file must be selected, and the command must fail.
# Import into a private Kaggle notebook (Internet on, no accelerator), Save & Run All. Uses no tokens or keys.
import concurrent.futures as cf, json, os, re, shutil, subprocess, time

CORE = "a7844d820029915f62f5d6a38b4263ef9805c15e"; DENO = "v2.6.0"; COMMITS = 40; RUN = 12
AUDIT = ["oakserver/oak", "denoland/deno-gfm", "denoland/deployctl", "denoland/fresh"]
H = "/tmp/dn"; OUT = "/kaggle/working"
shutil.rmtree(H, ignore_errors=True); os.makedirs(H)
env = {k: v for k, v in os.environ.items() if k not in ("GITHUB_ACTIONS", "KAGGLE_USER_SECRETS_TOKEN")}
env.update(DO_NOT_TRACK="1", CI="1", NO_COLOR="1", DENO_DIR=f"{H}/deno_dir", DENO_NO_UPDATE_CHECK="1", PATH=f"{H}/node/bin:{H}/deno:" + env["PATH"],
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
code, tag, _ = sh("curl -fsSL https://dl.deno.land/release-latest.txt", check=False); tag = tag.strip() or DENO
sh(f"mkdir deno && curl -fsSL https://github.com/denoland/deno/releases/download/{tag}/deno-x86_64-unknown-linux-gnu.zip -o d.zip && python3 -m zipfile -e d.zip deno && chmod +x deno/deno && deno --version")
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
  else { const f = [{ path: c.path, changeType: "modified" }]; delta = { delta: { baseSha: "b", headSha: "h", files: f, directories: [], summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 }, analysis: computeAnalysis(f as never) } }; }
  const impact = new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files ?? files, readRepositoryFile: repositoryFileReader(repoPath) } as never);
  const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: delta.delta, impact, profile: graph.profile });
  out.push({ id: c.id, mode: plan.mode, changed: delta.delta.files.map((f: any) => f.path), tests: impact.affectedTests.map((x) => x.path).sort(), reasons: impact.fallbackReasons, commands: plan.commandSpecs.map(commandSpecToString) });
}
console.log("PLAN" + JSON.stringify({ graphMs, tests: graph.profile.testFilePaths, confidence: graph.confidence, unresolved: graph.unresolved.slice(0, 20), unresolvedCount: graph.unresolved.length, blockers: graph.profile.adapterBlockers ?? [], project: (graph.profile as any).denoProject ?? null, cases: out }));
''')

def plan(repo, cases):
    p = subprocess.run(["npx", "tsx", "zz-plan.ts"], cwd=f"{H}/core", env=env, input=json.dumps({"repo": repo, "cases": cases}), capture_output=True, text=True, timeout=900)
    line = [x for x in p.stdout.split("\n") if x.startswith("PLAN")]
    if not line: print("PLAN FAILED", (p.stdout + p.stderr)[-1500:], flush=True); return None
    return json.loads(line[0][4:])

def failing(text):
    """Test files `deno test` reports as failed, or None when the run never got to the tests (a type error)."""
    found = {re.sub(r"^\./", "", m) for m in re.findall(r"^(\./\S.*?) \(uncaught error\)", text, re.M)}
    found |= {re.sub(r"^\./", "", m) for m in re.findall(r" => (\./\S.*?):\d+:\d+", text)}
    return sorted(found)

def clone(name):
    d = f"{H}/{name.split('/')[1]}"
    sh(f"git clone -q https://github.com/{name} {d}")
    return d

def result(**row): print("RESULT", json.dumps(row), flush=True)

repos = {name: clone(name) for name in AUDIT}
SCRIPT = re.compile(r"\.(?:[cm]?[jt]s|[jt]sx)$")

# --- B. graph audit ---
for name, d in repos.items():
    sha = sh("git rev-parse HEAD", d, quiet=True)[1].strip()
    tracked = sh("git ls-files", d, quiet=True)[1].split("\n")
    first = plan(d, [{"id": p, "path": p} for p in tracked if SCRIPT.search(p)])
    if not first: continue
    def info(test):
        code, out, err = sh(f"deno info --json './{test}'", d, check=False, quiet=True, timeout=300)
        try: mods = json.loads(out)["modules"]
        except Exception: return test, None, err[-200:]
        root = "file://" + d + "/"
        errors = [m["specifier"].replace(root, "") + ": " + str(m["error"])[:120] for m in mods if m.get("error")]
        return test, sorted({m["specifier"][len(root):] for m in mods if m["specifier"].startswith(root)}), errors[:3]
    with cf.ThreadPoolExecutor(4) as ex: infos = list(ex.map(info, first["tests"]))
    truth = {}
    for test, mods, _ in infos:
        for m in mods or []: truth.setdefault(m, set()).add(test)
    missed, extra, full, selective, pairs = {}, 0, 0, 0, 0
    for case in first["cases"]:
        expect = truth.get(case["id"], set())
        if case["mode"] == "FULL": full += 1; continue
        selective += 1; pairs += len(expect)
        gone = expect - set(case["tests"])
        if gone: missed[case["id"]] = sorted(gone)[:5]
        extra += len(set(case["tests"]) - expect - {case["id"]})
    reasons = {}
    for case in first["cases"]:
        for r in case["reasons"]: reasons[r[:200]] = reasons.get(r[:200], 0) + 1
    result(part="B", repo=name, sha=sha, tests=len(first["tests"]), files=len(first["cases"]), full=full, selective=selective, test_file_pairs=pairs, missed=missed, selected_beyond_graph=extra,
           unreadable=[(t, e) for t, m, e in infos if m is None or e][:6], unresolved=first["unresolvedCount"], sample=first["unresolved"][:5], blockers=first["blockers"][:4], graph_ms=first["graphMs"],
           command=(first["project"] or {}).get("command"), reasons=dict(sorted(reasons.items(), key=lambda x: -x[1])[:6]))
    json.dump({"first": first, "infos": infos}, open(f"{OUT}/audit-{name.split('/')[1]}.json", "w"))

O = repos["oakserver/oak"]
# What Deno itself collects, against DiffCI's test list.
head = sh("git rev-parse HEAD", O, quiet=True)[1].strip()
first = json.load(open(f"{OUT}/audit-oak.json"))["first"]
code, out, err = sh("deno task test", O, check=False)
# `deno test --no-run` type-checks every file it collects and names each one.
norun = sh('deno test --no-run --reload=file:// --ignore=npm', O, check=False); ran = sorted({m for m in re.findall(r"Check (?:file://" + O + r"/|\./)?(\S+\.[cm]?[jt]sx?)", norun[1] + norun[2])})
print((norun[1] + norun[2])[:600], flush=True); print(out[:600], flush=True); print((out + err)[-1500:], flush=True)
base_fail = failing(out + err)
result(part="baseline", sha=head, exit=code, deno=tag, collected=len(ran), not_in_diffci=sorted(set(ran) - set(first["tests"])), only_in_diffci=sorted(set(first["tests"]) - set(ran)), failing=base_fail, summary=(out.strip().split("\n") or [""])[-1][:200])

# --- C. faults ---
loaded = sorted({m for _, mods, _ in json.load(open(f"{OUT}/audit-oak.json"))["infos"] for m in (mods or []) if SCRIPT.search(m) and m not in first["tests"]})
print(len(loaded), "modules to fault", flush=True)
deadline = time.time() + 5400
for module in loaded:
    if time.time() > deadline: print("time limit, faults stopped", flush=True); break
    sh(f"git checkout -qf {head} && git clean -qfd", O, quiet=True)
    with open(f"{O}/{module}", "a") as f: f.write('\nthrow new Error("diffci-fault");\n')
    sh("git commit -qam fault", O, quiet=True); fault = sh("git rev-parse HEAD", O, quiet=True)[1].strip()
    case = plan(O, [{"id": module, "base": head, "head": fault}])["cases"][0]
    c, o, e = sh("deno task test", O, check=False, quiet=True)
    raw = failing(o + e); fails = set(raw) - set(base_fail)
    sel = sh(case["commands"][0], O, check=False, quiet=True) if case["mode"] == "SELECTIVE" and case["commands"] else None
    result(part="C", module=module, mode=case["mode"], selected=len(case["tests"]), full_exit=c, failing=len(fails), missed=[] if case["mode"] == "FULL" else sorted(fails - set(case["tests"])),
           selected_exit=sel and sel[0], selected_same=(set(failing(sel[1] + sel[2])) - set(base_fail) == fails) if sel else None, only_known=bool(raw) and not fails, note=None if fails else (o + e)[-300:], reasons=case["reasons"][:2])

# --- A. history ---
commits = sh(f"git log --first-parent --format=%H -n{COMMITS} {head}", O, quiet=True)[1].split()
runs = 0
for h in commits:
    b = sh(f"git rev-parse {h}^", O, check=False, quiet=True)[1].strip()
    sh(f"git checkout -qf {h} && git clean -qfd", O, quiet=True)
    p = plan(O, [{"id": h[:10], "base": b, "head": h}])
    if not p: continue
    case = p["cases"][0]
    if case.get("error"): result(part="A", commit=h[:10], error=case["error"]); continue
    row = dict(part="A", commit=h[:10], mode=case["mode"], changed=case["changed"][:6], files=len(case["changed"]), selected=len(case["tests"]), total=len(p["tests"]), reasons=case["reasons"][:2], command=(case["commands"] or [""])[0][:160])
    if case["mode"] == "SELECTIVE" and case["tests"] and runs < RUN and time.time() < deadline + 2400:
        runs += 1
        t = time.time(); c, o, e = sh("deno task test", O, check=False, quiet=True); full_s = time.time() - t
        t = time.time(); s = sh(case["commands"][0], O, check=False, quiet=True); sel_s = time.time() - t
        fails = failing(o + e)
        row.update(full_exit=c, full_seconds=round(full_s, 1), failing=fails, selected_exit=s[0], selected_seconds=round(sel_s, 1), selected_failing=failing(s[1] + s[2]), missed=sorted(set(fails) - set(case["tests"])), tail=(o + e)[-200:] if c and not fails else None)
    result(**row)
print("ALL DONE", flush=True)
