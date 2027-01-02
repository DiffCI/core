// SPDX-License-Identifier: MIT
// Core CI's test step: run the root test files DiffCI selected for this change, or the full suite.
// With CI_EVERY_TEST=1 (the Linux jobs) it runs the selected files and then all the others, so a test
// DiffCI wrongly skipped fails the same push, and the failure says it was not selected.
// It narrows only on a clean plan (DIFFCI_FULL exactly "false" and a parseable list of root test
// files); a missing plan, an empty or unexpected list, or any path it does not recognise runs
// everything, the same as `npm test`. Tests of packages/diffci-cli are left to the CLI package job,
// which always runs that package's full suite.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_TEST = /^tests\/(?:[^/\\\0]+\/)*[^/\\\0]+\.test\.ts$/;
const CLI_PACKAGE = 'packages/diffci-cli/';

/**
 * Decide what to run. Returns { mode: 'full', reason } or { mode: 'selected', files, skipped }.
 * `exists` is injected so tests can decide without touching the disk.
 */
export function decide(env, exists) {
  const full = (reason) => ({ mode: 'full', reason });
  if (env.DIFFCI_FULL !== 'false') {
    return full(env.DIFFCI_FULL ? env.DIFFCI_REASON || 'DiffCI required the full suite' : 'no DiffCI plan for this run');
  }
  let listed;
  try {
    listed = JSON.parse(env.DIFFCI_TESTS ?? '');
  } catch {
    return full('the affected test list was missing or not JSON');
  }
  if (!Array.isArray(listed) || !listed.every((file) => typeof file === 'string')) {
    return full('the affected test list was not a list of paths');
  }
  const files = [];
  const skipped = [];
  for (const file of listed) {
    if (file.startsWith(CLI_PACKAGE)) skipped.push(file);
    else if (ROOT_TEST.test(file) && !file.split('/').includes('..') && exists(file)) files.push(file);
    else return full(`unexpected affected test path ${JSON.stringify(file)}`);
  }
  return { mode: 'selected', files, skipped };
}

/** Every root test file the full suite runs that is not in `files`, from a listing of tests/. */
export function notSelected(files, listing) {
  const selected = new Set(files);
  return listing.map((file) => `tests/${file.replaceAll('\\', '/')}`).filter((file) => file.endsWith('.test.ts') && !selected.has(file)).sort();
}

/**
 * Node's --test-shard argument for CI_TEST_SHARD ("2/3"): the Windows jobs split the run across
 * runners. Unset runs every file here; a malformed value is an error, never a silently skipped shard.
 */
export function shardArgs(env) {
  const value = env.CI_TEST_SHARD;
  if (!value) return [];
  const match = /^(\d+)\/(\d+)$/.exec(value);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > Number(match[2])) {
    throw new Error(`CI_TEST_SHARD must look like 1/3, not ${JSON.stringify(value)}`);
  }
  return [`--test-shard=${value}`];
}

const WINDOWS_SHARDS = 3;

/**
 * The jobs of the `check` matrix. Linux always runs every test in two jobs. Windows runs only the selected files, so
 * each Node version gets jobs in proportion to them (the rule of `diffci plan --shards`): a small change starts 2
 * Windows jobs, not 6, and no job gets more files than in a full run.
 */
export function testMatrix(decision, total) {
  const share = decision.mode === 'selected' && total > 0 ? decision.files.length / total : 1;
  const windows = Math.max(1, Math.min(WINDOWS_SHARDS, Math.ceil(share * WINDOWS_SHARDS)));
  return [['ubuntu-26.04', 22, 2], ['ubuntu-26.04', 24, 2], ['windows-latest', 22, windows], ['windows-latest', 26, windows]]
    .flatMap(([os, node, shards]) => Array.from({ length: shards }, (_, index) => ({ os, node, shard: index + 1, shards })));
}

function summarize(lines) {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (path) appendFileSync(path, `${lines.join('\n')}\n`);
  for (const line of lines) console.log(line.replace(/^#+ /, ''));
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const decision = decide(process.env, (file) => existsSync(join(root, file)));
  const total = process.env.DIFFCI_TOTAL || '?';
  if (process.argv[2] === '--matrix') {
    const files = notSelected([], readdirSync(join(root, 'tests'), { recursive: true }));
    console.log(`matrix=${JSON.stringify(testMatrix(decision, files.length))}`);
    return 0;
  }
  const everyTest = process.env.CI_EVERY_TEST === '1';
  let args;
  let others = [];
  if (decision.mode === 'full') {
    summarize(['### Core tests: full suite', '', `Why: ${decision.reason}.`]);
    args = ['tests/**/*.test.ts'];
  } else {
    const lines = [`### Core tests: ${decision.files.length}/${total} files selected by DiffCI`];
    if (decision.skipped.length) lines.push('', `${decision.skipped.length} CLI package test file(s) are left to the CLI package job.`);
    if (everyTest) others = notSelected(decision.files, readdirSync(join(root, 'tests'), { recursive: true }));
    lines.push('', everyTest ? `The other ${others.length} files run after them, to check the selection.` : 'The Linux jobs run every test.');
    summarize(lines);
    args = decision.files;
  }
  const tsx = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const shard = shardArgs(process.env);
  if (shard.length) summarize([`Shard ${process.env.CI_TEST_SHARD} of these files.`]);
  const test = (files) => {
    if (files.length === 0) return 0;
    const run = spawnSync(process.execPath, [tsx, '--test', ...shard, ...files], { cwd: root, stdio: 'inherit' });
    if (run.error) throw run.error;
    return run.status ?? 1;
  };
  const status = test(args);
  const otherStatus = test(others);
  if (otherStatus !== 0) {
    const miss = 'A test DiffCI did not select failed. If this change broke it, that is a DiffCI miss: record it as one.';
    summarize(['', miss]);
    console.log(`::error title=Possible DiffCI miss::${miss}`);
  }
  return status || otherStatus;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
