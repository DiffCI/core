# The change plan (`diffci.gate-plan.v1`)

A change plan is DiffCI's decision for one commit range, written down before anything runs: which of the repository's gate checks run as written, are narrowed to the changed files or are skipped, and which tests are selected, each with a reason. It is the contract between the step that analyses a change and the step that enforces it, and it's open so other tools can produce or consume it.

- Schema: [`schemas/diffci.gate-plan.v1.schema.json`](schemas/diffci.gate-plan.v1.schema.json) (JSON Schema 2020-12)
- Written by `diffci gate --plan-out <file>`, read by `diffci gate --plan <file> --expect-head <sha>`

```json
{
  "schema": "diffci.gate-plan.v1",
  "diffci_version": "0.3.24",
  "range": { "base_sha": "4f1c…", "head_sha": "9a2e…", "source": "push-event" },
  "analysis": { "status": "OBSERVED", "mode": "SELECTIVE", "fallback_reasons": [], "duration_ms": 812 },
  "checks": [
    { "id": "lint", "kind": "lint", "decision": "NARROWED", "command": "npx --no-install eslint src/a.ts", "reason": "…" },
    { "id": "check[2]", "kind": "script", "decision": "SKIP", "command": "node scripts/docs.mjs", "reason": "…" }
  ],
  "tests": {
    "selection": "selected", "reason": "…", "tests_selected": 1, "tests_available": 4,
    "selected_commands": ["node --test src/a.test.js"]
  }
}
```

## Rules for consumers

A consumer that follows these rules never runs less than the repository's own gate would without a recorded reason.

1. **Check the identity.** Use a plan only if `schema` is `diffci.gate-plan.v1` and `range.head_sha` is the commit being gated. Otherwise ignore the plan and run the full gate.
2. **Unknown means run.** If `analysis.status` isn't `OBSERVED`, or `tests.selection` is `unavailable`, run the full test command. Never read a missing or failed analysis as "nothing affected".
3. **Respect the decision, keep the reason.** Run `RUN` checks as written and `NARROWED` checks with their `command`; don't run `SKIP` checks. Record each `reason` wherever you report the result, so every skip can be explained afterwards.
4. **Selected tests replace the full suite only when `selection` is `selected`.** Run `selected_commands` in order. `full` means run the full test command.
5. **Build and deploy decisions are optional to use.** `build[]` says `build` or `reuse` per build target, and `deploy.targets[]` says `deploy`, `reuse` or `skip` per deploy target, as `diffci deploy-plan` decides them. A consumer that does not promote artifacts ignores both and builds and deploys as before. `reuse` means promote the artifact whose published build key equals `key` (or `build_key`); if no such artifact is found, build. `skip` appears only when the plan was made for `--deploy-environment preview`; a production plan never skips a deploy.
6. **Ignore what you don't understand.** Producers may add fields within v1; consumers must ignore unknown fields. Removing or renaming a field, or changing what a value means, requires a new schema name (`diffci.gate-plan.v2`).

## Status

v1 is what DiffCI 0.3.21 and later write. Before Core 1.0 the field set may grow; anything that would break a consumer following the rules above gets a new schema name. `tests.selection_reasons` (which changed file selected each test, and how) was added in 0.3.26; each reason's `source` (`static`, `inferred` or `fallback`: how DiffCI knows that link) after 0.3.83. `enforcement` (whether the repository's enforce policy allows the plan to replace the full gate; written by `gate --plan-out --mode enforce`, and a plan without it is never enforced) was added in 0.3.78. `build` and `deploy` (build and deploy decisions with the build key, DiffCI/core#346 and #347) were added after 0.3.102; both are absent when the repository has no such target. A planned addition is promotion decisions.

Other DiffCI receipts, such as `diffci.verification.v1` from `diffci verify` and `diffci.gate.v1` from `diffci gate`, record what ran. They aren't specified here yet.
