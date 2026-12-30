// SPDX-License-Identifier: MIT
import { readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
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
const value = process.env.CI_TEST_SHARD;
if (value) await runShard(value);
else {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...tests], { cwd: root, stdio: 'inherit', env: { ...process.env, DO_NOT_TRACK: '1' } });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

async function runShard(value) {
  const { assignShards, parseShard, readTimings } = await tsImport('../src/client/test-shards.ts', import.meta.url);
  const shard = parseShard(value);
  if (!shard) throw new Error(`CI_TEST_SHARD must look like 1/3, not ${JSON.stringify(value)}`);
  const timings = readTimings(join(root, 'tests', 'shard-timings.json'));
  // The job of shard 1 also builds and smoke-tests the package, about 75 s in which it could run three test files at
  // a time. That work takes a place in the split, and the share it lands in is shard 1.
  const packaging = '(package build and smoke test)';
  timings.files[packaging] = 200_000;
  const names = tests.map((file) => relative(root, file).replaceAll('\\', '/'));
  const shares = assignShards([...names, packaging], shard.total, timings);
  shares.sort((a, b) => Number(b.includes(packaging)) - Number(a.includes(packaging)));
  // Longest first, a file without a time before all: node --test would start them in name order, and the longest
  // file then ended long after the others. Only node:test's run() keeps the order it is given.
  const weight = (file) => timings.files[file] ?? Infinity;
  const files = shares[shard.index - 1].filter((file) => file !== packaging).sort((a, b) => (weight(a) < weight(b) ? 1 : weight(a) > weight(b) ? -1 : 0));
  if (files.length === 0) throw new Error(`No test files in shard ${value}`);
  console.log(`Shard ${value}: ${files.length} of ${tests.length} test files`);
  process.chdir(root);
  process.env.DO_NOT_TRACK = '1';
  let finished = 0;
  const stream = run({ files: files.map((file) => join(root, file)), concurrency: true, execArgv: ['--import', 'tsx'] });
  stream.on('test:fail', () => { process.exitCode = 1; });
  stream.on('test:summary', (summary) => { if (summary.file === undefined) { finished += 1; if (!summary.success) process.exitCode = 1; } });
  process.on('exit', () => { if (finished !== 1) process.exitCode = 1; });
  stream.compose(spec).pipe(process.stdout);
}
