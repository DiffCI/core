# How often did a change ship without its lockfile or schema dump?

```sh
npx @diffci.com/diffci@latest companion-scan path/to/clone
```

`diffci companion-scan` reads a local clone's history and counts the commits that changed dependencies without
updating the lockfile, or added a Rails migration without updating the schema dump, and how quickly the missing
file followed. These are the gaps the [companion checks](using-diffci.md#companion-checks) in `diffci verify`
warn about; the scan applies the same rules, through the same code, so a commit it flags is a commit verify
would have warned about. It gives you a number from your own history before you rely on the checks.

It uses read-only git only (`log`, `show`, `cat-file`, `rev-parse`): no network, no GitHub API, no token, and it
runs none of the repository's code. A shallow clone only covers the commits it has; fetch the history first
(`git fetch --shallow-since=<date>` or `--unshallow`).

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `<path>` | current directory | The clone to scan. The scan follows `HEAD`. |
| `--since YYYY-MM-DD` | 365 days ago | First committer date to check. |
| `--window-days <n>` | 14 | How far before or after a flagged commit a companion may land (1 to 365). |
| `--json` | off | Print the whole report as JSON (every finding with its commit SHA and identifiers) instead of the summary. |

## What it does

1. Lists the non-merge commits on `HEAD` since `--since`, each as a change from its first parent.
2. For each commit that touches a `package.json`, a `Gemfile` or a Rails migration, applies the companion rules
   (`STALE_LOCKFILE`, `SCHEMA_DUMP_NOT_UPDATED`). No other commit can trigger them. The repository's own
   `companions` setting is not applied: the scan measures every rule.
3. Gives each finding its identifiers: the dependency or gem names whose declaration changed, or the migration
   version (the digits the migration's file name starts with).
4. Looks for a companion within `--window-days` on either side: a commit that changed the matching file (the
   Gemfile's own `Gemfile.lock`; a JS lockfile in the manifest's directory or one above it; the `db/schema.rb`
   or `db/structure.sql` beside the migration) and whose diff names one of the identifiers. A later lockfile
   change that names none of them does not count.
   - Lockfile diffs are read with three lines of context, because the package name usually sits on the entry
     above the changed version line (`"node_modules/x": {`, `x@^1:`). The name counts on a changed line or on
     the entry enclosing one, not on an unchanged neighbouring entry.
   - A schema dump must add the migration version (`2024_01_02_030405` in `schema.rb`, `'20240102030405'` in
     `structure.sql`). Because `schema.rb` only records the newest version, a later dump whose
     `define(version:)` is at or past the migration's version also confirms it.
5. Classifies each finding by the nearest companion in time:

| Outcome | Meaning |
| --- | --- |
| **preceded** | An earlier commit in the window added the companion (the lockfile was committed first). A commit that also changed the same manifest, Gemfile or migration is a change of its own and does not count. |
| **confirmed** | A later commit in the window added it: the gap was real and someone fixed it. The delay is in days. |
| **none** | No commit in the window added a companion naming the same packages or migration version. |

## Reading the result

The summary has one row per rule (JS lockfiles, `Gemfile.lock`, schema dumps): flagged commits, findings,
preceded, confirmed, none, the median days from the flagged commit to the confirming one, and how many were
fixed within a day. Up to 30 findings follow, each with its commit, files, identifiers and outcome; `--json`
lists all of them.

- **Confirmed is the number that matters.** Each one is a commit that left the repository in a state someone
  had to repair: CI or a teammate's install failed, or the schema dump drifted. A check in the agent's loop
  would have caught it before the push.
- **None is not proof of a false alarm.** The companion may have landed outside the window, in a merge commit's
  own change, in a binary lockfile (`bun.lockb`, whose diff names nothing), or never: some repositories do not
  commit the dump they keep.
- **Authors are never recorded.** A match says only whether the companion came from the same author.

A private prototype of this scan over 13 public repositories (about 54,000 commits since 2025-06-01) flagged 31
lockfile and Rails schema-dump commits; 30 were confirmed by a later companion, most on the same day
([#393](https://github.com/DiffCI/core/issues/393)).
