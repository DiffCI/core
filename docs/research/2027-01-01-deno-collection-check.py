# SPDX-License-Identifier: MIT
# DiffCI core#589: the test files `deno test` collects in four public repositories, next to DiffCI's list. Core built at CORE.
# The rest of the harness is deno-589.py's.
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


for name, d in repos.items():
    first = plan(d, [])
    sh("deno install", d, check=False)  # fresh keeps npm packages in node_modules
    c = first["project"]["command"]
    flags = " ".join("'" + f + "'" for f in c["flags"] + c["operands"])
    # Nothing is cached yet, so type-checking names every file Deno collected.
    code, out, err = sh(f"deno test --no-run {flags}", d, check=False)
    files = {re.sub(r"^(?:file://" + re.escape(d) + r"/|\./)", "", m) for m in re.findall(r"^Check (\S.*?)\s*$", out + err, re.M)}
    mine = set(first["tests"])
    result(part="collect", repo=name, exit=code, deno=len(files), diffci=len(mine), only_deno=sorted(files - mine)[:20], only_diffci=sorted(mine - files)[:20], tail=(out + err)[-300:] if code else None)
print("ALL DONE", flush=True)
