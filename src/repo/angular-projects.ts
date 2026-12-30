// SPDX-License-Identifier: MIT
/**
 * Angular CLI projects and how their tests run (issue #591).
 *
 * An Angular test needs `ng test`: the builder compiles the components and sets up the test environment, so
 * `vitest run` or `jasmine` on the same file fails on a correct change. This reads which project owns a test
 * file and which `ng test` commands the repository's test script runs.
 */
import { posix } from "node:path";
import ts from "typescript";

/** Builders whose `ng test` accepts one `--include` per file. */
const INCLUDE_BUILDERS = new Set(["@angular/build:unit-test", "@angular/build:karma", "@angular-devkit/build-angular:karma"]);

export interface AngularTestProject {
  name: string;
  /** Directory of the `angular.json`, "" for the repository root. */
  workspace: string;
  /** Repository-relative source root, which `ng test` searches for spec files. */
  sourceRoot?: string;
  /** The `test` target's builder; absent when the project has no `test` target. */
  builder?: string;
  /** The builder takes `--include`. */
  includes: boolean;
  /** The target's `include` and `exclude` globs, relative to the source root, when it sets them. */
  include?: string[];
  exclude?: string[];
  /** Options that turn coverage on, whose thresholds would fail a run of part of the suite. */
  coverage?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown): string[] | undefined => Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;

/** The projects every `angular.json` among `files` declares. An unreadable file declares none here; angular-setup.ts
 * reports it, and the plan is FULL. */
export function angularTestProjects(files: readonly string[], read: (path: string) => string | undefined): AngularTestProject[] {
  const found: AngularTestProject[] = [];
  for (const file of files.filter((path) => posix.basename(path) === "angular.json").sort()) {
    const text = read(file);
    const config: unknown = text === undefined ? undefined : ts.parseConfigFileTextToJson(file, text).config;
    if (!isObject(config) || !isObject(config.projects)) continue;
    const workspace = posix.dirname(file) === "." ? "" : posix.dirname(file);
    for (const [name, project] of Object.entries(config.projects)) {
      if (!isObject(project)) continue;
      const targets = isObject(project.architect) ? project.architect : isObject(project.targets) ? project.targets : {};
      const target = isObject(targets.test) ? targets.test : undefined;
      const builder = typeof target?.builder === "string" ? target.builder : undefined;
      const configurations = isObject(target?.configurations) ? Object.values(target.configurations) : [];
      const options = [target?.options, ...configurations].filter(isObject);
      const globs = (key: "include" | "exclude") => {
        const values = options.map((set) => set[key]).filter((value) => value !== undefined);
        // Globs that cannot be read match nothing, so the project's tests are not narrowed.
        return values.length ? { [key]: values.flatMap((value) => strings(value) ?? (key === "include" ? [] : ["**"])) } : {};
      };
      const coverage = ["coverage", "codeCoverage"].find((key) => options.some((set) => set[key] === true));
      found.push({
        name, workspace,
        ...(typeof project.sourceRoot === "string" ? { sourceRoot: posix.join(workspace, project.sourceRoot).replace(/\/+$/, "") } : {}),
        ...(builder ? { builder } : {}),
        includes: builder !== undefined && INCLUDE_BUILDERS.has(builder),
        ...globs("include"), ...globs("exclude"),
        ...(coverage ? { coverage: coverage === "coverage" ? "--coverage=false" : "--code-coverage=false" } : {}),
      });
    }
  }
  return found;
}

export interface AngularTestCall {
  /** The project the command names; absent runs every project with a `test` target. */
  project?: string;
  /** The script's own options, without the ones a selection sets itself. */
  options: string[];
}

const PLAIN_WORD = /^[\w@./:=,+%-]+$/;
/** Flags that take no value, so a project name may follow one. */
const SWITCH = /^--(?:no-[\w-]+|watch|coverage|code-coverage|source-map|progress|headless)$/;

/**
 * The `ng test` calls the `test` script makes, following `npm run` aliases: empty when it makes none, undefined
 * when one is written in a way DiffCI cannot repeat (an environment assignment, a quoted value, a pipe).
 */
export function angularTestCalls(scripts: Readonly<Record<string, string>>, projects: ReadonlySet<string>, name = "test", depth = 0): AngularTestCall[] | undefined {
  const script = scripts[name] ?? "";
  if (depth > 5) return undefined;
  const calls: AngularTestCall[] = [];
  for (const phase of script.split("&&").map((part) => part.trim())) {
    const alias = /^(?:npm|pnpm|yarn|bun) (?:run |run-script )?([\w:.-]+)$/.exec(phase)?.[1];
    if (alias !== undefined && alias !== name && scripts[alias] !== undefined) {
      const nested = angularTestCalls(scripts, projects, alias, depth + 1);
      if (!nested) return undefined;
      calls.push(...nested);
      continue;
    }
    if (!/(?:^|[\s/\\])ng(?:\.js)?\s+(?:test|t)(?=\s|$)/.test(phase)) continue;
    const words = phase.split(/\s+/);
    if (words[0] === "npx" || words[0] === "bunx") words.shift();
    else if (words[0] === "pnpm" && words[1] === "exec") words.splice(0, 2);
    else if ((words[0] === "pnpm" || words[0] === "yarn") && words[1] === "ng") words.shift();
    if (words.shift() !== "ng" || !words.every((word) => PLAIN_WORD.test(word))) return undefined;
    words.shift();
    const call: AngularTestCall = { options: [] };
    for (let index = 0; index < words.length; index++) {
      const word = words[index]!;
      if (!word.startsWith("-")) {
        // The project may be written after an option; anything else is that option's value.
        const previous = words[index - 1];
        if (call.project === undefined && (index === 0 || projects.has(word) && SWITCH.test(previous!))) call.project = word;
        else call.options.push(word);
        continue;
      }
      const [flag, inline] = word.split("=", 2) as [string, string | undefined];
      const value = inline ?? (words[index + 1]?.startsWith("-") === false ? words[index + 1] : undefined);
      if (flag === "--project" || flag === "--include") {
        if (value === undefined) return undefined;
        if (flag === "--project") call.project = value;
        else return undefined; // The script itself runs part of the suite.
        if (inline === undefined) index++;
      } else if (/^--(?:no-)?(?:watch|coverage|code-coverage)$/.test(flag)) {
        // A selection never watches, and a coverage threshold would fail it.
        if (inline === undefined && (value === "true" || value === "false")) index++;
      } else call.options.push(word);
    }
    calls.push(call);
  }
  return calls;
}
