# DiffCI change impact for CircleCI

The CircleCI orb version of the [DiffCI change impact Action](https://github.com/DiffCI/core/blob/main/docs/github-action-observer.md)
and the [GitLab component](../gitlab/README.md). On each pipeline it writes a summary saying which tests
the change affects and why (or that the full suite is needed and why), plus the full JSON report. It is
observation only: it runs no tests, skips or cancels no jobs, does not change the checkout, and
uploads no code or report. It does [count the run](https://github.com/DiffCI/core/blob/main/docs/telemetry.md)
with the repository's name; set `DO_NOT_TRACK=1` in the job's environment to stop that.

The orb is [`diffci/diffci`](https://circleci.com/developer/orbs/orb/diffci/diffci) in the CircleCI registry.

> **Your organization must allow uncertified orbs.** CircleCI calls every orb it does not support itself
> "uncertified", and an organization admin has to turn on **Organization Settings → Security → Allow
> uncertified public orbs** before a pipeline can use one. If yours keeps that off, copy the `run` step from
> [`orb.yml`](orb.yml) into a job of your own instead.

```yaml
version: 2.1
orbs:
  diffci: diffci/diffci@0.3.106
workflows:
  build:
    jobs:
      - test                      # your existing jobs, unchanged
      - diffci/observe:
          base-revision: << pipeline.git.base_revision >>
```

The observer is a job of its own. It needs no other job and no other job needs it, so it never changes
what the workflow runs or decides.

## What it compares

- **Any branch other than the default branch:** the merge base with the default branch up to the head,
  the range a pull request from that branch has. The orb fetches `origin/<default-branch>` when the
  checkout lacks it.
- **The default branch:** from `base-revision` (pass `<< pipeline.git.base_revision >>`, the commit the
  previous pipeline on the branch built) when it is an ancestor of the head. After a force push, on the
  first pipeline, or without `base-revision`, the head commit's parent is used.
- A shallow or blobless clone is deepened first. Fetching adds commits and moves no branch, HEAD or file.

## What you get

- The summary printed in the step's log and stored, with the JSON report, under the job's **Artifacts**
  tab as `diffci/diffci-summary.md` and `diffci/diffci-observation.json`.
- `diffci/diffci-status.txt`: `OBSERVED`, `REFUSED` or `ERROR`.
- The step ends successfully whatever happens, unless `fail-on-error` is set.

## Job parameters

| Parameter | Default | Meaning |
| --- | --- | --- |
| `node-tag` | `lts` | Tag of the `cimg/node` image (Node 22 or later) |
| `cli-version` | `0.3.106` | Exact published `@diffci.com/diffci` version |
| `default-branch` | `main` | The repository's default branch |
| `base-revision` | empty | Base for default-branch pipelines; pass `<< pipeline.git.base_revision >>` |
| `redact-paths` | `false` | Replace every path in the report with a stable 12-character digest |

## The `observe` command

To run DiffCI inside a job you already have (after its `checkout`, on an image with Node 22 or later, git
and bash), use the command instead of the job:

```yaml
jobs:
  impact:
    docker:
      - image: cimg/node:lts
    steps:
      - checkout
      - diffci/observe
```

It takes the job's parameters except `node-tag`, plus `repository-path` (default `.`), `artifact-path`
(default `/tmp/diffci`, outside the checkout) and `fail-on-error` (default `false`, for debugging the
setup only).

## Notes for maintainers

- `orb.yml` is a single packed orb document; `circleci orb validate integrations/circleci/orb.yml` checks
  it. Every version pin in it equals the CLI version, and `npm run agent:check` and
  `tests/circleci-orb.test.ts` fail when they drift.
- The CLI runs with `DIFFCI_SURFACE=circleci-orb` so usage counting can tell the orb apart.
- The `publish-circleci-orb` job in `.github/workflows/release-cli.yml` publishes each CLI version as the
  same orb version. It needs `DIFFCI_CIRCLECI_TOKEN`, a CircleCI personal API token, as a secret of the
  `cli-release` environment; without it the job warns and publishes nothing. By hand:
  `circleci orb publish integrations/circleci/orb.yml diffci/diffci@<version>`. A published version can
  never be changed or deleted.

Issues and questions: [github.com/DiffCI/core/issues](https://github.com/DiffCI/core/issues).
Source: [DiffCI/core](https://github.com/DiffCI/core/tree/main/integrations/circleci), MIT.
