/**
 * Where am I, and which two commits am I being asked about? (Phase 02, 2026-08-26.)
 *
 * Running inside someone else's CI means the commit range is not a parameter a human chose - it has to
 * be recovered from the environment, and the environment lies in specific, well-known ways:
 *
 *   - `actions/checkout` defaults to `fetch-depth: 1`. The base commit of a pull request is then simply
 *     absent from the local object store, and `git diff base..head` fails with a message about a bad
 *     revision that reads, to anyone who has not seen it before, like a DiffCI bug.
 *   - On a pull request, the checked-out HEAD is a MERGE commit GitHub created, not the head of the
 *     contributor's branch. Diffing HEAD^..HEAD there compares against the base branch tip, which is a
 *     different question from "what did this pull request change".
 *   - On the first push to a new branch, `event.before` is forty zeros. Treating that as a commit SHA
 *     produces an empty diff, and an empty diff reads downstream as "nothing changed, skip everything".
 *
 * Every one of those has the same shape: a plausible-looking range that answers the wrong question. So
 * this module resolves a range only when it can name where both ends came from and verify both exist
 * locally, and otherwise REFUSES with a reason that says what to change. It never falls back to a range
 * it had to guess.
 */
import { existsSync, readFileSync } from "node:fs";

/** Injected so tests can drive this without a real repository. Returns stdout, or a failure. */
/** `stderr` is only inspected, never reported: a failed fetch can print a remote URL with credentials. */
export type GitRunner = (args: string[]) => { ok: true; stdout: string } | { ok: false; error: string; stderr?: string };

export interface ObservationEnvironment {
  [key: string]: string | undefined;
}

export interface CiEnvironmentFacts {
  provider: "github-actions" | "gitlab-ci" | "azure-pipelines" | "local" | "unknown";
  ownerName?: string;
  providerRepositoryId?: string;
  defaultBranch?: string;
  runId?: string;
  runAttempt?: string;
  workflow?: string;
  job?: string;
  event?: string;
  ref?: string;
  syntheticTrigger?: boolean;
}

/** Triggers that carry no inherent "what changed" - a range for these would have to be invented. */
const SYNTHETIC_TRIGGERS = new Set(["schedule", "workflow_dispatch", "repository_dispatch", "release"]);

const ZERO_SHA = "0000000000000000000000000000000000000000";

export function readEventPayload(env: ObservationEnvironment): Record<string, unknown> | undefined {
  const path = env.GITHUB_EVENT_PATH;
  if (!path || !existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    // A malformed event payload is the runner's problem, not ours. Callers degrade to the flat
    // GITHUB_* variables, which is strictly less information but never wrong information.
    return undefined;
  }
}

function nested(record: Record<string, unknown> | undefined, ...keys: string[]): unknown {
  let current: unknown = record;
  for (const key of keys) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** GitLab pipeline sources with no change of their own to analyse (2026-11-05). */
const GITLAB_SYNTHETIC_SOURCES = new Set(["schedule", "web", "api", "trigger", "pipeline", "parent_pipeline", "chat", "webide"]);

function readGitlabEnvironment(env: ObservationEnvironment): CiEnvironmentFacts {
  const event = asString(env.CI_PIPELINE_SOURCE);
  return {
    provider: "gitlab-ci",
    ownerName: asString(env.CI_PROJECT_PATH),
    providerRepositoryId: asString(env.CI_PROJECT_ID),
    defaultBranch: asString(env.CI_DEFAULT_BRANCH),
    runId: asString(env.CI_PIPELINE_ID),
    workflow: asString(env.CI_CONFIG_PATH),
    job: asString(env.CI_JOB_NAME),
    event,
    ref: asString(env.CI_COMMIT_REF_NAME),
    syntheticTrigger: event !== undefined && GITLAB_SYNTHETIC_SOURCES.has(event),
  };
}

/** Azure Pipelines build reasons with no change of their own to analyse (2026-11-17). */
const AZURE_SYNTHETIC_REASONS = new Set(["Manual", "Schedule", "ResourceTrigger", "BuildCompletion"]);

/** Azure Pipelines sets `TF_BUILD=True` on every agent job. */
export function isAzurePipelines(env: ObservationEnvironment): boolean {
  return env.TF_BUILD?.toLowerCase() === "true";
}

function readAzureEnvironment(env: ObservationEnvironment): CiEnvironmentFacts {
  const event = asString(env.BUILD_REASON);
  return {
    provider: "azure-pipelines",
    ownerName: asString(env.BUILD_REPOSITORY_NAME),
    providerRepositoryId: asString(env.BUILD_REPOSITORY_ID),
    runId: asString(env.BUILD_BUILDID),
    runAttempt: asString(env.SYSTEM_JOBATTEMPT),
    workflow: asString(env.BUILD_DEFINITIONNAME),
    job: asString(env.SYSTEM_JOBDISPLAYNAME),
    event,
    ref: asString(env.BUILD_SOURCEBRANCH),
    syntheticTrigger: event !== undefined && AZURE_SYNTHETIC_REASONS.has(event),
  };
}

export function readCiEnvironment(env: ObservationEnvironment): CiEnvironmentFacts {
  if (env.GITLAB_CI === "true") return readGitlabEnvironment(env);
  if (isAzurePipelines(env)) return readAzureEnvironment(env);
  if (env.GITHUB_ACTIONS !== "true") {
    return { provider: env.CI === "true" ? "unknown" : "local" };
  }
  const payload = readEventPayload(env);
  const event = asString(env.GITHUB_EVENT_NAME);
  return {
    provider: "github-actions",
    ownerName: asString(env.GITHUB_REPOSITORY),
    providerRepositoryId: asString(env.GITHUB_REPOSITORY_ID),
    defaultBranch:
      asString(nested(payload, "repository", "default_branch")) ?? asString(env.GITHUB_DEFAULT_BRANCH),
    runId: asString(env.GITHUB_RUN_ID),
    runAttempt: asString(env.GITHUB_RUN_ATTEMPT),
    workflow: asString(env.GITHUB_WORKFLOW),
    job: asString(env.GITHUB_JOB),
    event,
    ref: asString(env.GITHUB_REF),
    syntheticTrigger: event !== undefined && SYNTHETIC_TRIGGERS.has(event),
  };
}

export interface ResolvedCommitRange {
  baseSha: string;
  headSha: string;
  source: "explicit-flags" | "pull-request-event" | "push-event" | "head-parent";
  mergeBaseSha?: string;
}

export type CommitRangeResolution =
  | { ok: true; range: ResolvedCommitRange }
  | { ok: false; reason: string };

export interface ResolveCommitRangeOptions {
  env: ObservationEnvironment;
  git: GitRunner;
  /** --base / --head. When either is given, both must be, and neither is second-guessed. */
  baseOverride?: string;
  headOverride?: string;
}

function commitExists(git: GitRunner, sha: string): boolean {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) return false;
  return git(["cat-file", "-e", `${sha}^{commit}`]).ok;
}

/**
 * `--verify <rev>^{commit}` rather than a bare `rev-parse`: a bare rev-parse hands back any
 * well-formed 40-character hex string unchanged, whether or not that commit exists in this clone. A
 * `--base` naming a commit the shallow checkout does not have would then sail through here and fail
 * three stages later, as a delta error, which reads like a DiffCI defect rather than a missing fetch.
 */
function resolveSha(git: GitRunner, rev: string): string | undefined {
  const result = git(["rev-parse", "--verify", `${rev}^{commit}`]);
  return result.ok ? result.stdout.trim() || undefined : undefined;
}

function mergeBase(git: GitRunner, a: string, b: string): string | undefined {
  const result = git(["merge-base", a, b]);
  return result.ok ? result.stdout.trim() || undefined : undefined;
}

/**
 * The base for a push that created its branch (2026-11-18). There is no `before`, and the head's parent
 * covers only the last of the commits the push brought, so a change made earlier in the same push was
 * never analysed. The commits the new branch adds are the ones not on the default branch, so the merge
 * base with the default branch's remote-tracking ref is the base - the same range a pull request from the
 * branch would get. Undefined when that ref is not in this checkout, or the head is already on it (nothing
 * new to compare), and the caller then falls back to the labelled `head-parent` range.
 */
function branchCreationBase(git: GitRunner, headSha: string, defaultBranch: string | undefined): string | undefined {
  if (!defaultBranch || !/^[A-Za-z0-9._/-]+$/.test(defaultBranch) || defaultBranch.startsWith("-") || defaultBranch.includes("..")) {
    return undefined;
  }
  const tip = resolveSha(git, `refs/remotes/origin/${defaultBranch}`);
  if (!tip) return undefined;
  const common = mergeBase(git, tip, headSha);
  return common && common !== headSha && commitExists(git, common) ? common : undefined;
}

/** The one sentence every "commit missing locally" refusal ends with, so the fix is never a guess. */
const DEEPEN_HINT =
  "the commit is not in this checkout - add `fetch-depth: 0` to the actions/checkout step in the job that runs DiffCI (this does not affect any other job)";

/** GitLab clones 20 commits deep by default, so a long merge request loses its base (2026-11-05). */
const GITLAB_DEEPEN_HINT =
  "the commit is not in this checkout - set `GIT_DEPTH: \"0\"` in the variables of the job that runs DiffCI (this does not affect any other job)";

/** Azure Pipelines checks out shallow (`fetchDepth: 1`) by default in pipelines created since 2022. */
const AZURE_DEEPEN_HINT =
  "the commit is not in this checkout - set `fetchDepth: 0` on the `checkout` step of the job that runs DiffCI (this does not affect any other job)";

/** For a path that is not a git checkout: where the checkout is, not how deep it is (#278). */
function notACheckoutHint(env: ObservationEnvironment): string {
  if (env.GITHUB_ACTIONS === "true") {
    return "set the DiffCI Action's `repository-path` (or `--repo`) to the directory actions/checkout cloned into - its `path:` when the checkout step sets one";
  }
  if (env.GITLAB_CI === "true") return "run DiffCI in the cloned project directory, or pass `--repo` with that directory";
  if (isAzurePipelines(env)) return "set the DiffCIObserve task's `repositoryPath` (or `--repo`) to the directory the `checkout` step cloned into - its `path:` when it sets one";
  return "pass `--repo` with the directory of a git checkout";
}

function deepenHint(env: ObservationEnvironment): string {
  if (env.GITLAB_CI === "true") return GITLAB_DEEPEN_HINT;
  return isAzurePipelines(env) ? AZURE_DEEPEN_HINT : DEEPEN_HINT;
}

/**
 * Azure Pipelines (2026-11-17), for the DiffCIObserve task and the CLI run directly in a pipeline.
 *
 *   - A pull request build checks out a merge commit Azure created (`refs/pull/<n>/merge`), like GitHub's
 *     merge ref. Its second parent is the source head (`System.PullRequest.SourceCommitId`) and its first
 *     parent the target branch tip the merge was made against. The range is the merge base of the two up
 *     to the source head, so commits that reached the target branch since are not counted.
 *   - Push builds (`IndividualCI`, `BatchedCI`) carry no "before" commit, so the head's parent is used and
 *     labelled `head-parent`: a batched build with several commits is described by its last commit only.
 *
 * Returns undefined for build reasons with no range (manual, schedule, ...), which take the generic
 * HEAD^ path with `syntheticTrigger` recorded.
 */
function resolveAzureRange(env: ObservationEnvironment, git: GitRunner): CommitRangeResolution | undefined {
  const hint = AZURE_DEEPEN_HINT;
  const reason = env.BUILD_REASON;

  if (reason === "PullRequest") {
    const secondParent = resolveSha(git, "HEAD^2");
    const headSha = asString(env.SYSTEM_PULLREQUEST_SOURCECOMMITID) ?? secondParent;
    if (!headSha) return { ok: false, reason: "pull request build carried no System.PullRequest.SourceCommitId and HEAD is not a merge commit" };
    if (!commitExists(git, headSha)) {
      return { ok: false, reason: `pull request head ${headSha.slice(0, 12)} is not present locally: ${hint}` };
    }
    // The target tip: the merge commit's first parent when its second parent is the source head, else
    // the fetched target branch.
    let targetTip = secondParent === headSha ? resolveSha(git, "HEAD^1") : undefined;
    const targetBranch = asString(env.SYSTEM_PULLREQUEST_TARGETBRANCH)?.replace(/^refs\/heads\//, "");
    if (!targetTip && targetBranch) targetTip = resolveSha(git, `refs/remotes/origin/${targetBranch}`);
    if (!targetTip) {
      return { ok: false, reason: `the pull request's target branch${targetBranch ? ` ${targetBranch}` : ""} is not present locally: ${hint}` };
    }
    const common = mergeBase(git, targetTip, headSha);
    if (!common) return { ok: false, reason: `no merge base between the pull request head and its target branch in this checkout: ${hint}` };
    return { ok: true, range: { baseSha: common, headSha, source: "pull-request-event", mergeBaseSha: common !== targetTip ? common : undefined } };
  }

  if (reason === "IndividualCI" || reason === "BatchedCI") {
    const headSha = asString(env.BUILD_SOURCEVERSION) ?? resolveSha(git, "HEAD");
    if (!headSha) return { ok: false, reason: "could not determine the head commit of this build" };
    const parent = resolveSha(git, `${headSha}^`);
    if (!parent) return { ok: false, reason: `the head commit has no parent in this checkout: ${hint}` };
    return { ok: true, range: { baseSha: parent, headSha, source: "head-parent" } };
  }

  return undefined;
}

/**
 * GitLab's version of the GitHub event handling below (2026-11-05). The traps have different names:
 *
 *   - In a merged-results pipeline `CI_COMMIT_SHA` is a merge commit GitLab created, like GitHub's
 *     merge ref. The source branch head is `CI_MERGE_REQUEST_SOURCE_BRANCH_SHA`, which GitLab sets
 *     only in merged-results pipelines; in a plain merge request pipeline `CI_COMMIT_SHA` is the head.
 *   - `CI_COMMIT_BEFORE_SHA` is forty zeros in every merge request pipeline and on a branch's first
 *     push, so it is read only for pushes and never trusted when zero.
 *
 * Returns undefined for pipeline sources that carry no range (schedule, web, api, ...), which then
 * take the generic HEAD^ path with `syntheticTrigger` recorded, exactly as a GitHub schedule does.
 */
function resolveGitlabRange(env: ObservationEnvironment, git: GitRunner): CommitRangeResolution | undefined {
  const hint = GITLAB_DEEPEN_HINT;
  const source = env.CI_PIPELINE_SOURCE;

  if (source === "merge_request_event") {
    const headSha = asString(env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA) ?? asString(env.CI_COMMIT_SHA);
    const baseSha = asString(env.CI_MERGE_REQUEST_DIFF_BASE_SHA);
    if (!headSha || !baseSha) {
      return { ok: false, reason: "merge request pipeline carried no CI_MERGE_REQUEST_DIFF_BASE_SHA or head commit" };
    }
    if (!commitExists(git, headSha)) {
      return { ok: false, reason: `merge request head ${headSha.slice(0, 12)} is not present locally: ${hint}` };
    }
    if (!commitExists(git, baseSha)) {
      return { ok: false, reason: `merge request base ${baseSha.slice(0, 12)} is not present locally: ${hint}` };
    }
    // The diff base is already the merge base when the pipeline was created. Recomputing it guards
    // against a retried job whose source branch was rebased since; a different answer is recorded.
    const common = mergeBase(git, baseSha, headSha);
    return {
      ok: true,
      range: {
        baseSha: common ?? baseSha,
        headSha,
        source: "pull-request-event",
        mergeBaseSha: common && common !== baseSha ? common : undefined,
      },
    };
  }

  if (source === "push") {
    const headSha = asString(env.CI_COMMIT_SHA) ?? resolveSha(git, "HEAD");
    if (!headSha) return { ok: false, reason: "could not determine the head commit of this push" };
    const before = asString(env.CI_COMMIT_BEFORE_SHA);
    if (before && before !== ZERO_SHA && commitExists(git, before)) {
      return { ok: true, range: { baseSha: before, headSha, source: "push-event" } };
    }
    if (before === ZERO_SHA || before === undefined) {
      const common = branchCreationBase(git, headSha, asString(env.CI_DEFAULT_BRANCH));
      if (common) return { ok: true, range: { baseSha: common, headSha, source: "push-event", mergeBaseSha: common } };
    }
    const parent = resolveSha(git, `${headSha}^`);
    if (!parent) {
      return {
        ok: false,
        reason: before === ZERO_SHA || before === undefined
          ? `this push created the branch and its head commit has no parent in this checkout: ${hint}`
          : `no usable base commit for this push: ${hint}`,
      };
    }
    return { ok: true, range: { baseSha: parent, headSha, source: "head-parent" } };
  }

  return undefined;
}

/**
 * Shallow CI clones (2026-11-08). `actions/checkout` fetches one commit and GitLab twenty, so the base
 * commit is usually missing, and every new user had to learn `fetch-depth: 0` or `GIT_DEPTH: "0"` before
 * DiffCI said anything. The Action already fetched the history itself (v0.3.36); the CLI does the same
 * here, so a CLI step needs no setting either.
 *
 * Only in CI, only when the clone is shallow, and only after a range failed to resolve: a local clone is
 * never fetched into, and a deep enough checkout costs nothing. Fetching adds commits to the object store
 * and moves no ref, HEAD or file, so the checkout DiffCI observes is unchanged. When the fetch fails
 * (a checkout that kept no credentials, as with `persist-credentials: false`), the refusal keeps its
 * `fetch-depth: 0` hint and says why the fetch failed.
 */
export function resolveCommitRangeFetchingHistory(options: ResolveCommitRangeOptions): CommitRangeResolution {
  return recoverForcePushBase(options, resolveFetchingShallowHistory(options));
}

/**
 * The commit a CI push event says the branch pointed at before the push: GitHub's `before`, GitLab's
 * `CI_COMMIT_BEFORE_SHA`. Undefined outside a push, and for the forty zeros of a branch's first push.
 */
export function pushBeforeSha(env: ObservationEnvironment): string | undefined {
  let before: string | undefined;
  if (env.GITLAB_CI === "true") {
    before = env.CI_PIPELINE_SOURCE === "push" ? asString(env.CI_COMMIT_BEFORE_SHA) : undefined;
  } else if (env.GITHUB_ACTIONS === "true" && env.GITHUB_EVENT_NAME === "push") {
    before = asString(nested(readEventPayload(env), "before"));
  }
  return before && /^[0-9a-f]{40}$/i.test(before) && before !== ZERO_SHA ? before : undefined;
}

/**
 * Force pushes, direct pushes to main included (2026-12-17). A force push leaves `before` on no branch, so
 * even a full-history checkout lacks it, and the range fell back to the head's parent: a rewritten push of
 * several commits was analysed on its last commit only. The old commit is still on the server, and GitHub
 * and GitLab serve it by SHA, so it is fetched (into the object store only, moving no ref) and the range
 * resolved again from it. When the fetch fails the labelled `head-parent` range stands, as before.
 */
function recoverForcePushBase(options: ResolveCommitRangeOptions, resolved: CommitRangeResolution): CommitRangeResolution {
  if (!resolved.ok || resolved.range.source !== "head-parent") return resolved;
  const { env, git } = options;
  const before = pushBeforeSha(env);
  if (!before || commitExists(git, before)) return resolved;
  if (!git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", before]).ok) return resolved;
  const again = resolveCommitRange(options);
  return again.ok && again.range.source === "push-event" ? again : resolved;
}

function resolveFetchingShallowHistory(options: ResolveCommitRangeOptions): CommitRangeResolution {
  const first = resolveCommitRange(options);
  if (first.ok) return first;
  const { env, git } = options;
  // A path that is not a git checkout at all (#278): no history depth fixes that, so the deepen hint
  // would send the user the wrong way. Name the setting that points DiffCI at the checkout instead.
  const inside = git(["rev-parse", "--is-inside-work-tree"]);
  // Only git saying so means "not a checkout": dubious ownership or a missing git binary fail differently.
  if (!inside.ok && !/not a git repository/i.test(inside.stderr ?? "")) return first;
  if (!inside.ok || inside.stdout.trim() !== "true") return { ok: false, reason: `this path is not a git checkout: ${notACheckoutHint(env)}` };
  if (env.GITHUB_ACTIONS !== "true" && env.GITLAB_CI !== "true" && !isAzurePipelines(env)) return first;
  const shallow = git(["rev-parse", "--is-shallow-repository"]);
  if (!shallow.ok || shallow.stdout.trim() !== "true") return first;
  const fetched = git(["fetch", "--quiet", "--no-tags", "--unshallow", "origin"]);
  if (!fetched.ok) return { ok: false, reason: `${first.reason} (fetching the full history failed: ${fetched.error})` };
  return resolveCommitRange(options);
}

export function resolveCommitRange(options: ResolveCommitRangeOptions): CommitRangeResolution {
  const { env, git, baseOverride, headOverride } = options;

  if (baseOverride !== undefined || headOverride !== undefined) {
    if (baseOverride === undefined || headOverride === undefined) {
      return { ok: false, reason: "--base and --head must be given together" };
    }
    const base = resolveSha(git, baseOverride);
    const head = resolveSha(git, headOverride);
    if (!base) return { ok: false, reason: `base revision ${baseOverride} could not be resolved: ${deepenHint(env)}` };
    if (!head) return { ok: false, reason: `head revision ${headOverride} could not be resolved: ${deepenHint(env)}` };
    return { ok: true, range: { baseSha: base, headSha: head, source: "explicit-flags" } };
  }

  if (env.GITLAB_CI === "true") {
    const gitlab = resolveGitlabRange(env, git);
    if (gitlab) return gitlab;
  }

  if (isAzurePipelines(env)) {
    const azure = resolveAzureRange(env, git);
    if (azure) return azure;
  }

  const payload = readEventPayload(env);
  const event = env.GITHUB_EVENT_NAME;

  if (event === "pull_request" || event === "pull_request_target") {
    const headSha = asString(nested(payload, "pull_request", "head", "sha"));
    const baseSha = asString(nested(payload, "pull_request", "base", "sha"));
    if (!headSha || !baseSha) {
      return { ok: false, reason: "pull_request event payload carried no head/base SHA" };
    }
    if (!commitExists(git, headSha)) {
      return {
        ok: false,
        reason: `pull request head ${headSha.slice(0, 12)} is not present locally: ${DEEPEN_HINT}`,
      };
    }
    if (!commitExists(git, baseSha)) {
      return {
        ok: false,
        reason: `pull request base ${baseSha.slice(0, 12)} is not present locally: ${DEEPEN_HINT}`,
      };
    }
    // GitHub's base.sha is the base branch tip as of the event. When the branch has moved on since,
    // diffing from it attributes other people's commits to this pull request, so the merge base is
    // used when git can compute one - and the fact that it was used is recorded, not hidden.
    const common = mergeBase(git, baseSha, headSha);
    const effectiveBase = common ?? baseSha;
    return {
      ok: true,
      range: {
        baseSha: effectiveBase,
        headSha,
        source: "pull-request-event",
        mergeBaseSha: common && common !== baseSha ? common : undefined,
      },
    };
  }

  if (event === "push") {
    const headSha = asString(env.GITHUB_SHA) ?? resolveSha(git, "HEAD");
    if (!headSha) return { ok: false, reason: "could not determine the head commit of this push" };
    const before = asString(nested(payload, "before"));
    if (before && before !== ZERO_SHA && commitExists(git, before)) {
      return { ok: true, range: { baseSha: before, headSha, source: "push-event" } };
    }
    // A branch's first push has no `before`. Its merge base with the default branch covers every commit
    // the push brought; only when that cannot be computed is the head's own parent used, labelled as
    // such - it answers "what did this commit change", not "what did this push change".
    if (before === ZERO_SHA) {
      const defaultBranch = asString(nested(payload, "repository", "default_branch")) ?? asString(env.GITHUB_DEFAULT_BRANCH);
      const common = branchCreationBase(git, headSha, defaultBranch);
      if (common) return { ok: true, range: { baseSha: common, headSha, source: "push-event", mergeBaseSha: common } };
    }
    const parent = resolveSha(git, `${headSha}^`);
    if (!parent) {
      return {
        ok: false,
        reason:
          before === ZERO_SHA
            ? `this push created the branch and its head commit has no parent in this checkout: ${DEEPEN_HINT}`
            : `no usable base commit for this push: ${DEEPEN_HINT}`,
      };
    }
    return { ok: true, range: { baseSha: parent, headSha, source: "head-parent" } };
  }

  const head = resolveSha(git, "HEAD");
  if (!head) return { ok: false, reason: "not a git repository, or HEAD could not be resolved" };
  const parent = resolveSha(git, "HEAD^");
  if (!parent) {
    return {
      ok: false,
      reason: `HEAD has no parent commit in this checkout, so there is no range to analyse: ${deepenHint(env)}`,
    };
  }
  return { ok: true, range: { baseSha: parent, headSha: head, source: "head-parent" } };
}
