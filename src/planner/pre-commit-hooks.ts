// SPDX-License-Identifier: MIT
/**
 * The root `.pre-commit-config.yaml` subset used for workflow checks (#330, item 1).
 *
 * A workflow's `pre-commit run --all-files` also runs the repository's formatters and fixers, so it is
 * never planned as written. Instead each hook that only reads the files it is given becomes its own
 * check, `pre-commit run <id> --all-files`, and a change can narrow it to `--files <changed files>`.
 *
 * THE RULE. A hook is planned only when its repository and id are known to be read-only:
 *
 *   - pre-commit/pre-commit-hooks hooks that never write, whatever their arguments (READ_ONLY);
 *   - astral-sh/ruff-pre-commit `ruff-format` with `--check` or `--diff`;
 *   - astral-sh/ruff-pre-commit `ruff` / `ruff-check` with `--no-fix` and `--no-fix-only`, because a
 *     project configuration can enable fixes on its own.
 *
 * A hook that overrides its entry, language, dependencies, stages, file passing or log file is not
 * planned. Neither is an id another hook shares through its `id` or `alias` unless that hook qualifies
 * too, since `pre-commit run <id>` runs all of them. Unknown top-level or repository keys, `local` and
 * `meta` repositories, and anything that does not parse add nothing for the whole file or that hook.
 */

import { parse } from "yaml";
import type { GateCheckKind } from "./pipeline-steps.js";

export const PRE_COMMIT_CONFIG = ".pre-commit-config.yaml";

const HOOKS_REPO = /^https:\/\/github\.com\/pre-commit\/pre-commit-hooks(?:\.git)?$/;
const RUFF_REPO = /^https:\/\/github\.com\/astral-sh\/ruff-pre-commit(?:\.git)?$/;

// pre-commit-hooks entries that only read the files they are given. Fixers (end-of-file-fixer,
// trailing-whitespace, mixed-line-ending, pretty-format-json, requirements-txt-fixer, ...), hooks that
// read the user's credentials (detect-aws-credentials) and hooks that depend on the current branch or
// staged state (no-commit-to-branch, forbid-new-submodules) are left to CI.
const READ_ONLY = new Set([
  "check-added-large-files", "check-ast", "check-builtin-literals", "check-case-conflict", "check-docstring-first",
  "check-executables-have-shebangs", "check-json", "check-merge-conflict", "check-shebang-scripts-are-executable",
  "check-symlinks", "check-toml", "check-vcs-permalinks", "check-xml", "check-yaml", "debug-statements", "detect-private-key",
]);

const TOP_KEYS = new Set(["repos", "fail_fast", "exclude", "files", "default_language_version", "minimum_pre_commit_version", "ci", "default_install_hook_types"]);
const REPO_KEYS = new Set(["repo", "rev", "hooks"]);
// File filters and display options. Everything else can change what runs or where it writes.
const HOOK_KEYS = new Set(["id", "name", "args", "files", "exclude", "types", "types_or", "exclude_types", "alias", "verbose", "require_serial", "language_version"]);
const HOOK_ID = /^[a-z0-9][a-z0-9_.-]*$/;
const SAFE_ARG = /^[\w./@:=,+-]+$/;
const WRITING_ARG = /^(?:--fix|--fix-only|--unsafe-fixes|--watch|--add-noqa|-o|--output-file|--output|--write|--autofix)(?:=|$)/;

export interface PreCommitHook {
  id: string;
  kind: GateCheckKind;
  /** Ruff reads repository configuration, so a configuration change can change its result for unchanged files. */
  readsConfiguration: boolean;
}

interface Hook { id: string; alias?: string; plan?: PreCommitHook }

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function hookPlan(repo: string, hook: Record<string, unknown>): PreCommitHook | undefined {
  const id = hook.id as string;
  if (!Object.keys(hook).every((key) => HOOK_KEYS.has(key))) return undefined;
  const args = hook.args ?? [];
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string" && SAFE_ARG.test(arg))) return undefined;
  if (HOOKS_REPO.test(repo)) return READ_ONLY.has(id) ? { id, kind: "lint", readsConfiguration: false } : undefined;
  if (!RUFF_REPO.test(repo) || args.some((arg) => WRITING_ARG.test(arg))) return undefined;
  if (id === "ruff-format") {
    return args.includes("--check") || args.includes("--diff") ? { id, kind: "format", readsConfiguration: true } : undefined;
  }
  if (id === "ruff" || id === "ruff-check") {
    return args.includes("--no-fix") && args.includes("--no-fix-only") ? { id, kind: "lint", readsConfiguration: true } : undefined;
  }
  return undefined;
}

/** The hooks `pre-commit run <id>` can run on its own as a read-only check, in configuration order. */
export function preCommitHooks(source: string | undefined): PreCommitHook[] {
  if (!source || source.length > 64 * 1024) return [];
  let config: Record<string, unknown> | undefined;
  try { config = record(parse(source)); } catch { return []; }
  if (!config || !Object.keys(config).every((key) => TOP_KEYS.has(key)) || !Array.isArray(config.repos)) return [];
  const hooks: Hook[] = [];
  for (const entry of config.repos) {
    const repo = record(entry);
    if (!repo || typeof repo.repo !== "string" || !Object.keys(repo).every((key) => REPO_KEYS.has(key)) || !Array.isArray(repo.hooks)) return [];
    for (const raw of repo.hooks) {
      const hook = record(raw);
      if (!hook || typeof hook.id !== "string") return [];
      const alias = typeof hook.alias === "string" ? hook.alias : undefined;
      hooks.push({ id: hook.id, alias, plan: HOOK_ID.test(hook.id) ? hookPlan(repo.repo, hook) : undefined });
    }
  }
  const planned: PreCommitHook[] = [];
  const seen = new Set<string>();
  for (const { plan } of hooks) {
    if (!plan || seen.has(plan.id)) continue;
    seen.add(plan.id);
    // `pre-commit run <id>` selects every hook whose id or alias is <id>.
    const selected = hooks.filter((hook) => hook.id === plan.id || hook.alias === plan.id);
    if (!selected.every((hook) => hook.plan !== undefined)) continue;
    planned.push({ ...plan, readsConfiguration: selected.some((hook) => hook.plan!.readsConfiguration) });
  }
  return planned;
}

// `pre-commit run --all-files` as a workflow writes it, with display options only.
const RUN_LINE = /^(?:uvx |pipx run )?pre-commit run((?: (?:--all-files|-a|--show-diff-on-failure|--color(?:=| )(?:always|never|auto)))+)$/;

export function preCommitRunLine(line: string): boolean {
  const options = RUN_LINE.exec(line.trim().replace(/\s+/g, " "))?.[1]?.trim().replace(/--color /, "--color=").split(" ");
  if (!options || new Set(options).size !== options.length) return false;
  return options.filter((option) => option === "--all-files" || option === "-a").length === 1;
}

/** `uses: pre-commit/action@v3...`, whose default arguments are `--all-files`. */
export function preCommitAction(uses: unknown, inputs: unknown): boolean {
  if (typeof uses !== "string" || !/^pre-commit\/action@v3(?:\.\d+\.\d+)?$/.test(uses)) return false;
  if (inputs === undefined) return true;
  const options = record(inputs);
  return options !== undefined && Object.keys(options).length === 1 && options.extra_args === "--all-files";
}
