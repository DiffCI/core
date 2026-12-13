# Where does your GPU CI time go?

```sh
npx @diffci.com/diffci@latest gpu-gate suggest owner/repo
```

`diffci gpu-gate suggest` reads a repository's pull request runs on GitHub Actions from the last 30 days. It
reports how much GPU-job time went to jobs that hung, and to jobs that ran after a CPU check had already failed.
It also lists the workflow changes that would have cut that time. It runs nothing, cancels nothing and needs no
checkout. It only needs a GitHub token (`GITHUB_TOKEN`, `GH_TOKEN`, or a signed-in `gh` CLI), because
unauthenticated access allows 60 calls an hour.

DiffCI does not hold or cancel GPU jobs. Across 22 repositories, stopping GPU jobs automatically on a watch list
of CPU checks saved 4.0% of GPU-job hours, but 18% of the stopped jobs were stopped wrongly, because the check
passed on a rerun ([study 11c](https://diffci.com/research/gpu-ci-actions/)). So this command suggests, and you
decide what to change.

## What it reads

1. The window's completed pull request runs, across every workflow (up to 1,000).
2. For each workflow, the jobs of up to five runs that actually ran (not ones waiting for approval), to find
   the workflows with a job on a GPU runner. A runner is
   a GPU runner when a label names a GPU, CUDA, ROCm or a TPU (`a100`, `h100`, `l4`, `t4`, `g5`, `mi300`,
   `nvidia`, `gpu` and similar). `--workflow` limits this to workflows whose file or name contains a word.
3. Up to 60 runs (`--runs`) of each GPU workflow, spread over the window, with the jobs of every attempt.
4. The check runs on each commit that ran GPU jobs, to see which CPU checks failed and when.
5. Each GPU workflow file on the default branch, for its jobs' `timeout-minutes` and `needs:`.

Calls are made one at a time, at least 1.2 seconds apart. It stops on `Retry-After` or when fewer than 1,000
calls remain in your hour, and reports what it read so far. A typical report takes 150 to 400 calls. Figures
come from the sample and are scaled to every pull request run of the GPU workflows in the window.
`--data <file>` saves what was read, and `--from <file>` recomputes the report from it without calling GitHub.

## What it reports

### 1. Hung GPU jobs

A GPU job that no runner ever picked up (it waited in the queue until GitHub cancelled it, usually after 24 hours)
is not counted here: no GPU ran, and `timeout-minutes` does not cover queue time. The report counts those jobs
separately and says the GPU runner may be offline, or that its labels do not match `runs-on`.

A GPU job is hung when it was cancelled or timed out after at least 60 minutes, and ran more than three times
its usual (median) time, or over six hours. In DiffCI's 22-repository study these were rare (0.2% of GPU-job
hours) once jobs that never got a runner were left out; at first they looked like 14%.

For each GPU job with no `timeout-minutes`, and for each GPU job that hung under a looser limit than this one, it
suggests a limit: the larger of three times the median and the p99
of runs that passed or failed, plus 15 minutes. It then shows the hung time that limit would have cut. It also
counts the runs that finished normally but took longer than the suggested limit, so you can see whether the
limit would have killed a good run. When a job ran more than 10 minutes past a limit it already has, the
limit didn't stop it. That happens on some self-hosted runners, and the fix is a watchdog on the runner.

### 2. GPU time after a CPU check had already failed

It counts the GPU-job time spent on a commit after a CPU check on that commit had failed **for good**: no
rerun of the check passed on the same commit, so the commit couldn't merge as it was. The study found 9% of
GPU-job hours here.

- **The check is a job of the same workflow run:** the report names the `needs:` line that makes the GPU job
  wait for it. GitHub Actions does this natively, so you don't need DiffCI. When the failing check is a CPU leg
  of the GPU job's own matrix, it points to `strategy.fail-fast` instead, or to splitting the CPU legs into a
  job of their own.
- **The check is in another workflow:** GitHub Actions has no way for a job to wait for, or react to, a job of
  another workflow. The report lists the CPU checks worth watching. These are checks that ran on at least 30%
  of GPU commits, were flaky (failed, then passed on a rerun of the same commit) in at most 2% of their
  failures, and usually finished before the GPU jobs ended. It marks the ones that usually finish before the
  GPU jobs even start. For this history, it shows the GPU time that stopping on them would have saved, and how
  many stops would have been wrong.

Checks from bots, labelers, docs, reports, summaries, benchmarks and fuzzers are never treated as a red signal.

`--out diffci-gpu-gate.json` writes the watch list as a file. Nothing reads it yet.

## Dollars

Dollar ranges use modelled list prices for the runner labels: for example, $3–5 an hour for one A100, and
$0.53–1.20 for a T4. A GPU runner whose card the labels don't name gets the widest range. Many open-source
GPU runners are donated, so the figures describe the value of the time, not your bill.

## Limits

- GitHub Actions only, and only pull request runs (not `pull_request_target`, pushes or schedules).
- Job names are matched to the workflow file by their `name:` or key. A job whose name is built from an
  expression the matcher can't follow shows its timeout as unknown.
- The watch list is chosen and evaluated on the same 30 days, so its savings are optimistic. In study 11c,
  where the list was chosen on one half of the window and tested on the other, it saved about half the
  fail-fast time.
