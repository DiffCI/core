# @diffci.com/vitest

A Vitest plugin that runs only the test files your uncommitted change affects, using
[DiffCI](https://github.com/DiffCI/core)'s dependency graph. When DiffCI can't be sure, it runs everything and
says why.

> Early release, not on npm yet: the install command below works once the first version is published. Keep a full test run in CI: use the plugin for faster local runs, not as the only check before a
> merge. [How it was tested, and what was not](#tested).

## Install

```sh
npm install --save-dev @diffci.com/vitest
```

## Use

```js
// vitest.config.js
import { defineConfig } from "vitest/config";
import { diffciAffected } from "@diffci.com/vitest";

export default defineConfig({
  plugins: [diffciAffected()],
});
```

The plugin does nothing until you opt in, either per run:

```sh
DIFFCI_AFFECTED=1 vitest run
```

or in the config, with `diffciAffected({ enabled: true })`.

With the plugin on, a run looks like this:

```text
[diffci] running 1 of 2 test files for this change
  tests/a.test.js: Affected test: tests/a.test.js due to DEPENDENCY
```

## What it selects

The plugin compares the working tree, including staged, unstaged and untracked files, with `HEAD` (or the
`base` option) and asks DiffCI Core for a plan. Besides the import graph Vitest's own `--changed` follows,
DiffCI also counts:

- fixtures a test reads by path;
- `vi.mock` targets a test never imports;
- tsconfig `paths` and workspace package `exports`.

## When everything runs

The plugin never narrows a run on uncertain evidence:

- **Full plan.** When DiffCI falls back to the full suite, for example after a Vitest config edit, every test
  runs, with the reason printed.
- **Svelte, Astro and MDX.** DiffCI doesn't read the imports of `.svelte`, `.astro` and `.mdx` files, so a change that
  tests can reach through one runs everything.
- **Unknown files.** It drops only the files the plan names as skipped. A test file DiffCI does not know about
  still runs.
- **Errors.** If the plugin fails, for example outside a Git repository or with a base that doesn't exist, it
  prints the error and runs everything.
- **Watch mode.** The plugin is not supported in watch mode yet. There it prints that it is inactive and
  changes nothing.

A change that reaches no test file runs none and passes, as `vitest --changed` does.

Nothing leaves the machine: the plugin makes no network calls and sends no telemetry.

## Options

| Option    | Default                     | Meaning                                               |
| --------- | --------------------------- | ----------------------------------------------------- |
| `enabled` | `DIFFCI_AFFECTED` is `1`    | Turn the plugin on.                                   |
| `base`    | `HEAD`                      | The commit to compare the working tree with.          |
| `log`     | Vitest's logger             | Where the plugin's messages go.                       |

## Requirements

- Vitest 4.1.12 or later in 4.x, or 5.0.3 or later in 5.x. The plugin is tested on 4.1 and 5.x.
- Git, with the project inside a Git repository.
- Node 22.5 or later.

## Tested

On 24 December 2026 we put small bugs, one at a time, into two open-source projects, ran every unit test, and when
one failed ran again with the plugin:

| Project                                            | Bugs that broke a test | Caught by the plugin's run | Test files run, on average |
| -------------------------------------------------- | ---------------------- | -------------------------- | -------------------------- |
| [vuejs/core](https://github.com/vuejs/core)        | 82 of 100              | 82                         | 81 of 185                  |
| [honojs/hono](https://github.com/honojs/hono)      | 88 of 100              | 88                         | 16 of 112                  |

No misses in 170 bugs does not mean none are possible: it puts the miss rate for bugs like these below about 2%
(95% confidence). The honojs/hono run was repeated on the packaged version 0.1.0 with the same result; the vuejs/core
run used a slightly older build of the engine.

**Known gaps:** these changes can still run no tests. Do a full run after making one. Both are fixed in DiffCI Core, but
not yet in the engine version this plugin bundles.

- Astro: a content file that tests read through `astro:content` ([#593](https://github.com/DiffCI/core/issues/593)).
- Angular: a test setup file declared only in `angular.json` ([#592](https://github.com/DiffCI/core/issues/592)).

**Not tested this way:** new, deleted or renamed files, configuration, non-TypeScript files a test reads, tests that
read build output, several changes at once, and browser tests. If the plugin ever skips a test it should have run,
please [open an issue](https://github.com/DiffCI/core/issues).

## Projects

With Vitest `projects`, inline projects inherit the plugin from the root config. A project with its own config
file needs the plugin in that file. The plan is computed once per process for the whole repository, and each
project keeps only its own selected files.

The design is in [docs/design/vitest-plugin.md](https://github.com/DiffCI/core/blob/main/docs/design/vitest-plugin.md).

## License

MIT
