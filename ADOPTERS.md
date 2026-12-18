# DiffCI adopters

Teams and projects that use DiffCI in their development or CI. Your entry helps other teams decide to try DiffCI, and it helps the project when it applies for funding.

## Add yourself

Open a pull request that adds a row to the table below. Keep the table in alphabetical order.

- **Organization**: your company, project or team name, linked to its website or repository.
- **How you use DiffCI**: one line, for example "Selective tests in GitHub Actions on our monorepo" or "Agents run `diffci verify` before every commit".
- **Since**: the month you started, as `YYYY-MM`.
- **Logo** (optional): a link to an SVG or PNG logo on a light background. With a logo, your organization can also appear in the "Used by" section of [diffci.com](https://diffci.com).

By opening the pull request, you confirm that you are allowed to list your organization here and that DiffCI may show its name and, if given, its logo on this page, in the Core README and on diffci.com. To remove or change your entry, open another pull request, or ask through the [contact form](https://diffci.com/contact) and the maintainers will do it.

DiffCI never adds an organization from usage data. Telemetry is described in [docs/telemetry.md](docs/telemetry.md), and repository names in it are never published.

## Adopters

| Organization | How you use DiffCI | Since | Logo |
| --- | --- | --- | --- |
| [DentalPresence](https://dentalpresence.in) | Maintainers' own production app: every staging build plans its tests with DiffCI and checks the plan against the full run behind it | 2026-09 | |
| [DiffCI Core](https://github.com/DiffCI/core) | Maintainers' own: CI runs only the tests DiffCI selects, with the full suite every night as the safety net | 2026-11 | |
| [DiffCI.com](https://diffci.com) | Maintainers' own: observe mode from September, and since November 28 its CI runs only the tests DiffCI selects on every push | 2026-09 | |

The first three rows are the maintainers' own projects ([dogfood record](https://diffci.com/case-studies/dogfood-record)). Yours would be the first from outside.

## Show the badge

Add this badge to your README to show that your changes are verified with DiffCI:

[![Verified with DiffCI](https://img.shields.io/endpoint?url=https%3A%2F%2Fdiffci.com%2Fbadges%2Fverified-with-diffci.json)](https://diffci.com/?ref=badge)

```markdown
[![Verified with DiffCI](https://img.shields.io/endpoint?url=https%3A%2F%2Fdiffci.com%2Fbadges%2Fverified-with-diffci.json)](https://diffci.com/?ref=badge)
```

The badge is static: it shows that your project uses DiffCI, not the result of any run.

## Sponsors

Adopters and sponsors are listed separately. Sponsors fund the project through [GitHub Sponsors](https://github.com/sponsors/DiffCI) and appear in the [Sponsors section of the README](README.md#sponsors) and on [diffci.com/sponsors](https://diffci.com/sponsors).
