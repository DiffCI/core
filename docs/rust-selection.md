# Rust selection for your own test wrapper

DiffCI emits a runnable Rust command only when your CI runs plain `cargo test` or plain `cargo nextest run`: those are the
invocations whose flags, features and environment it can reproduce. Many Rust repositories test through their own
wrapper instead: a `cargo xtask ci` step, cargo-make, nextest archives split into shards. DiffCI does not
guess a command for those. It hands your wrapper the selection, and your wrapper runs it its own way.

```sh
npx @diffci.com/diffci plan --base "$BASE_SHA" --head "$HEAD_SHA" --format rust-selection > selection.json
```

```json
{
  "schema": "diffci.rust-selection.v1",
  "mode": "SELECTIVE",
  "selectedTests": ["crates/ui-egui/src/lib.rs", "xtask/src/main.rs"],
  "packages": ["vectorcraft-ui-egui", "xtask"],
  "groups": [
    {
      "label": "Cargo package tests",
      "packages": ["vectorcraft-ui-egui", "xtask"],
      "cargoTestArgs": ["test", "-p", "vectorcraft-ui-egui", "-p", "xtask"],
      "nextestFilter": "package(=vectorcraft-ui-egui) | package(=xtask)",
      "paths": ["crates/ui-egui/src/lib.rs", "xtask/src/main.rs"]
    }
  ],
  "targets": [
    { "package": "vectorcraft-ui-egui", "kind": "lib", "name": "vectorcraft_ui_egui", "src": "crates/ui-egui/src/lib.rs", "nextestBinaryId": "vectorcraft-ui-egui" },
    { "package": "xtask", "kind": "bin", "name": "xtask", "src": "xtask/src/main.rs", "nextestBinaryId": "xtask::bin/xtask" }
  ],
  "nextestFilter": "package(=vectorcraft-ui-egui) | package(=xtask)",
  "doctestPackages": ["vectorcraft-ui-egui"]
}
```

## The contract

- **`mode: "FULL"` means run everything**, exactly as without DiffCI. A `reason` says why. Treat a non-zero
  exit, a missing or unreadable file, or a `schema` you do not know the same way.
- **`mode: "SELECTIVE"` means run the tests in `groups`**, with your wrapper's own flags, features and
  environment, unchanged. Each group is one Cargo invocation: `cargoTestArgs` is what `cargo` would be
  given, and `nextestFilter` is the same set of test binaries as a nextest filterset. The top-level
  `nextestFilter` is all groups together. An empty `packages` list means the change reaches no test target.
- **`targets`** lists every test target the groups run: for a package named whole, its lib, bin and
  integration targets, not only the files the change reached. Each has the package, Cargo `kind`, `name`,
  the source root `src` and nextest's binary id (`pkg`, `pkg::name`, `pkg::bin/name`), so a wrapper can
  build its own filter without parsing `cargo metadata`.
- **Doctests:** nextest does not run them. A nextest-based wrapper runs `cargo test --doc -p <name>` for
  each of `doctestPackages`, the libraries the selection tests whole.
- `packages` may include crates the change does not reach: when testing only the reached crates would
  build a shared dependency with fewer features than your full run, DiffCI adds the crates that keep those
  features, so every selected test is built as your full run builds it.
- **`reached`** is the same selection (`packages`, `targets`, `nextestFilter`, `doctestPackages`) without those
  added crates: only what the change reaches. If your wrapper builds every test in one Cargo command, it
  already has your full run's features, so run `reached` and skip the added crates. If it builds only the
  selected crates, use the top-level fields.
- A package named `NAME@VERSION` (a dependency shares its name) has no `nextestFilter`; use `cargoTestArgs`.

DiffCI vouches for what to test: the same graph, blockers and feature checks as its own commands. How the
tests run is your wrapper's. If your wrapper adds tests of its own (a lint pass, a corpus, a second build
with other features), decide for each whether it belongs to the selection or always runs.

`diffci observe` reports the hand-off too: when no runnable command exists because the repository tests through
a wrapper, its summary and the CI job summary say how many packages and test targets the change reaches
(`rustHandoff` in the JSON report: counts only, no names), instead of only "no runnable command".

## Builds with other features

Some wrappers build and test a crate a second time with other features, for example
`cargo test -p vectorcraft-text --no-default-features` to check a build without bundled fonts. DiffCI does not
need to know your feature sets to tell you when such a build can be skipped:

- **Run it when `mode` is `FULL`**, or when `reached.packages` names any package the build tests.
- **Skip it otherwise.** No package it tests is reached by the change, so it would rebuild unchanged code and
  rerun tests that cannot fail differently.

```sh
# The packages this feature build tests, as -p would name them.
FEATURE_BUILD='["vectorcraft-text"]'
# Skip only on a SELECTIVE selection that reaches none of them; anything else, including a
# missing or unreadable file, runs the build.
if jq -e --argjson pkgs "$FEATURE_BUILD" \
  '.schema == "diffci.rust-selection.v1" and .mode == "SELECTIVE" and (any(.reached.packages[]; IN($pkgs[])) | not)' \
  selection.json >/dev/null 2>&1; then
  echo "feature build skipped: the change reaches none of its packages"
else
  cargo test -p vectorcraft-text --no-default-features
fi
```

Why this is safe for any feature set:

- DiffCI builds its graph with every feature on (`cargo metadata --all-features`), so a dependency or a file that
  only one feature set compiles is still in the graph, and a change to it reaches the crates that use it.
- Cargo features only add code, and `#[cfg(feature = "...")]` and `#[cfg(not(feature = "..."))]` code sits in the
  same files as the rest of the crate, so a change to it reaches that crate like any other edit.
- A change to the dependencies or the code of a tested crate reaches it, whichever crate the change is in. A
  `Cargo.toml` edit that changes features, or any manifest edit DiffCI cannot narrow, makes the selection `FULL`.

Use `reached`, not the top-level `packages`: the crates DiffCI adds to keep your full run's features apply to
the full run's build, not to a build with other features. For a build that tests the whole workspace
(`--workspace --no-default-features`), run it whenever `reached.packages` is not empty.

## Checking that the runner applied it

`cargo nextest list --message-format json` (also on an archive, `--archive-file`) names every binary the
runner will run. Compare it with the selection:

```sh
cargo nextest list --archive-file tests.tar.zst --message-format json -E "$(jq -r .nextestFilter selection.json)" > list.json
npx @diffci.com/diffci check-rust-selection --selection selection.json --nextest-list list.json
```

`VERIFIED`: the runner runs exactly the selected binaries. `RAN_MORE`: it also runs others, which costs
time only. `MISSING`: a selected binary will not run, so do not trust that run (exit 1). A `FULL`
selection or an unreadable file exits 2: run everything.
