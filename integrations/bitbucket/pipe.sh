#!/usr/bin/env bash
# The DiffCI pipe: works out the commits a Bitbucket pipeline is about, runs `diffci observe` on them and
# prints the summary. Every problem ends in finish(), which decides the exit code.
set +e -uo pipefail

DEFAULT_BRANCH="${DEFAULT_BRANCH:-main}"
OUTPUT_DIR="${OUTPUT_DIR:-}"
work="$(mktemp -d)"
out=""

finish() {
  if [ -n "$out" ]; then echo "$1" > "$out/diffci-status.txt"; fi
  echo "DiffCI observation: $1"
  if [ "$1" != "OBSERVED" ] && [ "${FAIL_ON_ERROR:-false}" = "true" ]; then exit 1; fi
  exit 0
}
refuse() {
  echo "DiffCI: $1" >&2
  finish ERROR
}

repo="$(cd "${BITBUCKET_CLONE_DIR:-.}" 2>/dev/null && pwd)" || refuse "the clone directory ${BITBUCKET_CLONE_DIR:-.} does not exist"
if [ "$(git -C "$repo" rev-parse --is-inside-work-tree 2>/dev/null)" != "true" ]; then
  refuse "$repo is not a git checkout; the step needs its clone (do not set clone: enabled: false)"
fi

if [ -n "$OUTPUT_DIR" ]; then
  if [[ "$OUTPUT_DIR" == /* ]] || [[ "/$OUTPUT_DIR/" == */../* ]]; then
    refuse "OUTPUT_DIR must be a path inside the clone, such as diffci-report"
  fi
fi
branch_pattern='^[A-Za-z0-9._/-]+$'
for name in "$DEFAULT_BRANCH" "${BITBUCKET_PR_DESTINATION_BRANCH:-$DEFAULT_BRANCH}"; do
  if [[ ! "$name" =~ $branch_pattern ]] || [[ "$name" == -* ]] || [[ "$name" == *..* ]]; then
    refuse "$name is not a branch name this pipe accepts"
  fi
done

head="$(git -C "$repo" rev-parse --verify --quiet 'HEAD^{commit}')" || refuse "HEAD could not be resolved"

# Fetching adds objects and one remote-tracking ref; it moves no branch, HEAD or file. Pipelines signs git
# requests through a proxy on the build host, which a pipe's container reaches as host.docker.internal.
fetch() {
  local origin="${BITBUCKET_GIT_HTTP_ORIGIN:-}"
  if [ -n "$origin" ]; then
    git -C "$repo" -c "http.$origin.proxy=http://host.docker.internal:29418/" fetch --quiet --no-tags "$@" 2>/dev/null && return 0
  fi
  GIT_TERMINAL_PROMPT=0 git -C "$repo" fetch --quiet --no-tags "$@" 2>/dev/null
}

# The merge base of the head with a commit or a branch of origin, deepening the clone when it is too short.
common=""
find_common() { # <commit, may be empty> <branch>
  local commit="$1" tracking="refs/remotes/origin/$2" refspec="+refs/heads/$2:refs/remotes/origin/$2"
  attempt() {
    local other
    for other in "$commit" "$tracking"; do
      [ -n "$other" ] || continue
      common="$(git -C "$repo" merge-base "$other^{commit}" "$head" 2>/dev/null)" && [ -n "$common" ] && return 0
    done
    return 1
  }
  attempt && return 0
  if [ "$(git -C "$repo" rev-parse --is-shallow-repository)" = "true" ]; then
    fetch --unshallow origin "$refspec"
  else
    fetch origin "$refspec"
  fi
  attempt
}

branch="${BITBUCKET_BRANCH:-}"
if [ -n "${BITBUCKET_PR_ID:-}" ]; then
  # Pipelines merges the destination into the source before the step, so from the destination to HEAD is
  # exactly what the pull request changes.
  find_common "${BITBUCKET_PR_DESTINATION_COMMIT:-}" "${BITBUCKET_PR_DESTINATION_BRANCH:-$DEFAULT_BRANCH}" \
    || refuse "the pull request's destination is not in this clone and could not be fetched; set clone: depth: full on the step"
  base="$common"
elif [ -n "$branch" ] && [ "$branch" != "$DEFAULT_BRANCH" ]; then
  # What a pull request from this branch would show. Never guess a shorter range: it would hide changes.
  find_common "" "$DEFAULT_BRANCH" \
    || refuse "$DEFAULT_BRANCH is not in this clone and could not be fetched; check DEFAULT_BRANCH, or run the pipe in a pull-requests pipeline"
  base="$common"
else
  base=""
fi
# The default branch or a tag (Bitbucket does not say what the previous pipeline built), or nothing new.
if [ -z "$base" ] || [ "$base" = "$head" ]; then
  base="$(git -C "$repo" rev-parse --verify --quiet "$head^")" \
    || refuse "the head commit has no parent in this clone, so there is no range to analyse; set clone: depth: full on the step"
fi
echo "DiffCI: comparing ${base:0:12}..${head:0:12}"

report="$work/diffci-observation.json"
summary="$work/diffci-summary.md"
args=(observe --no-send --repo "$repo" --base "$base" --head "$head" --out "$report" --summary-out "$summary")
if [ "${REDACT_PATHS:-false}" = "true" ]; then args+=(--redact-paths); fi
# An empty DO_NOT_TRACK is the variable's default, not a choice.
if [ -z "${DO_NOT_TRACK:-}" ]; then unset DO_NOT_TRACK; fi
(cd "$work" && CI=true DIFFCI_SURFACE=bitbucket-pipe diffci "${args[@]}") || echo "DiffCI: the CLI exited with an error" >&2

# Written only now, after the analysis, so the report is never part of what was analysed.
if [ -n "$OUTPUT_DIR" ]; then
  if mkdir -p "$repo/$OUTPUT_DIR"; then out="$repo/$OUTPUT_DIR"; else echo "DiffCI: could not create $OUTPUT_DIR" >&2; fi
fi
[ -f "$report" ] || finish ERROR
if [ -n "$out" ]; then cp "$report" "$out/"; fi
if [ -f "$summary" ]; then
  if [ -n "$out" ]; then cp "$summary" "$out/"; fi
  cat "$summary"
fi
finish "$(node -p 'require(process.argv[1]).status' "$report" 2>/dev/null || echo ERROR)"
