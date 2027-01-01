# Deno public replay: oak, 2027-01-01

Core `a7844d820029915f62f5d6a38b4263ef9805c15e`, Deno 2.9.10, Linux x64, a free Kaggle CPU notebook with 4 cores.

## Result

[oak](https://github.com/oakserver/oak) is a Deno web framework with 21 test files and a `deno.json` without a `package.json`. Its test task is `deno test --allow-read --allow-write --allow-net --parallel --ignore=npm`.

- **Faults: no missed test.** A `throw` was added to each of the 29 modules that tests load, one at a time. The selected command failed exactly the same test files as `deno task test` every time.
- **History: 23 of the latest 40 commits were selective**, 17 ran the full suite. No test that failed in a full run was left out, apart from one that fails without any change (see Limits).
- **The saving is small in this repository.** Most modules import each other, so a typical source change selects 16 of 21 test files. This is not a claim of avoided compute.

## Against Deno's own module graph

`deno info --json` lists every repository file a test loads, type-only imports included. For each source file, the tests DiffCI selects for a change to it were compared with the tests that load it. The test files were also compared with those `deno test` collects.

| Repository | Commit | Test files, Deno / DiffCI | Source files selective / full | Test and file pairs checked | Missed |
| --- | --- | --- | --- | --- | --- |
| oakserver/oak | `9e2ca3c581cb` | 21 / 21 | 61 / 0 | 451 | 0 |
| denoland/deno-gfm | `386799616bdf` | 2 / 2 | 6 / 2 | 5 | 0 |
| denoland/deployctl | `87e43e57b233` | 7 / 7 | 40 / 528 | 34 | 0 |
| denoland/fresh (workspace) | `86d6cdeb331a` | 53 / 53 | 368 / 16 | 1,548 | 0 |

On oak the selection is exactly Deno's list. On fresh it is much wider: the development server loads modules through computed imports, so the tests that reach it run for every code change. In deployctl, 514 of the 568 files belong to a Node package under `action/`, which falls back.

Only oak's tests were run. The other three were planned and compared, not tested.

## Full runs in oak's history

| Cause | Commits |
| --- | --- |
| `deno.json` changed only its `version` (a release) | 11 |
| `deno.json` changed in another way, alone or with code | 2 |
| A workflow that uses `denoland/setup-deno` changed, once together with `deno.json` | 3 |
| A 47-file commit that also changed `LICENSE` | 1 |

The first and third causes are safe but unnecessary: [#615](https://github.com/DiffCI/core/issues/615) and [#616](https://github.com/DiffCI/core/issues/616). Both were narrowed after this replay, which was not rerun.

Of the 23 selective commits, 5 changed only documentation or examples and selected no test, 2 selected 2 files, 14 selected 16 to 19, and 2 selected every file.

## Faults

"Failing" counts the test files that fail because of the fault.

| Module | Selected of 21 | Failing |
| --- | --- | --- |
| `application.ts` | 16 | 6 |
| `body.ts` | 16 | 13 |
| `context.ts` | 16 | 8 |
| `deps.ts` | 19 | 18 |
| `http_server_bun.ts` | 16 | 1 |
| `http_server_native.ts` | 16 | 4 |
| `http_server_native_request.ts` | 16 | 14 |
| `http_server_node.ts` | 16 | 1 |
| `middleware.ts` | 16 | 9 |
| `middleware/etag.ts` | 3 | 3 |
| `middleware/proxy.ts` | 3 | 3 |
| `middleware/serve.ts` | 3 | 3 |
| `mod.ts` | 2 | 2 |
| `node_shims.ts` | 16 | 14 |
| `request.ts` | 16 | 9 |
| `response.ts` | 16 | 13 |
| `router.ts` | 16 | 5 |
| `send.ts` | 16 | 8 |
| `testing.ts` | 8 | 8 |
| `types.ts` | 16 | 0 |
| `utils/clone_state.ts` | 17 | 8 |
| `utils/consts.ts` | 16 | 13 |
| `utils/create_promise_with_resolvers.ts` | 16 | 14 |
| `utils/decode.ts` | 17 | 10 |
| `utils/decode_component.ts` | 17 | 6 |
| `utils/encode_url.ts` | 16 | 13 |
| `utils/resolve_path.ts` | 17 | 9 |
| `utils/streams.ts` | 16 | 13 |
| `utils/type_guards.ts` | 16 | 14 |

`types.ts` has only types, so a `throw` in it reaches no test at run time. It is still selected, because `deno test` type-checks.

## Limits

- `body.test.ts` fails on Deno 2.9.10 without any change. It is left out of every "failing" count. In one commit it was not selected, correctly: the change was to `mod.ts`, which it does not import.
- Tests ran on 12 of the selective commits. In the 8 oldest of them the whole project fails type-checking on Deno 2.9.10, with both commands, so they say nothing about selection. The other 4 are the evidence from history, and none of them had a new failure to catch.
- The faults stop a module from loading. They test which files are selected, not subtler behaviour changes.
- The replay used Core directly. The CLI was checked on a small synthetic project only, and Deno support is not in a CLI release yet.

## Reproduction

[The notebook script](2027-01-01-deno-oak-replay.py) installs Node and Deno, builds Core at the commit above and prints one `RESULT` line per case. [A second script](2027-01-01-deno-collection-check.py) compares the collected test files; the `collected` field of the first one is always 0 and means nothing. Both clone the repositories and run oak's tests, so use a throwaway Linux machine.
