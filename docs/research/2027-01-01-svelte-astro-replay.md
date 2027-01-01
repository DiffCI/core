# Svelte and Astro public replay, 2027-01-01

Core `357cacedb8f7037aab28c09de3a44c8fad84e1ff`, Linux x64, free Kaggle CPU notebooks with 4 cores. The same changes are on `main` as `d6d163b`, rebased onto unrelated work.

| Repository | Commit | Setup | Vitest files |
| --- | --- | --- | --- |
| [plandev-ui](https://github.com/NASA-AMMOS/plandev-ui) | `0e9830d833cd` | SvelteKit 2, Svelte 4 | 77 |
| [PIC-SURE-Frontend](https://github.com/hms-dbmi/PIC-SURE-Frontend) | `78a1f47b234b` | SvelteKit 3 | 199 |
| [zfl-website](https://github.com/digitalservicebund/zfl-website) | `9cb3b2d8948a` | Astro, with Svelte components | 33 |

## Result

- **Faults: no missed test.** Of 182 small bugs, 52 made a test fail. DiffCI selected every failing test file for 50 of them and ran everything for the other 2.**
- **History: 47 of 60 recent commits were selective.** Before this replay, 10 of the same 60 were; it led to three fixes (see below).
- **The saving varies.** Selective commits selected a third of zfl-website's test files, 43% of plandev-ui's and 54% of PIC-SURE-Frontend's. These are counts of files, not of minutes.

## History

The latest 20 commits that touch `src/` in each repository were planned from a clean checkout, with nothing installed. No tests were run on them.

| Repository | Selective before the fixes | Selective now | Test files selected in those | Full |
| --- | --- | --- | --- | --- |
| plandev-ui | 0 | 16 | 486 of 1,141 | 4 |
| PIC-SURE-Frontend | 10 | 15 | 1,541 of 2,852 | 5 |
| zfl-website | 0 | 16 | 175 of 508 | 4 |

Why 13 commits still run everything. A commit can have several reasons; the first is counted.

| Cause | Commits |
| --- | --- |
| A module that the test setup file imports changed (PIC-SURE-Frontend) | 4 |
| One Astro component is not read, because a `<script>` in it is filled through `set:html` ([#618](https://github.com/DiffCI/core/issues/618)) | 4 |
| `.env` or a Dockerfile changed (plandev-ui) | 2 |
| `package.json` changed a package that the Vite configuration loads (plandev-ui) | 1 |
| `.vscode/tasks.json` changed in a 61-file commit (plandev-ui) | 1 |
| A test was deleted (PIC-SURE-Frontend) | 1 |

Only the second is a gap in Svelte and Astro support.

## Faults

Each fault is one small change to one source file, such as a negated condition or a function that returns `undefined`. Half of the files are components and half are `.ts` files, drawn at random with a fixed seed. Every Vitest test ran with each fault. When a test file failed that passes without the fault, the fault was committed and planned, and the failing files were compared with the selected ones.

| Repository | Faults | Broke a test | Selected every failing test | Ran everything | Missed |
| --- | --- | --- | --- | --- | --- |
| plandev-ui | 64 | 6 | 6 | 0 | 0 |
| PIC-SURE-Frontend | 78 | 39 | 37 | 2 | 0 |
| zfl-website | 40 | 7 | 7 | 0 | 0 |
| Total | 182 | 52 | 50 | 2 | 0 |

Faults that broke a test. "Failing" counts the test files that fail because of the fault.

| Repository | File under `src/` | Line | Fault | Selected | Failing |
| --- | --- | --- | --- | --- | --- |
| plandev-ui | `components/scheduling/goals/SchedulingGoal.svelte` | 108 | returns undefined | 51 of 77 | 1 |
| plandev-ui | `utilities/errors.ts` | 209 | returns undefined | 51 of 77 | 1 |
| plandev-ui | `utilities/localStorage.ts` | 16 | swapped operator | 13 of 77 | 1 |
| plandev-ui | `utilities/login.ts` | 15 | swapped operator | 24 of 77 | 1 |
| plandev-ui | `utilities/searchFilters.ts` | 153 | returns undefined | 12 of 77 | 1 |
| plandev-ui | `utilities/validators.ts` | 19 | changed string | 12 of 77 | 1 |
| PIC-SURE-Frontend | `lib/admin/access/cell/EntityActions.svelte` | 68 | negated condition | 128 of 199 | 1 |
| PIC-SURE-Frontend | `lib/admin/entities.ts` | 72 | swapped operator | 8 of 199 | 1 |
| PIC-SURE-Frontend | `lib/admin/forms/saveEntity.ts` | 16 | negated condition | 5 of 199 | 3 |
| PIC-SURE-Frontend | `lib/admin/settings/ConfigFieldRow.svelte` | 33 | swapped operator | 129 of 199 | 2 |
| PIC-SURE-Frontend | `lib/admin/settings/DeprecatedConfigTable.svelte` | 31 | negated condition | 129 of 199 | 1 |
| PIC-SURE-Frontend | `lib/api/openSession.ts` | 37 | negated condition | 119 of 199 | 1 |
| PIC-SURE-Frontend | `lib/api/paths.ts` | 58 | negated condition | 121 of 199 | 1 |
| PIC-SURE-Frontend | `lib/api/picsure/dictionary.ts` | 39 | swapped operator | 42 of 199 | 2 |
| PIC-SURE-Frontend | `lib/api/wafCaptcha.ts` | 17 | returns undefined | 119 of 199 | 1 |
| PIC-SURE-Frontend | `lib/auth/loginRedirect.ts` | 11 | returns undefined | 119 of 199 | 4 |
| PIC-SURE-Frontend | `lib/auth/model/privilege.ts` | 21 | changed string | 119 of 199 | 2 |
| PIC-SURE-Frontend | `lib/auth/providers/RAS.ts` | 18 | changed string | 14 of 199 | 1 |
| PIC-SURE-Frontend | `lib/banners/components/admin/BannerManagementView.svelte` | 158 | swapped operator | 124 of 199 | 1 |
| PIC-SURE-Frontend | `lib/banners/model/banner.ts` | 8 | changed string | 14 of 199 | 1 |
| PIC-SURE-Frontend | `lib/config/resolve.ts` | 35 | changed string | all 199 of 199 | 2 |
| PIC-SURE-Frontend | `lib/explorer/Dictionary.ts` | 36 | changed string | 39 of 199 | 1 |
| PIC-SURE-Frontend | `lib/explorer/components/results/ResultsPanel.svelte` | 49 | negated condition | 127 of 199 | 1 |
| PIC-SURE-Frontend | `lib/explorer/export/DownloadButton.svelte` | 22 | flipped boolean | 126 of 199 | 1 |
| PIC-SURE-Frontend | `lib/explorer/export/ReviewStep.svelte` | 105 | negated condition | 126 of 199 | 1 |
| PIC-SURE-Frontend | `lib/query/build.ts` | 47 | flipped boolean | 38 of 199 | 3 |
| PIC-SURE-Frontend | `lib/query/build.ts` | 115 | flipped boolean | 38 of 199 | 3 |
| PIC-SURE-Frontend | `lib/query/descriptor.svelte.ts` | 22 | negated condition | 27 of 199 | 3 |
| PIC-SURE-Frontend | `lib/query/genomic.ts` | 13 | changed string | 65 of 199 | 4 |
| PIC-SURE-Frontend | `lib/query/logicTreeSummary.ts` | 27 | swapped operator | 5 of 199 | 1 |
| PIC-SURE-Frontend | `lib/query/query.ts` | 145 | negated condition | 69 of 199 | 3 |
| PIC-SURE-Frontend | `lib/shell/termsOfService.svelte.ts` | 30 | returns undefined | 5 of 199 | 2 |
| PIC-SURE-Frontend | `lib/ui/OperatorBadge.svelte` | 19 | swapped operator | 29 of 199 | 1 |
| PIC-SURE-Frontend | `lib/ui/TimedLoading.svelte` | 26 | swapped operator | 28 of 199 | 1 |
| PIC-SURE-Frontend | `lib/ui/dialog/Drawer.svelte` | 16 | flipped boolean | 46 of 199 | 1 |
| PIC-SURE-Frontend | `lib/ui/sortable/sortable.ts` | 8 | changed string | 7 of 199 | 2 |
| PIC-SURE-Frontend | `lib/ui/stepper/stepper.svelte.ts` | 27 | returns undefined | 6 of 199 | 3 |
| PIC-SURE-Frontend | `lib/ui/toc/activeEntry.ts` | 21 | returns undefined | 5 of 199 | 2 |
| PIC-SURE-Frontend | `lib/ui/tree/TreeView.svelte` | 101 | negated condition | 29 of 199 | 1 |
| PIC-SURE-Frontend | `lib/ui/unsavedGuard.svelte.ts` | 118 | negated condition | 5 of 199 | 2 |
| PIC-SURE-Frontend | `lib/utils/dates.ts` | 5 | returns undefined | 4 of 199 | 2 |
| PIC-SURE-Frontend | `lib/utils/objects.ts` | 22 | negated condition | all 199 of 199 | 1 |
| PIC-SURE-Frontend | `lib/utils/ssrWrite.ts` | 9 | swapped operator | 121 of 199 | 44 |
| PIC-SURE-Frontend | `lib/utils/ssrWrite.ts` | 9 | negated condition | 121 of 199 | 45 |
| PIC-SURE-Frontend | `routes/(picsure)/(authorized)/dataset/+page.svelte` | 20 | flipped boolean | 129 of 199 | 1 |
| zfl-website | `components/global/DrilldownNavigation.astro` | 16 | returns undefined | 8 of 33 | 2 |
| zfl-website | `components/search/PageSearch.ts` | 169 | negated condition | 4 of 33 | 1 |
| zfl-website | `pages/werkzeuge/ki-prototypen/_shared/source.ts` | 8 | negated condition | 3 of 33 | 1 |
| zfl-website | `pages/werkzeuge/ki-prototypen/visualisieren/_chatBackend.ts` | 56 | swapped operator | 3 of 33 | 1 |
| zfl-website | `pages/werkzeuge/ki-prototypen/visualisieren/_diagramModel.ts` | 160 | returns undefined | 3 of 33 | 1 |
| zfl-website | `pages/werkzeuge/ki-prototypen/visualisieren/_lawHighlight.ts` | 19 | returns undefined | 3 of 33 | 1 |
| zfl-website | `utils/navigation/accordion.ts` | 28 | returns undefined | 6 of 33 | 3 |

## What the replay changed

The first run planned 50 of the 60 commits in full. It led to these fixes, each with regression tests:

- `485d8c5`: styles, `<script src>` and the relative images of MDX pages count as imports, every component is in the graph, and Astro's `getViteConfig` is read.
- `6e09362`: a changed component is followed through the components that import it.
- `d6d163b`: a data file too large to search no longer forces a full run when a component changes.

## Limits

- **Most faults broke no test**, so they say nothing about selection. Only the ones in the table above are evidence.
- **Few of them are in components.** 91 of the 182 faults were in components, and 14 of those broke a test: 12 in PIC-SURE-Frontend, 1 in plandev-ui and 1 in zfl-website. The Astro evidence is mostly from `.ts` files that components and tests import.
- Time limits ended three of the samples early: 18 of 40 and 14 of 40 faults in the first notebook, 50 of 60 in the last. They were set before the runs started.
- The history part compares plans only. It shows how often DiffCI narrows, not that those selections were complete.
- Browser and end-to-end tests are outside this replay and outside this support ([#359](https://github.com/DiffCI/core/issues/359)).
- plandev-ui ran with `svelte-kit sync` done for the faults, as its own tests need it. The history part had no generated files.
- The replay used Core directly. This support is not in a CLI release yet.

## Reproduction

[The notebook script](2027-01-01-svelte-astro-replay.py) installs Node, checks out Core at the commit above and prints one `PLAN` line per commit and one `FAULT` line per fault. It clones the repositories and runs their tests, so use a throwaway Linux machine. Two more runs used the same script with one SvelteKit repository each, `SEED = 586`, 60 faults, a limit of 120 minutes and 4 Vitest workers.
