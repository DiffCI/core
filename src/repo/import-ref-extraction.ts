import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import { parseImportRefs, type ExtractedImports, type ParseOptions } from "./import-refs.js";
import type { ImportRefsWorkerRequest, ImportRefsWorkerResponse } from "./import-refs-worker.js";

// Parsing every root file was most of graph construction: ~19.6 s of a ~32 s analysis on LobeHub
// (~20k files, 2026-11-06), plus the AST walk inside importExtractionAndResolution. Each file's imports
// depend only on its text and parse options, so they are extracted here in worker threads and,
// optionally, read from a per-file cache keyed by content. Resolution stays on the main thread.

export interface ExtractionInput {
  fileName: string;
  text: string;
  parse: ParseOptions;
}

/** Trusted runner-local cache, outside the repository. A corrupt or stale file is an ordinary miss. */
export interface ImportRefCacheOptions {
  directory: string;
  /** Caller's engine version; any change discards every entry. */
  version: string;
}

export interface ExtractionSettings {
  repoPath: string;
  /** Worker threads. Undefined chooses from the file count and CPUs; 0 parses on the main thread. */
  workers?: number;
  cache?: ImportRefCacheOptions;
}

export interface ExtractionCounts {
  files: number;
  cacheHits: number;
  cacheMisses: number;
  workers: number;
  parsedInWorkers: number;
  workerFailures: number;
  cacheWriteFailures: number;
}

/** Below this many files per worker, starting workers (each loads TypeScript) costs more than it saves. */
const MIN_FILES_PER_WORKER = 400;
const MAX_WORKERS = 8;
const CHUNK_SIZE = 64;

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function chooseWorkers(files: number, requested: number | undefined): number {
  if (requested !== undefined) return Math.max(0, Math.floor(requested));
  const fromEnv = process.env.DIFFCI_GRAPH_PARSE_WORKERS;
  if (fromEnv !== undefined && /^\d+$/.test(fromEnv)) return Number(fromEnv);
  const workers = Math.min(MAX_WORKERS, availableParallelism() - 1, Math.floor(files / MIN_FILES_PER_WORKER));
  // The main thread parses too, so a single worker would only halve one core's work at a startup cost.
  return workers >= 2 ? workers : 0;
}

/** Same directory and extension as this module: `.ts` under tsx, `.js` once built. */
function workerUrl(): URL {
  return new URL(`./import-refs-worker${extname(fileURLToPath(import.meta.url))}`, import.meta.url);
}

/** Only the parent's module-loading flags (`--import tsx` when run from source). Workers reject
 * process-wide flags such as `--max-old-space-size`, common in CI for large repositories, and
 * `--input-type` from `node -e` stops the worker file loading; inheriting either disabled every worker. */
function workerExecArgv(): string[] {
  const kept: string[] = [];
  const loaders = /^--(?:import|require|loader|experimental-loader|conditions)$/;
  const argv = process.execArgv;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const name = flag.split("=")[0]!;
    if (flag === "-r" || flag === "-C" || loaders.test(name)) {
      kept.push(flag);
      if (!flag.includes("=") && i + 1 < argv.length) kept.push(argv[++i]!);
    }
  }
  return kept;
}

async function extractInParallel(inputs: ExtractionInput[], workerCount: number, counts: ExtractionCounts): Promise<ExtractedImports[]> {
  const results: (ExtractedImports | undefined)[] = new Array(inputs.length);
  const chunks: { id: number; start: number; end: number }[] = [];
  for (let start = 0, id = 0; start < inputs.length; start += CHUNK_SIZE, id++) chunks.push({ id, start, end: Math.min(inputs.length, start + CHUNK_SIZE) });
  // Workers take from the front, the main thread from the back.
  const pending = chunks.slice();
  const store = (chunk: { start: number }, extracted: ExtractedImports[]) => {
    for (let i = 0; i < extracted.length; i++) results[chunk.start + i] = extracted[i];
  };

  const workers: Worker[] = [];
  const done: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w++) {
    let worker: Worker;
    try { worker = new Worker(workerUrl(), { execArgv: workerExecArgv() }); } catch { counts.workerFailures++; break; }
    workers.push(worker);
    done.push(new Promise<void>((settle) => {
      let current: (typeof chunks)[number] | undefined;
      const next = () => {
        current = pending.shift();
        if (!current) { settle(); return; }
        const request: ImportRefsWorkerRequest = { id: current.id, files: inputs.slice(current.start, current.end) };
        worker.postMessage(request);
      };
      // A failed worker hands its chunk back; whatever is left is parsed on the main thread below.
      const fail = () => {
        if (current) pending.unshift(current);
        current = undefined;
        counts.workerFailures++;
        settle();
      };
      worker.on("message", (response: ImportRefsWorkerResponse) => {
        if (!current || response.id !== current.id || response.results.length !== current.end - current.start) { fail(); return; }
        store(current, response.results);
        counts.parsedInWorkers += response.results.length;
        next();
      });
      worker.once("error", fail);
      worker.once("exit", () => { if (current) fail(); });
      next();
    }));
  }
  counts.workers = workers.length;

  try {
    // The main thread takes chunks too, yielding between them so worker replies are dispatched.
    for (;;) {
      const chunk = pending.pop();
      if (chunk) {
        store(chunk, inputs.slice(chunk.start, chunk.end).map((input) => parseImportRefs(input.fileName, input.text, input.parse)));
        await new Promise<void>((resume) => setImmediate(resume));
        continue;
      }
      // Wait for the workers; a chunk handed back by one that failed is parsed on the next pass.
      await Promise.all(done);
      if (!pending.length) break;
    }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate().catch(() => 0)));
  }
  return results as ExtractedImports[];
}

/** The extractor's own source is part of the key, so any change to it discards cached entries. */
function extractorFingerprint(): string {
  const source = fileURLToPath(new URL(`./import-refs${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
  return digest(readFileSync(source, "utf8"));
}

/** The physical path a checkout's cache file is named after: its Git directory, which every linked worktree of a
 * repository shares, so a temporary worktree reads what earlier ones parsed. Sharing is safe because entries are
 * keyed by file text, never by path. Without a readable Git directory at its root, the checkout itself. */
export function importRefCacheIdentity(repoPath: string): string {
  const checkout = realpathSync.native(repoPath);
  try {
    const dotGit = join(checkout, ".git");
    if (statSync(dotGit).isDirectory()) return realpathSync.native(dotGit);
    const pointer = /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(dotGit, "utf8"));
    if (!pointer) return checkout;
    // A linked worktree's Git directory names the shared one in `commondir`; a submodule's has no such file.
    const gitDirectory = resolve(checkout, pointer[1]!);
    return realpathSync.native(resolve(gitDirectory, readFileSync(join(gitDirectory, "commondir"), "utf8").trim()));
  } catch { return checkout; }
}

interface CacheFile {
  path: string;
  namespace: string;
  entries: Map<string, ExtractedImports>;
}

function openCache(options: ImportRefCacheOptions, repoPath: string): CacheFile | undefined {
  try {
    const directory = resolve(options.directory);
    // `.native` gives the long form of a Windows 8.3 path, so the comparisons below see the same names.
    const physicalRepo = realpathSync.native(repoPath);
    let physicalDirectory = directory;
    while (!existsSync(physicalDirectory) && dirname(physicalDirectory) !== physicalDirectory) physicalDirectory = dirname(physicalDirectory);
    physicalDirectory = resolve(realpathSync.native(physicalDirectory), relative(physicalDirectory, directory));
    // A cache inside the repository would change the files it describes: this checkout, or the main one it belongs to.
    const identity = importRefCacheIdentity(repoPath);
    for (const checkout of [physicalRepo, basename(identity) === ".git" ? dirname(identity) : identity]) {
      const inside = relative(checkout, physicalDirectory);
      if (!inside || (!inside.startsWith("..") && !isAbsolute(inside))) return undefined;
    }
    const namespace = digest(JSON.stringify(["import-refs-v2", options.version, ts.version, extractorFingerprint()]));
    const path = join(directory, `import-refs-${digest(JSON.stringify([namespace, identity])).slice(0, 32)}.json`);
    const entries = new Map<string, ExtractedImports>();
    try {
      const envelope = JSON.parse(readFileSync(path, "utf8")) as { namespace?: unknown; payload?: unknown; sha256?: unknown };
      if (envelope.namespace === namespace && typeof envelope.payload === "string" && digest(envelope.payload) === envelope.sha256) {
        for (const [key, value] of Object.entries(JSON.parse(envelope.payload) as Record<string, ExtractedImports>)) {
          if (value && Array.isArray(value.refs) && typeof value.referencedFiles === "number" && Array.isArray(value.locals) && typeof value.opaque === "boolean" && Array.isArray(value.pathLiterals)) entries.set(key, value);
        }
      }
    } catch { /* absent, unreadable or corrupt: start empty */ }
    return { path, namespace, entries };
  } catch {
    return undefined;
  }
}

function entryKey(namespace: string, input: ExtractionInput): string {
  const { languageVersion, impliedNodeFormat, jsDocParsingMode } = input.parse;
  // The extension picks the script kind (TS, TSX, JS...), which changes the parse.
  return digest(JSON.stringify([namespace, extname(input.fileName).toLowerCase(), languageVersion, impliedNodeFormat ?? null, jsDocParsingMode ?? null, input.text]));
}

/** Extracts every input's imports, in input order: the same refs `extractImportRefs` returns for the
 * tree TypeScript's Program would parse from that text. */
export async function extractImportRefsForFiles(inputs: ExtractionInput[], settings: ExtractionSettings): Promise<{ results: ExtractedImports[]; counts: ExtractionCounts }> {
  const counts: ExtractionCounts = { files: inputs.length, cacheHits: 0, cacheMisses: 0, workers: 0, parsedInWorkers: 0, workerFailures: 0, cacheWriteFailures: 0 };
  const cache = settings.cache ? openCache(settings.cache, settings.repoPath) : undefined;
  const keys = cache ? inputs.map((input) => entryKey(cache.namespace, input)) : [];
  const results: (ExtractedImports | undefined)[] = cache ? keys.map((key) => cache.entries.get(key)) : new Array(inputs.length);
  const missing: number[] = [];
  for (let i = 0; i < inputs.length; i++) if (!results[i]) missing.push(i);
  counts.cacheHits = inputs.length - missing.length;
  counts.cacheMisses = cache ? missing.length : 0;

  if (missing.length) {
    const workerCount = chooseWorkers(missing.length, settings.workers);
    const missingInputs = missing.map((index) => inputs[index]!);
    const extracted = workerCount > 0
      ? await extractInParallel(missingInputs, workerCount, counts)
      : missingInputs.map((input) => parseImportRefs(input.fileName, input.text, input.parse));
    missing.forEach((index, i) => { results[index] = extracted[i]; });
  }

  if (cache && (missing.length || cache.entries.size !== new Set(keys).size)) {
    // Only this run's entries are written, so files that changed or left the repository drop out.
    try {
      const payload = JSON.stringify(Object.fromEntries(keys.map((key, i) => [key, results[i]])));
      mkdirSync(dirname(cache.path), { recursive: true });
      const temporary = `${cache.path}.${randomUUID()}.tmp`;
      writeFileSync(temporary, JSON.stringify({ namespace: cache.namespace, payload, sha256: digest(payload) }));
      renameSync(temporary, cache.path);
    } catch { counts.cacheWriteFailures++; }
  }
  return { results: results as ExtractedImports[], counts };
}
