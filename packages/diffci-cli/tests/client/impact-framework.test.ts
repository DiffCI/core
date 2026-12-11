// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DiffciAvoidedCompute, resolveConfig, modelAvoidedCompute, METADATA } from '../../impact-framework/index.cjs';

const close = (actual: number, expected: number, digits = 3) => assert.equal(Number(actual.toFixed(digits)), Number(expected.toFixed(digits)));

test('one GitHub runner-hour matches the published method (13-18 Wh, about 5-7 g operational)', async () => {
  const [out] = await DiffciAvoidedCompute({}).execute([{ 'diffci/avoided-runner-seconds': 3600 }]);
  // low: (4 * (0.434 + 0.5 * 1.514) + 16 * 0.392) * 1.16 = 12.802 W; high: (4 * (0.78 + 0.5 * 2.98) + 6.272) * 1.16 = 17.808 W
  close(out['energy-low'], 0.012802, 6);
  close(out['energy-high'], 0.017808, 6);
  close(out.energy, (0.012802 + 0.017808) / 2, 6);
  close(out['carbon-operational'], out.energy * 384, 6);
  close(out['embodied-carbon'], (1_610_790 / (4 * 8760) / 112) * 4, 6);
  close(out.carbon, out['carbon-operational'] + out['embodied-carbon'], 9);
  assert.ok(out['carbon-operational'] > 5 && out['carbon-operational'] < 7);
  assert.match(out['diffci/method'], /^modelled .*github preset.*not measured$/);
});

test('negative avoided time stays negative, so a worse-than-comparator result is not hidden', async () => {
  const [out] = await DiffciAvoidedCompute({}).execute([{ 'diffci/avoided-runner-seconds': -1800 }]);
  assert.ok(out.energy < 0 && out.carbon < 0 && out['embodied-carbon'] < 0);
});

test('inputs are passed through and other fields are kept', async () => {
  const input = { timestamp: '2026-12-08T00:00:00Z', duration: 86400, 'diffci/avoided-runner-seconds': 0, 'diffci/runs': 3 };
  const [out] = await DiffciAvoidedCompute({}).execute([input]);
  assert.equal(out.timestamp, input.timestamp);
  assert.equal(out['diffci/runs'], 3);
  assert.equal(out.energy, 0);
});

test('gitlab preset uses the 2 vCPU / 8 GB runner, PUE 1.09 and 579 g', () => {
  assert.deepEqual(resolveConfig({ platform: 'gitlab' }), { platform: 'gitlab', vcpu: 2, memoryGb: 8, pue: 1.09, gridGramsPerKwh: 579, utilisation: 0.5 });
});

test('config overrides and an input grid intensity take precedence', async () => {
  const plugin = DiffciAvoidedCompute({ vcpu: 8, 'memory-gb': 32, pue: 1.2, 'grid-carbon-intensity': 100 });
  const [plain, carbonAware] = await plugin.execute([
    { 'diffci/avoided-runner-seconds': 3600 },
    { 'diffci/avoided-runner-seconds': 3600, 'grid/carbon-intensity': 50 },
  ]);
  close(plain['carbon-operational'], plain.energy * 100, 9);
  close(carbonAware['carbon-operational'], carbonAware.energy * 50, 9);
  close(plain.energy, modelAvoidedCompute(3600, resolveConfig({ vcpu: 8, 'memory-gb': 32, pue: 1.2 })).energy, 12);
});

test('a gitlab instance labels its preset', async () => {
  const [gitlab] = await DiffciAvoidedCompute({ platform: 'gitlab' }).execute([{ 'diffci/avoided-runner-seconds': 3600 }]);
  close(gitlab.energy, modelAvoidedCompute(3600, resolveConfig({ platform: 'gitlab' })).energy, 12);
  close(gitlab['carbon-operational'], gitlab.energy * 579, 9);
  assert.match(gitlab['diffci/method'], /gitlab preset, 2 vCPU, 8 GB, PUE 1.09/);
});

test('invalid config and inputs are rejected with IF error names', async () => {
  assert.throws(() => DiffciAvoidedCompute({ platform: 'azure' } as any), { name: 'ConfigError' });
  assert.throws(() => DiffciAvoidedCompute({ vcpus: 4 } as any), { name: 'ConfigError', message: /unknown config "vcpus"/ });
  assert.throws(() => DiffciAvoidedCompute({ pue: 0 }), { name: 'ConfigError' });
  assert.throws(() => DiffciAvoidedCompute({ utilisation: 1.5 }), { name: 'ConfigError' });
  const plugin = DiffciAvoidedCompute();
  await assert.rejects(plugin.execute([{}]), { name: 'InputValidationError' });
  await assert.rejects(plugin.execute([{ 'diffci/avoided-runner-seconds': '3600' }]), { name: 'InputValidationError' });
  await assert.rejects(plugin.execute([{ 'diffci/avoided-runner-seconds': 1, 'grid/carbon-intensity': -1 }]), { name: 'InputValidationError' });
});

test('metadata declares every output with sum aggregation, and parameter-metadata can override it', () => {
  const plugin = DiffciAvoidedCompute();
  for (const key of ['energy', 'carbon-operational', 'embodied-carbon', 'carbon']) assert.deepEqual(plugin.metadata.outputs[key]['aggregation-method'], { time: 'sum', component: 'sum' });
  assert.equal(plugin.metadata.inputs['diffci/avoided-runner-seconds'].unit, 's');
  const custom = { energy: { description: 'x', unit: 'kWh', 'aggregation-method': { time: 'sum', component: 'sum' } } };
  assert.equal(DiffciAvoidedCompute({}, { outputs: custom }).metadata.outputs, custom);
  assert.ok(Object.isFrozen(METADATA));
});

test('the Impact Framework can require the plugin by its package export path', () => {
  // IF loads plugins with require(path); this resolves the export the manifest names, as an installed package would.
  const require = createRequire(import.meta.url);
  const resolved = require.resolve('@diffci.com/diffci/impact-framework');
  assert.equal(resolved, fileURLToPath(new URL('../../impact-framework/index.cjs', import.meta.url)));
  assert.equal(typeof require('@diffci.com/diffci/impact-framework').DiffciAvoidedCompute, 'function');
});
