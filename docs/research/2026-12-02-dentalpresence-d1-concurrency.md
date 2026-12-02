# DentalPresence D1 concurrency comparison (2026-12-02)

This records the remaining measurement requested by [#355](https://github.com/DiffCI/core/issues/355).

## Setup

- Repository: `adityankale190895/DentalPresence.in`, detached at
  `38e83b3466c48a39419527737778eeab3c6f061b`.
- Environment: Windows, Node `24.16.0`, 12 logical processors; dependencies were installed with
  `npm ci --no-audit --no-fund` in a disposable worktree.
- Runner and loader in both arms:

  ```text
  tsx --conditions react-server --import ./scripts/d1-test-preload.mjs --test
  ```

- Cohort: eight real `scripts/d1-*.test.ts` integration files with historical median durations of about
  4–10 seconds. The cohort is deliberately small enough to repeat locally while still exercising the
  D1/workerd path that the full test command excludes.
- Arms: the runner default, and the same command with `--test-concurrency=1`.
- Order: default, serial, serial, default. Every trial passed.

## Result

| Arm | Trial 1 | Trial 2 | Median wall time |
| --- | ---: | ---: | ---: |
| Default runner concurrency | 9.440 s | 8.540 s | 8.990 s |
| `--test-concurrency=1` | 38.691 s | 49.807 s | 44.249 s |

The serial cap was **4.9x slower** on this cohort. It may still be the right repository-level reliability
setting where native D1 providers contend for ports, but it is not a universal performance optimization.

## Product decision

DiffCI must preserve a matching auxiliary test script's declared runner options when it rebuilds an
outside-suite selection. In particular, that preserves `--import` preload hooks and an explicit
`--test-concurrency` cap. It does **not** inject a serial cap for every outside-suite Node test selection:
the measured result above would make that regression worse for repositories whose runner works safely at
its default concurrency.

The sample is a controlled local comparison, not a claim about the entire 219-file D1 cohort or CI
throughput. A repository that needs serial execution for correctness should declare it in the relevant
`test:*` script; DiffCI now carries that declaration into the narrowed command.
