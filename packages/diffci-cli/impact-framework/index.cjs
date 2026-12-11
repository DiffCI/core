// SPDX-License-Identifier: MIT
'use strict';

// Impact Framework plugin: modelled energy and emissions for CI runner time that DiffCI's test selection avoided.
// Every figure is MODELLED from runner time, not metered: no hosted CI platform publishes per-job power data.
// Say "modelled", never "measured" or "saved", and publish the method and coefficients with any figure.
// No dependencies: the Impact Framework loads a plugin as `(config, parameterMetadata, mapping) => { metadata, execute }`.
// Shipped in @diffci.com/diffci as the export `@diffci.com/diffci/impact-framework`. CommonJS because IF loads plugins
// with require(). The coefficients mirror the DiffCI CI energy model; change both together.

/** Watts per vCPU at 0% and 100% utilisation. The two sets bracket the CPU term, the model's largest uncertainty. */
const CPU_COEFFICIENTS = Object.freeze({
  /** SPECpower for the AMD EPYC 7763 (Azure Dadsv5), which Saavedra et al. 2025 assume is behind GitHub's 4-vCPU runner. */
  low: Object.freeze({ minWatts: 0.434, maxWatts: 1.948, source: 'https://arxiv.org/abs/2510.26413 (Saavedra et al. 2025, preprint)' }),
  /** Cloud Carbon Footprint's average across Azure's processor mix. */
  high: Object.freeze({ minWatts: 0.78, maxWatts: 3.76, source: 'https://www.cloudcarbonfootprint.org/docs/methodology' }),
});

/**
 * Runner presets. Grid factors are location-based (the grid the data centre draws from), not market-based (after renewable
 * certificates), so they are the conservative basis. GitHub does not disclose its runner regions: standard Linux jobs run on
 * Azure or AWS and Windows on Azure, in the US. GitLab.com runs Linux jobs on Google Cloud us-east1.
 */
const PLATFORMS = Object.freeze({
  github: Object.freeze({
    vcpu: 4,
    memoryGb: 16,
    pue: 1.16,
    gridGramsPerKwh: 384,
    sources: Object.freeze({
      runner: 'https://docs.github.com/en/actions/reference/runners/github-hosted-runners (public repositories: 4 vCPU, 16 GB)',
      pue: 'https://datacenters.microsoft.com/sustainability/efficiency/ (Microsoft FY25, Americas 1.16)',
      grid: 'https://ember-energy.org/countries-and-regions/united-states-of-america (US power sector 2025, 384 gCO2e/kWh)',
    }),
  }),
  gitlab: Object.freeze({
    vcpu: 2,
    memoryGb: 8,
    pue: 1.09,
    gridGramsPerKwh: 579,
    sources: Object.freeze({
      runner: 'https://docs.gitlab.com/ci/runners/hosted_runners/linux/ (saas-linux-small-amd64: 2 vCPU, 8 GB)',
      pue: 'https://blog.google/company-news/outreach-and-initiatives/sustainability/2026-environmental-report/ (Google fleet overhead 0.09)',
      grid: 'https://raw.githubusercontent.com/GoogleCloudPlatform/region-carbon-info/main/data/yearly/2025.csv (us-east1 579.44 g, 2025, not assured by Google)',
    }),
  }),
});

const COEFFICIENTS = Object.freeze({
  utilisation: 0.5,
  /** Cloud Carbon Footprint, all clouds: watts per GB of memory. About 40% of modelled runner power, weakly sourced. */
  memoryWattsPerGb: 0.392,
  /**
   * Embodied (manufacturing) emissions, the SCI "M" term: 1.61 tCO2e per server over 4 years, shared by 112 vCPUs
   * (Davy 2021 via Cloud Carbon Footprint, as allocated by Saavedra et al. 2025). Dated; reported separately.
   */
  embodiedGramsPerVcpuHour: 1_610_790 / (4 * 8760) / 112,
  sources: Object.freeze({
    memory: 'https://www.cloudcarbonfootprint.org/docs/methodology (0.392 W per GB)',
    embodied: 'https://www.cloudcarbonfootprint.org/docs/embodied-emissions and https://arxiv.org/abs/2510.26413',
    method: 'https://sci-guide.greensoftware.foundation/ (SCI = (E * I) + M per R)',
  }),
});

const INPUT = 'diffci/avoided-runner-seconds';
const GRID_INPUT = 'grid/carbon-intensity';
const sum = Object.freeze({ time: 'sum', component: 'sum' });
const none = Object.freeze({ time: 'none', component: 'none' });

const METADATA = Object.freeze({
  inputs: {
    [INPUT]: { description: 'CI runner time that DiffCI test selection avoided in this observation (negative when it selected more than the comparator)', unit: 's', 'aggregation-method': sum },
    [GRID_INPUT]: { description: 'optional grid carbon intensity for this observation; overrides the config value', unit: 'gCO2e/kWh', 'aggregation-method': { time: 'avg', component: 'avg' } },
  },
  outputs: {
    'energy': { description: 'modelled runner energy avoided, midpoint of the CPU coefficient range', unit: 'kWh', 'aggregation-method': sum },
    'energy-low': { description: 'modelled runner energy avoided, low CPU coefficients', unit: 'kWh', 'aggregation-method': sum },
    'energy-high': { description: 'modelled runner energy avoided, high CPU coefficients', unit: 'kWh', 'aggregation-method': sum },
    'carbon-operational': { description: 'modelled location-based operational emissions avoided (energy * grid intensity)', unit: 'gCO2e', 'aggregation-method': sum },
    'carbon-operational-low': { description: 'carbon-operational with low CPU coefficients', unit: 'gCO2e', 'aggregation-method': sum },
    'carbon-operational-high': { description: 'carbon-operational with high CPU coefficients', unit: 'gCO2e', 'aggregation-method': sum },
    'embodied-carbon': { description: 'modelled share of runner hardware manufacturing emissions for the avoided time', unit: 'gCO2e', 'aggregation-method': sum },
    'carbon': { description: 'carbon-operational + embodied-carbon', unit: 'gCO2e', 'aggregation-method': sum },
    'diffci/method': { description: 'label stating the figures are modelled, with the platform preset used', unit: 'none', 'aggregation-method': none },
  },
});

class DiffciConfigError extends Error { constructor(message) { super(message); this.name = 'ConfigError'; } }
class DiffciInputError extends Error { constructor(message) { super(message); this.name = 'InputValidationError'; } }

const CONFIG_KEYS = new Set(['platform', 'vcpu', 'memory-gb', 'pue', 'grid-carbon-intensity', 'utilisation']);

function positive(config, key, fallback) {
  const value = config[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new DiffciConfigError(`DiffciAvoidedCompute: config "${key}" must be a positive number.`);
  return value;
}

/** Resolve a manifest config into the numbers the model uses. Throws a ConfigError on anything unknown or invalid. */
function resolveConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new DiffciConfigError('DiffciAvoidedCompute: config must be a map.');
  for (const key of Object.keys(config)) if (!CONFIG_KEYS.has(key)) throw new DiffciConfigError(`DiffciAvoidedCompute: unknown config "${key}". Allowed: ${[...CONFIG_KEYS].join(', ')}.`);
  const platformName = config.platform ?? 'github';
  const platform = PLATFORMS[platformName];
  if (!platform) throw new DiffciConfigError(`DiffciAvoidedCompute: config "platform" must be one of ${Object.keys(PLATFORMS).join(', ')}.`);
  const utilisation = positive(config, 'utilisation', COEFFICIENTS.utilisation);
  if (utilisation > 1) throw new DiffciConfigError('DiffciAvoidedCompute: config "utilisation" must be at most 1.');
  return {
    platform: platformName,
    vcpu: positive(config, 'vcpu', platform.vcpu),
    memoryGb: positive(config, 'memory-gb', platform.memoryGb),
    pue: positive(config, 'pue', platform.pue),
    gridGramsPerKwh: positive(config, 'grid-carbon-intensity', platform.gridGramsPerKwh),
    utilisation,
  };
}

/** Modelled energy and emissions for `runnerSeconds` of one runner. Negative input stays negative; nothing is rounded. */
function modelAvoidedCompute(runnerSeconds, resolved, gridGramsPerKwh = resolved.gridGramsPerKwh) {
  const hours = runnerSeconds / 3600;
  const watts = cpu => (resolved.vcpu * (cpu.minWatts + resolved.utilisation * (cpu.maxWatts - cpu.minWatts)) + resolved.memoryGb * COEFFICIENTS.memoryWattsPerGb) * resolved.pue;
  const low = (watts(CPU_COEFFICIENTS.low) * hours) / 1000;
  const high = (watts(CPU_COEFFICIENTS.high) * hours) / 1000;
  const central = (low + high) / 2;
  const operational = central * gridGramsPerKwh;
  const embodied = hours * resolved.vcpu * COEFFICIENTS.embodiedGramsPerVcpuHour;
  return {
    'energy': central,
    'energy-low': low,
    'energy-high': high,
    'carbon-operational': operational,
    'carbon-operational-low': low * gridGramsPerKwh,
    'carbon-operational-high': high * gridGramsPerKwh,
    'embodied-carbon': embodied,
    'carbon': operational + embodied,
  };
}

/** Impact Framework plugin factory, referenced in a manifest as `method: DiffciAvoidedCompute`. */
function DiffciAvoidedCompute(config, parametersMetadata, _mapping) {
  // IF 1.x no longer supports node-level config: initialise one plugin instance per runner type instead.
  const resolved = resolveConfig(config ?? {});
  const label = `modelled from runner time (${resolved.platform} preset, ${resolved.vcpu} vCPU, ${resolved.memoryGb} GB, PUE ${resolved.pue}), not measured`;
  return {
    metadata: {
      inputs: { ...METADATA.inputs, ...(parametersMetadata && parametersMetadata.inputs) },
      outputs: (parametersMetadata && parametersMetadata.outputs) || METADATA.outputs,
    },
    async execute(inputs) {
      if (!Array.isArray(inputs)) throw new DiffciInputError('DiffciAvoidedCompute: inputs must be an array.');
      return inputs.map((input, index) => {
        const seconds = input[INPUT];
        if (typeof seconds !== 'number' || !Number.isFinite(seconds)) throw new DiffciInputError(`DiffciAvoidedCompute: input ${index} needs a finite number "${INPUT}".`);
        let grid = resolved.gridGramsPerKwh;
        if (input[GRID_INPUT] !== undefined) {
          grid = input[GRID_INPUT];
          if (typeof grid !== 'number' || !Number.isFinite(grid) || grid < 0) throw new DiffciInputError(`DiffciAvoidedCompute: input ${index} "${GRID_INPUT}" must be a non-negative number.`);
        }
        return { ...input, ...modelAvoidedCompute(seconds, resolved, grid), 'diffci/method': label };
      });
    },
  };
}

module.exports = { DiffciAvoidedCompute, modelAvoidedCompute, resolveConfig, CPU_COEFFICIENTS, PLATFORMS, COEFFICIENTS, METADATA };
