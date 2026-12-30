// SPDX-License-Identifier: MIT
import { readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tsImport } from 'tsx/esm/api';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function collect(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? collect(full) : entry.name.endsWith('.test.ts') ? [full] : [];
  });
}
const tests = collect(join(root, 'tests')).sort();
if (tests.length === 0) throw new Error('No tests found');
// CI_TEST_SHARD ("2/3") runs one shard of the files, so the slow Windows job is split across runners. The split is
// DiffCI's own (verify --shard), balanced by tests/shard-timings.json: milliseconds per file on GitHub's Windows
// runners, the average of two runs on 2026-12-30. An outdated file makes it less even; it never leaves a test out.
let files = tests;
const value = process.env.CI_TEST_SHARD;
if (value) {
  const { assignShards, parseShard, readTimings } = await tsImport('../src/client/test-shards.ts', import.meta.url);
  const shard = parseShard(value);
  if (!shard) throw new Error(`CI_TEST_SHARD must look like 1/3, not ${JSON.stringify(value)}`);
  const names = tests.map((file) => relative(root, file).replaceAll('\\', '/'));
  // Counted from the end: the longest file is in the first share, and the job of shard 1 also builds the package.
  files = assignShards(names, shard.total, readTimings(join(root, 'tests', 'shard-timings.json'))).at(-shard.index);
  if (files.length === 0) throw new Error(`No test files in shard ${value}`);
  console.log(`Shard ${value}: ${files.length} of ${tests.length} test files`);
}
const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files], { cwd: root, stdio: 'inherit', env: { ...process.env, DO_NOT_TRACK: '1' } });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
