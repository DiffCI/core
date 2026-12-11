// SPDX-License-Identifier: MIT

export type Platform = 'github' | 'gitlab';

export interface DiffciAvoidedComputeConfig {
  /** Runner preset: `github` (4 vCPU, 16 GB, PUE 1.16, 384 gCO2e/kWh) or `gitlab` (2 vCPU, 8 GB, PUE 1.09, 579 gCO2e/kWh). Default `github`. */
  platform?: Platform;
  vcpu?: number;
  'memory-gb'?: number;
  pue?: number;
  /** Location-based grid intensity in gCO2e/kWh. An input's `grid/carbon-intensity` overrides it. */
  'grid-carbon-intensity'?: number;
  /** CPU utilisation between 0 and 1. Default 0.5. */
  utilisation?: number;
}

export interface ResolvedConfig {
  platform: Platform;
  vcpu: number;
  memoryGb: number;
  pue: number;
  gridGramsPerKwh: number;
  utilisation: number;
}

export interface AvoidedComputeOutputs {
  'energy': number;
  'energy-low': number;
  'energy-high': number;
  'carbon-operational': number;
  'carbon-operational-low': number;
  'carbon-operational-high': number;
  'embodied-carbon': number;
  'carbon': number;
}

type ParameterMetadata = Record<string, { description: string; unit: string; 'aggregation-method': { time: string; component: string } }>;
type PluginParams = Record<string, any>;

export declare function DiffciAvoidedCompute(
  config?: DiffciAvoidedComputeConfig,
  parametersMetadata?: { inputs?: ParameterMetadata; outputs?: ParameterMetadata },
  mapping?: Record<string, string>,
): {
  metadata: { inputs: ParameterMetadata; outputs: ParameterMetadata };
  execute(inputs: PluginParams[]): Promise<PluginParams[]>;
};

export declare function resolveConfig(config?: DiffciAvoidedComputeConfig): ResolvedConfig;
export declare function modelAvoidedCompute(runnerSeconds: number, resolved: ResolvedConfig, gridGramsPerKwh?: number): AvoidedComputeOutputs;

export declare const CPU_COEFFICIENTS: Readonly<Record<'low' | 'high', { minWatts: number; maxWatts: number; source: string }>>;
export declare const PLATFORMS: Readonly<Record<Platform, { vcpu: number; memoryGb: number; pue: number; gridGramsPerKwh: number; sources: Record<string, string> }>>;
export declare const COEFFICIENTS: Readonly<{ utilisation: number; memoryWattsPerGb: number; embodiedGramsPerVcpuHour: number; sources: Record<string, string> }>;
export declare const METADATA: Readonly<{ inputs: ParameterMetadata; outputs: ParameterMetadata }>;
