// SPDX-License-Identifier: MIT
import type { RepositoryProfile } from "../repo/types.js";
import type { RustTestSelection, SelectiveTestCommandGroup, SelectiveTestCommandPlan } from "./test-command.js";

/** Cargo target names are literal arguments, not paths, globs, package specs or shell fragments. */
const literalName = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
/** A package is its name, or NAME@VERSION when a dependency shares the name (adapters/rust.ts). */
const packageSpec = /^[A-Za-z0-9_][A-Za-z0-9_-]*(?:@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)?$/;

/** nextest's binary id for a Cargo target (`pkg`, `pkg::name`, `pkg::bin/name`, `pkg::example/name`). */
function binaryId(pkg: string, kind: string, name: string): string {
  if (kind === "lib") return pkg;
  if (kind === "test") return `${pkg}::${name}`;
  return `${pkg}::${kind}/${name}`;
}

/** The selection a repository's own test wrapper runs (DiffCI/core#412: Storytold tests through
 * `cargo xtask ci` and nextest archives). A whole-package group is `package(=name)`, which runs that
 * package's lib, bin and integration tests; named targets are `binary_id(=...)`. */
function describeSelection(groups: readonly SelectiveTestCommandGroup[], targets: NonNullable<RepositoryProfile["rustTestTargets"]>, packages: NonNullable<RepositoryProfile["rustTestPackages"]>): Omit<RustTestSelection, "reached"> {
  const named = (spec: string) => !spec.includes("@");
  const selectionGroups = groups.map(group => {
    const args = group.commandSpec.args;
    const groupPackages = args.flatMap((arg, index) => args[index - 1] === "-p" ? [arg] : []);
    const flagged = args.flatMap((arg, index) => /^--(?:test|bench|example)$/.test(args[index - 1] ?? "") ? [[args[index - 1]!.slice(2), arg] as const] : []);
    const filter = !groupPackages.every(named) ? undefined
      : flagged.length ? flagged.map(([kind, name]) => `binary_id(=${binaryId(groupPackages[0]!, kind, name)})`).join(" | ")
      : groupPackages.map(pkg => `package(=${pkg})`).join(" | ");
    return { label: group.label, packages: groupPackages, cargoTestArgs: [...args], ...(filter ? { nextestFilter: filter } : {}), paths: [...group.paths] };
  });
  // Targets each group runs: a whole-package group runs every lib, bin and integration target of its
  // packages (not only the selected roots); the others run exactly the targets they name.
  const ran = new Map<string, NonNullable<RustTestSelection["targets"]>[number]>();
  const add = (path: string) => {
    const target = targets[path], pkg = packages[path];
    if (!target || pkg === undefined) return;
    ran.set(path, { package: pkg, kind: target.kind, name: target.name, src: path, nextestBinaryId: binaryId(pkg, target.kind, target.name) });
  };
  for (const group of groups) {
    if (group.runnerId !== "cargo:test:packages") { group.paths.forEach(add); continue; }
    const whole = new Set(group.commandSpec.args.flatMap((arg, index) => group.commandSpec.args[index - 1] === "-p" ? [arg] : []));
    for (const path of Object.keys(targets)) if (whole.has(packages[path] ?? "") && ["lib", "bin", "test"].includes(targets[path]!.kind)) add(path);
  }
  const filters = selectionGroups.map(group => group.nextestFilter);
  const whole = groups.find(group => group.runnerId === "cargo:test:packages");
  const doctestPackages = whole ? [...new Set(whole.paths.filter(path => targets[path]?.kind === "lib").map(path => packages[path]!))].sort() : [];
  return {
    packages: [...new Set(selectionGroups.flatMap(group => group.packages))].sort(),
    groups: selectionGroups,
    targets: [...ran.values()].sort((a, b) => a.package.localeCompare(b.package) || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.src.localeCompare(b.src)),
    ...(filters.every(filter => filter !== undefined) ? { nextestFilter: filters.map(filter => filters.length > 1 ? `(${filter})` : filter).join(" | ") } : {}),
    doctestPackages,
  };
}

/** The selection with and without the crates added for the full run's features (`reached`): a wrapper
 * that builds every test in one Cargo command already has those features and can run just `reached`. */
function rustSelectionOf(groups: readonly SelectiveTestCommandGroup[], reachedGroups: readonly SelectiveTestCommandGroup[], targets: NonNullable<RepositoryProfile["rustTestTargets"]>, packages: NonNullable<RepositoryProfile["rustTestPackages"]>): RustTestSelection {
  const reached = describeSelection(reachedGroups, targets, packages);
  return {
    ...describeSelection(groups, targets, packages),
    reached: { packages: reached.packages, targets: reached.targets, ...(reached.nextestFilter !== undefined ? { nextestFilter: reached.nextestFilter } : {}), doctestPackages: reached.doctestPackages },
  };
}

/** Only the Rust adapter may attest that the repository's invocation is reproducible. Missing
 * evidence (including old cached profiles) must never become a guessed default test command.
 * Without it the selection still comes back as `rustSelection` beside the refusal, once every other
 * check has passed: the repository's own wrapper may run those targets its way. */
export function planRustTestCommands(profile: RepositoryProfile, selectedPaths: readonly string[]): SelectiveTestCommandPlan {
  const paths = [...new Set(selectedPaths)].sort();
  const refuse = (refusalReason: string, rustSelection?: RustTestSelection): SelectiveTestCommandPlan =>
    ({ commands: [], groups: [], unroutedPaths: paths, refusalReason, ...(rustSelection ? { rustSelection } : {}) });
  if (!paths.length) return { commands: [], groups: [], unroutedPaths: [] };
  if (paths.some(path => !path.endsWith(".rs"))) return refuse("Mixed Rust selective execution requires separate CI jobs");
  if (!profile.adapters?.some(adapter => adapter.id === "rust")) return refuse("Rust tests require verified plain cargo test invocation evidence");
  const blockers = [...(profile.adapterBlockers ?? []), ...profile.adapters.flatMap(adapter => adapter.blockers)];
  if (blockers.length) return refuse(blockers.join("; "));
  const packages = profile.rustTestPackages ?? {};
  const targets = profile.rustTestTargets ?? {};
  const known = new Set(profile.testFilePaths);
  for (const path of paths) {
    if (!known.has(path) || !Object.hasOwn(packages, path) || !Object.hasOwn(targets, path)) {
      return refuse("Rust tests require verified Cargo package and target metadata");
    }
    const target = targets[path]!;
    if (!packageSpec.test(packages[path]!) || !literalName.test(target.name)
      || !["lib", "bin", "test", "bench", "example"].includes(target.kind)) {
      return refuse("Invalid Cargo package or test target");
    }
  }
  // A target with `required-features` runs only when Cargo enables those features for its package.
  // Naming it (`--test name`) makes Cargo fail instead of skipping it, so its package stays whole:
  // `cargo test -p name` runs exactly the targets the full run runs for that package.
  const gated = new Set(paths.filter(path => targets[path]!.requiredFeatures !== undefined).map(path => packages[path]!));
  for (const path of paths) {
    const required = targets[path]!.requiredFeatures;
    if (required !== undefined && (!Array.isArray(required) || !required.length || required.some(feature => typeof feature !== "string"))) {
      return refuse("Invalid Cargo package or test target");
    }
  }
  const groups: SelectiveTestCommandGroup[] = [];
  const cratePackages: string[] = [];
  const cratePaths: string[] = [];
  for (const pkg of [...new Set(paths.map(path => packages[path]!))].sort()) {
    const owned = paths.filter(path => packages[path] === pkg);
    if (gated.has(pkg)) { cratePackages.push(pkg); cratePaths.push(...owned); continue; }
    const ordinary = owned.filter(path => ["lib", "bin", "test"].includes(targets[path]!.kind));
    if (ordinary.length) {
      // A crate unit-test root represents the whole crate, including doctests. Do not narrow it to
      // --lib/--bin, which would silently omit doctests. Integration-only selections are literal
      // Cargo target names (including explicitly named targets), never filename-derived guesses.
      const integrationOnly = ordinary.every(path => targets[path]!.kind === "test");
      if (!integrationOnly) { cratePackages.push(pkg); cratePaths.push(...ordinary); }
      else {
        const names = [...new Set(ordinary.map(path => targets[path]!.name))].sort();
        const commandSpec = { executable: "cargo", args: ["test", "-p", pkg, ...names.flatMap(name => ["--test", name])] };
        groups.push({ runnerId: `cargo:test:${pkg}`, label: `Cargo tests (${pkg})`, paths: ordinary, commandSpec });
      }
    }
    // These targets are not all run by plain `cargo test`. Keep them explicit instead of assuming
    // a package-wide invocation covers every target reported by Cargo metadata.
    for (const kind of ["bench", "example"] as const) {
      const selected = owned.filter(path => targets[path]!.kind === kind);
      if (!selected.length) continue;
      const names = [...new Set(selected.map(path => targets[path]!.name))].sort();
      const commandSpec = { executable: "cargo", args: ["test", "-p", pkg, ...names.flatMap(name => [`--${kind}`, name])] };
      groups.push({ runnerId: `cargo:test:${pkg}:${kind}`, label: `Cargo ${kind} tests (${pkg})`, paths: selected, commandSpec });
    }
  }
  if (cratePackages.length) {
    // Keep selected crate suites in one Cargo invocation. The adapter separately
    // refuses feature unification that depends on unselected workspace members.
    const commandSpec = { executable: "cargo", args: ["test", ...cratePackages.flatMap(pkg => ["-p", pkg])] };
    groups.unshift({ runnerId: "cargo:test:packages", label: "Cargo package tests", paths: cratePaths.sort(), commandSpec });
  }
  // What the change reaches, before crates are added for features.
  const reachedGroups = groups.map(group => ({ ...group, commandSpec: { ...group.commandSpec, args: [...group.commandSpec.args] } }));
  // Each command is its own Cargo invocation, so each must resolve every package's features exactly
  // as the full `cargo test` does (see rustFeatureCoverage in adapters/rust.ts).
  const coverage = profile.rustFeatureCoverage;
  if (!coverage) return refuse("Rust tests require verified Cargo feature resolution");
  const uncovered = (selected: ReadonlySet<string>) => [...selected].sort().flatMap(pkg => coverage.deficits[pkg] ?? [])
    .find(dependency => !coverage.units.some(unit => unit.covers.includes(dependency) && unit.crates.every(name => selected.has(name))));
  // When testing only the selected crates would build a shared dependency with fewer features than
  // the full run, add the tested crates of the smallest unit Cargo resolved with the full run's
  // features. Features only grow with the crates selected and never exceed the full run's, so the
  // larger command still builds that dependency exactly as the full run does; it runs more tests
  // than selected, but fewer than the full run. Each round adds a crate, so this ends.
  const widen = (start: readonly string[], usable: (unit: { crates: string[] }) => boolean): Set<string> => {
    const selected = new Set(start);
    for (let missing = uncovered(selected); missing !== undefined; missing = uncovered(selected)) {
      const extra = (unit: { crates: string[] }) => unit.crates.filter(name => !selected.has(name)).length;
      const unit = coverage.units.filter(candidate => candidate.covers.includes(missing!) && candidate.crates.every(name => packageSpec.test(name)) && usable(candidate))
        .sort((a, b) => extra(a) - extra(b) || a.crates.join(" ").localeCompare(b.crates.join(" ")))[0];
      if (!unit) break;
      for (const name of unit.crates) selected.add(name);
    }
    return selected;
  };
  const packageGroup = groups.find(group => group.runnerId === "cargo:test:packages");
  if (packageGroup) {
    const selected = widen(cratePackages, () => true);
    const added = [...selected].filter(name => !cratePackages.includes(name)).sort();
    if (added.length) {
      packageGroup.commandSpec = { executable: "cargo", args: ["test", ...[...selected].sort().flatMap(pkg => ["-p", pkg])] };
      packageGroup.label = `Cargo package tests (with ${added.join(", ")} for the full run's features)`;
    }
  }
  // Commands that name targets (`-p crate --test it`) face the same feature check, so they widen
  // the same way. Extra crates join the `-p` list after the selected crate and only supply features:
  // Cargo resolves features for every `-p` crate before it filters targets, and a target name that
  // no extra crate has is simply not run there. An extra crate with a same-named target gated by
  // `required-features` would make Cargo fail on that name, so units with one are not used.
  const gatedNames = (crate: string, flagged: ReadonlyArray<readonly [string, string]>) => Object.entries(targets).some(([path, target]) =>
    packages[path] === crate && target.requiredFeatures !== undefined && flagged.some(([kind, name]) => target.kind === kind && target.name === name));
  for (const group of groups) {
    if (group === packageGroup) continue;
    const args = group.commandSpec.args;
    const own = args.flatMap((arg, index) => args[index - 1] === "-p" ? [arg] : []);
    const flagged = args.flatMap((arg, index) => /^--(?:test|bench|example)$/.test(args[index - 1] ?? "") ? [[args[index - 1]!.slice(2), arg] as const] : []);
    const selected = widen(own, unit => unit.crates.every(name => own.includes(name) || !gatedNames(name, flagged)));
    const added = [...selected].filter(name => !own.includes(name)).sort();
    if (!added.length) continue;
    const rest = args.filter((arg, index) => index > 0 && arg !== "-p" && args[index - 1] !== "-p");
    group.commandSpec = { executable: "cargo", args: ["test", ...[...own, ...added].flatMap(pkg => ["-p", pkg]), ...rest] };
    group.label = group.label.replace(/\)$/, `, with ${added.join(", ")} for the full run's features)`);
  }
  for (const group of groups) {
    const args = group.commandSpec.args;
    const selected = new Set(args.flatMap((arg, index) => args[index - 1] === "-p" ? [arg] : []));
    for (const pkg of selected) {
      for (const dependency of coverage.deficits[pkg] ?? []) {
        if (!coverage.units.some(unit => unit.covers.includes(dependency) && unit.crates.every(name => selected.has(name)))) {
          return refuse(`Selected Cargo crates would build ${dependency} with different features than the full cargo test; full validation required`);
        }
      }
    }
  }
  const rustSelection = rustSelectionOf(groups, reachedGroups, targets, packages);
  // The commands themselves stand in for the repository's own invocation, so they need its evidence.
  const invocation = profile.rustTestInvocation;
  if (invocation === undefined) return refuse("Rust tests require verified plain cargo test invocation evidence", rustSelection);
  // A wrapper or lifecycle phase cannot be replaced by Cargo just because Cargo also appears in CI.
  const scripts = Object.entries(profile.packageJson.scripts).filter(([name, command]) =>
    /^(?:pretest|posttest|test)(?::|$)/.test(name) || /\b(?:cargo|nextest|just)\b/.test(command));
  // Each script must be one of the commands the evidence was built from, nothing else.
  const own = invocation === "cargo test" ? ["cargo test"] : invocation === "cargo nextest" ? ["cargo nextest run"] : ["cargo nextest run", "cargo test --doc"];
  if (scripts.some(([, command]) => !own.includes(command.trim()))) {
    return refuse("Rust test wrappers, scripts and Cargo options require full validation", rustSelection);
  }
  if (invocation === "cargo test") return { commands: groups.map(group => group.commandSpec), groups, unroutedPaths: [], rustSelection };
  // The repository runs `cargo nextest run`: the same package and target selection, run by nextest. It
  // runs no doctests, so they come back only when the repository runs them (`cargo test --doc`), for the
  // libraries the selection tests whole.
  const nextestGroups = groups.map(group => ({ ...group, commandSpec: { executable: "cargo", args: ["nextest", "run", ...group.commandSpec.args.slice(1)] } }));
  if (invocation === "cargo nextest and doctests" && rustSelection.doctestPackages.length) {
    const libraries = new Set(rustSelection.doctestPackages);
    nextestGroups.push({
      runnerId: "cargo:doctest", label: "Cargo doctests",
      paths: paths.filter(path => targets[path]?.kind === "lib" && libraries.has(packages[path]!)),
      commandSpec: { executable: "cargo", args: ["test", "--doc", ...rustSelection.doctestPackages.flatMap(pkg => ["-p", pkg])] },
    });
  }
  return { commands: nextestGroups.map(group => group.commandSpec), groups: nextestGroups, unroutedPaths: [], rustSelection };
}
