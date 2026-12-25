# Bitbucket Pipelines Pipe: DiffCI change impact

Say which tests a pull request affects and why, or that the full suite is needed and why. It is the Bitbucket version of the [DiffCI change impact Action](https://github.com/DiffCI/core/blob/main/docs/github-action-observer.md) and only observes: it runs no tests, skips no steps and never fails the step unless you ask it to.

> **Not published yet.** The image and the `diffci/diffci` repository on Bitbucket do not exist yet, so the snippets below do not work until this note is gone.

## YAML Definition

Add the following snippet to the script section of your `bitbucket-pipelines.yml` file:

```yaml
- pipe: diffci/diffci:0.3.106
  variables:
    # DEFAULT_BRANCH: '<string>' # Optional
    # OUTPUT_DIR: '<string>' # Optional
    # REDACT_PATHS: '<boolean>' # Optional
    # FAIL_ON_ERROR: '<boolean>' # Optional
    # DO_NOT_TRACK: '<string>' # Optional
```

## Variables

| Variable | Usage |
| --- | --- |
| DEFAULT_BRANCH | The repository's default branch. Default: `main`. |
| OUTPUT_DIR | A directory inside the clone for the summary, the JSON report and the status, so the step can keep them as artifacts. Empty writes no files into the clone. Default: empty. |
| REDACT_PATHS | Replace every path in the report with a stable 12-character digest. Default: `false`. |
| FAIL_ON_ERROR | Fail the step when DiffCI refuses or errors. For debugging the setup only. Default: `false`. |
| DO_NOT_TRACK | Set to `1` to stop the usage count described below. Default: empty. |

## Details

What the pipe compares:

- **Pull request pipelines:** everything the pull request changes. Bitbucket merges the destination branch into the source before the step runs, and the pipe compares that result with the destination.
- **Other branches:** from the merge base with `DEFAULT_BRANCH`, the range a pull request from the branch would have. The pipe fetches that branch when the clone lacks it. If it cannot, it says so and reports `ERROR`: it does not guess a shorter range.
- **The default branch and tags:** the last commit only. Bitbucket does not tell a step which commit the previous pipeline built, so a push of several commits is not covered as a whole.

What you get:

- The summary in the step's log.
- With `OUTPUT_DIR`: `diffci-summary.md`, `diffci-observation.json` and `diffci-status.txt` (`OBSERVED`, `REFUSED` or `ERROR`), written after the analysis.

What leaves the build: no code, paths or reports. Like every DiffCI CLI run, the pipe counts the run with the repository's name, the result and the number of tests; `DO_NOT_TRACK: '1'` stops it. See [usage counting](https://github.com/DiffCI/core/blob/main/docs/telemetry.md).

The image holds the [`@diffci.com/diffci`](https://www.npmjs.com/package/@diffci.com/diffci) CLI of the pipe's own version, so a pinned pipe always runs the same CLI.

## Prerequisites

None. A pull request pipeline works with Bitbucket's default clone depth; for very long branches set `clone: depth: full` on the step. Pipes run in the step's Docker service, which has 1 GB of memory by default; [give it more](https://support.atlassian.com/bitbucket-cloud/docs/databases-and-service-containers/) if DiffCI runs out in a very large repository.

## Examples

Basic example. Report on every pull request, in a step beside your existing ones:

```yaml
pipelines:
  pull-requests:
    '**':
      - step:
          name: DiffCI change impact
          script:
            - pipe: diffci/diffci:0.3.106
```

Advanced example. Another default branch, and the reports kept as artifacts:

```yaml
pipelines:
  pull-requests:
    '**':
      - step:
          name: DiffCI change impact
          script:
            - pipe: diffci/diffci:0.3.106
              variables:
                DEFAULT_BRANCH: develop
                OUTPUT_DIR: diffci-report
                REDACT_PATHS: 'false'
                FAIL_ON_ERROR: 'false'
          artifacts:
            - diffci-report/**
```

## Support

If you'd like help with this pipe, or you have an issue or feature request, [open an issue](https://github.com/DiffCI/core/issues).

If you're reporting an issue, please include:

- the version of the pipe
- the relevant logs and error messages
- steps to reproduce

## License

MIT. The source is in [DiffCI/core](https://github.com/DiffCI/core/tree/main/integrations/bitbucket) on GitHub.
