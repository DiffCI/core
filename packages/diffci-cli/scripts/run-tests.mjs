// SPDX-License-Identifier: MIT
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function collect(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? collect(full) : entry.name.endsWith('.test.ts') ? [full] : [];
  });
}
const tests = collect(join(root, 'tests')).sort();
if (tests.length === 0) throw new Error('No tests found');
// CI_TEST_SHARD ("2/3") runs one shard of the files, so the slow Windows job is split across runners.
const shard = process.env.CI_TEST_SHARD;
if (shard && !/^\d+\/\d+$/.test(shard)) throw new Error(`CI_TEST_SHARD must look like 1/3, not ${JSON.stringify(shard)}`);
const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...(shard ? [`--test-shard=${shard}`] : []), ...tests], { cwd: root, stdio: 'inherit', env: { ...process.env, DO_NOT_TRACK: '1' } });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
