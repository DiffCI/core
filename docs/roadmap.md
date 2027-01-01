# Public roadmap

This is an evaluation roadmap, not a delivery guarantee. Existing support limits are in [release-boundary.md](release-boundary.md).

| Milestone | Completion evidence |
| --- | --- |
| Make local trials easy | One-command CLI trial, clear fallback interpretation, contribution setup |
| Recruit five assisted pilots | Maintainer consent, exact revision pairs, declared measurement protocol |
| Publish two reproducible pilot stories | Raw reports, repeated timings, analysis overhead, limitations |
| Expand regression fixtures | Bounded issues with positive and fallback cases |
| Publish a benchmark roundup | Denominator includes failures, refusals and regressions; distinguish static selection from runtime |

## Language support

JS/TS, Vue, [Deno](using-diffci.md#deno), Go, Maven and Python (pytest) are supported today. Rust (Cargo) and Gradle are experimental: each has narrowed some changes in one public project ([anstyle](research/2026-11-17-rust-anstyle-replay.md) for Rust, [SPOT Server](using-diffci.md#gradle) for Gradle, plans only) and fell back to full runs on others, so expect full runs often (see [Rust adapter safety](using-diffci.md#rust-adapter-safety) and [Gradle](using-diffci.md#gradle)). [Blood](using-diffci.md#blood) is experimental too, and needs a pinned compiler.

Open for contributors, in steps that are one PR each:

- [Django](https://github.com/DiffCI/core/issues/87): project detection, dotted-string settings, app-owned templates and fixtures, and `settings.py` narrowing have landed. `manage.py test` commands and a public replay are left.
- [PHP (Composer + PHPUnit/Pest)](https://github.com/DiffCI/core/issues/88): not started.

The first [Python](https://github.com/DiffCI/core/issues/61), [Rust](https://github.com/DiffCI/core/issues/62) (maintained by [@FredApps](https://github.com/FredApps)), [Gradle](https://github.com/DiffCI/core/issues/68), [Go](https://github.com/DiffCI/core/issues/76) and [Maven](https://github.com/DiffCI/core/issues/89) milestones are closed. Changes that still force a full run are listed per language in [using-diffci.md](using-diffci.md). If your repository hits one, [open an issue](https://github.com/DiffCI/core/issues/new/choose) or [join as a design partner](https://github.com/DiffCI/core/issues/86).

Want another language? 👍 an existing tracking issue or open one with the `adapter` label. Reactions decide what comes next. For other product improvements, email [aditya@diffci.com](mailto:aditya@diffci.com).

Watch → Custom → Releases and Discussions to follow published results and support changes. Release notes should state changed support boundaries, new fallback cases, and measured improvements only when artifacts exist. Aim to publish a monthly benchmark report; a month with no new measurements should say so explicitly.

Monthly reports should start from the [benchmark report template](benchmark-report-template.md), which keeps unsuccessful attempts in the denominator and separates static selection, measured runtime, and modeled impacts.
