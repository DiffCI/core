# DiffCI avoided compute: Impact Framework plugin

A plugin for the Green Software Foundation's [Impact Framework](https://if.greensoftware.foundation/) (IF). It turns
CI runner time that [DiffCI](https://github.com/DiffCI/core) test selection avoided into **modelled** energy and
emissions, in IF's standard parameters, so the result can feed the `sci` builtin and the rest of an IF pipeline.

The figures are modelled from runner time, not measured. No hosted CI platform publishes per-job power data. Call them
"modelled", never "measured" or "saved", and publish the method below next to any figure you quote.

It ships inside the DiffCI CLI package, `@diffci.com/diffci`, as the export `@diffci.com/diffci/impact-framework`,
and is released with the CLI. It has no dependencies of its own. MIT licensed.

## Install and run

```sh
npm install @grnsft/if @diffci.com/diffci
npx if-run --manifest node_modules/@diffci.com/diffci/impact-framework/example.yml --output result
```

Install the CLI in the same project as IF (not only globally), so IF can resolve the plugin. In a manifest:

```yaml
initialize:
  plugins:
    diffci-github:
      method: DiffciAvoidedCompute
      path: '@diffci.com/diffci/impact-framework'
      config:
        platform: github
```

Tested with `@grnsft/if` 1.1.1 and 1.2.0. The [example manifest](example.yml) uses one plugin instance per runner type and
divides by CI runs with the `sci` builtin.

## Input

| Parameter | Unit | Meaning |
|---|---|---|
| `diffci/avoided-runner-seconds` | s | Runner time DiffCI avoided in the observation. It is negative when DiffCI selected more than the comparator; negatives are kept, not clipped. |
| `grid/carbon-intensity` (optional) | gCO2e/kWh | Grid intensity for the observation, for example from a carbon-intensity plugin. Overrides the config value. |

Where the avoided time comes from is up to you. State which comparator it is measured against: avoided time against the
full suite is larger than avoided time against path rules a team could write for free.

## Config

| Key | Default | Meaning |
|---|---|---|
| `platform` | `github` | Runner preset, `github` or `gitlab` (below). |
| `vcpu`, `memory-gb` | from preset | Runner size, for larger or self-hosted runners. |
| `pue` | from preset | Data-centre power usage effectiveness. |
| `grid-carbon-intensity` | from preset | Location-based grid intensity, gCO2e/kWh. |
| `utilisation` | `0.5` | CPU utilisation between 0 and 1. |

Unknown keys are rejected, so a typo does not silently fall back to a default.

## Outputs

| Parameter | Unit | Meaning |
|---|---|---|
| `energy` | kWh | Midpoint of the CPU coefficient range. |
| `energy-low`, `energy-high` | kWh | The two CPU coefficient sets. Quote the range with the midpoint. |
| `carbon-operational` (`-low`, `-high`) | gCO2e | `energy * grid intensity`, location-based. |
| `embodied-carbon` | gCO2e | Share of runner hardware manufacturing emissions for the avoided time (SCI "M"). |
| `carbon` | gCO2e | `carbon-operational + embodied-carbon`, the input the `sci` builtin divides by its functional unit. |
| `diffci/method` | none | A label saying the figures are modelled, with the preset and runner size used. |

All numeric outputs aggregate with `sum` over time and components.

IF's `time-sync` builtin sets `diffci/method` to `null`, because its aggregation method is `none`. The numbers
are not affected, but state that they are modelled wherever you publish time-synced output.

## Method

SCI = (E × I) + M per R ([SCI guide](https://sci-guide.greensoftware.foundation/)).

E per runner-hour = (vCPUs × (min W + utilisation × (max W − min W)) + memory GB × 0.392 W) × PUE.

| Input | Value | Source |
|---|---|---|
| CPU, low | 0.434–1.948 W per vCPU | SPECpower for the AMD EPYC 7763, as assumed for GitHub's 4-vCPU runner by [Saavedra et al. 2025](https://arxiv.org/abs/2510.26413) (preprint) |
| CPU, high | 0.78–3.76 W per vCPU | [Cloud Carbon Footprint](https://www.cloudcarbonfootprint.org/docs/methodology), Azure average |
| Memory | 0.392 W per GB | Cloud Carbon Footprint. About 40% of modelled runner power, and the weakest-sourced input |
| Embodied | 1.61 tCO2e per server over 4 years, 112 vCPUs | Davy 2021 via [Cloud Carbon Footprint](https://www.cloudcarbonfootprint.org/docs/embodied-emissions), as allocated by Saavedra et al. Dated |

| Preset | Runner | PUE | Grid (location-based) |
|---|---|---|---|
| `github` | 4 vCPU, 16 GB ([public-repository runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)) | 1.16 ([Microsoft FY25, Americas](https://datacenters.microsoft.com/sustainability/efficiency/)) | 384 g/kWh ([Ember, US 2025](https://ember-energy.org/countries-and-regions/united-states-of-america)). GitHub does not disclose runner regions |
| `gitlab` | 2 vCPU, 8 GB ([`saas-linux-small-amd64`](https://docs.gitlab.com/ci/runners/hosted_runners/linux/), the default) | 1.09 (Google fleet) | 579 g/kWh ([Google Cloud us-east1, 2025](https://github.com/GoogleCloudPlatform/region-carbon-info), not assured by Google) |

With the `github` preset one runner-hour models to about 13–18 Wh, 5–7 g CO2e operational and about 1.6 g embodied.

What the model leaves out:

- Water. There is no per-job data, so the plugin makes no water claim.
- Network, storage and the CI platform's control plane.
- Market-based emissions (after renewable certificates). Location-based is the conservative basis.
- Queueing effects. Avoided runner time is not always runner capacity someone else would have used.

To calibrate the model against your own runners, run [Eco CI](https://github.com/green-coding-solutions/eco-ci-energy-estimation)
(with `send-data: false` if the results should stay private) on a full run and a selected run of the same commit.

## Tests

The tests are in `packages/diffci-cli/tests/client/impact-framework.test.ts` and run with the CLI's `npm test`.
