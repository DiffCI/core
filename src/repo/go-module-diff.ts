// SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface GoModuleChange {
  modulePath: string;
  versions: Record<string, string>;
  changed: string[];
  paths: string[];
}

interface Module { Path: string; Version?: string; Main?: boolean; Replace?: unknown; Error?: unknown }

/** Parse Go's stream of adjacent JSON objects without interpreting braces inside strings. */
function objects(output: string): Module[] {
  const result: Module[] = [];
  let depth = 0, start = 0, quoted = false, escaped = false;
  for (let i = 0; i < output.length; i++) {
    const c = output[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{") { if (depth++ === 0) start = i; }
    else if (c === "}") { if (--depth === 0) result.push(JSON.parse(output.slice(start, i + 1)) as Module); }
    else if (depth === 0 && !/\s/.test(c)) throw new Error("Invalid module metadata");
  }
  if (depth || quoted || !result.length) throw new Error("Incomplete module metadata");
  return result;
}

function sums(text: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const line of text.split(/\r?\n/).filter(Boolean)) {
    const match = /^(\S+) (v\S+) (h1:[A-Za-z0-9+/]+={0,2})$/.exec(line);
    if (!match) throw new Error("Invalid checksum");
    const key = `${match[1]} ${match[2]}`;
    if (result.has(key)) throw new Error("Duplicate checksum");
    result.set(key, match[3]!);
  }
  return result;
}

/** Fail closed: resolve both build lists offline, in disposable copies, never in the checkout. */
export function goModuleChange(repoPath: string, baseMod: string | undefined, headMod: string | undefined,
  baseSum: string | undefined, headSum: string | undefined): GoModuleChange | { baseMetadataMissing: true } | undefined {
  if (baseMod === undefined || headMod === undefined) return undefined;
  const directory = mkdtempSync(join(tmpdir(), "diffci-go-mod-"));
  try {
    const safe = { ...process.env, GOTOOLCHAIN: "local", GOPROXY: "off", GOSUMDB: "off", GONOPROXY: "none", GOVCS: "*:off", GOWORK: "off", GOFLAGS: "-mod=readonly" };
    const cache = execFileSync("go", ["env", "GOMODCACHE"], { cwd: repoPath, env: safe, encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
    const env = { ...safe, GOENV: "off", GO111MODULE: "on", GOMODCACHE: cache };
    const run = (args: string[]) => execFileSync("go", args, { cwd: directory, env, encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const parse = (mod: string) => {
      writeFileSync(join(directory, "go.mod"), mod);
      return JSON.parse(run(["mod", "edit", "-json"])) as Record<string, unknown> & { Module: { Path: string }; Require?: { Path: string; Version: string; Indirect?: boolean }[]; Replace?: unknown[] };
    };
    const before = parse(baseMod), after = parse(headMod);
    if (before.Replace?.length || after.Replace?.length) return undefined;
    const normalized = (value: typeof before) => ({ ...value, Require: [...(value.Require ?? [])].sort((a, b) => a.Path.localeCompare(b.Path)).map(({ Version: _version, ...rest }) => rest) });
    if (JSON.stringify(normalized(before)) !== JSON.stringify(normalized(after))) return undefined;
    if (!(before.Require ?? []).some(a => after.Require?.some(b => a.Path === b.Path && a.Version !== b.Version))) return undefined;
    const oldSums = sums(baseSum ?? ""), newSums = sums(headSum ?? "");
    const changedSums = [...new Set([...oldSums.keys(), ...newSums.keys()])].filter(key => oldSums.get(key) !== newSums.get(key));
    // A version's checksum is immutable, even when it cannot be resolved offline.
    if (changedSums.some(key => oldSums.has(key) && newSums.has(key))) return undefined;
    const resolve = (mod: string, sum: string | undefined) => {
      writeFileSync(join(directory, "go.mod"), mod);
      writeFileSync(join(directory, "go.sum"), sum ?? "");
      const modules = objects(run(["list", "-m", "-mod=readonly", "-json", "all"]));
      if (readFileSync(join(directory, "go.mod"), "utf8") !== mod || readFileSync(join(directory, "go.sum"), "utf8") !== (sum ?? "")) throw new Error("Resolution changed manifests");
      if (modules.some(m => !m.Path || m.Error || m.Replace || (!m.Main && !m.Version))) throw new Error("Incomplete build list");
      return Object.fromEntries(modules.filter(m => !m.Main).map(m => [m.Path, m.Version!]));
    };
    let base: GoModuleChange["versions"];
    try {
      base = resolve(baseMod, baseSum);
    } catch (error) {
      const result = error as { status?: number; stderr?: string } | undefined;
      if (result?.status === 1 && typeof result.stderr === "string"
        && /^go: (?:[^\r\n]+: )?module lookup disabled by GOPROXY=off\r?$/m.test(result.stderr)) return { baseMetadataMissing: true };
      return undefined;
    }
    const head = resolve(headMod, headSum);
    const changed = new Set([...Object.keys(base), ...Object.keys(head)].filter(path => base[path] !== head[path]));
    if (!changed.size) return undefined;
    // Cleanup unrelated to the resolved version changes is unknown.
    for (const key of changedSums) {
      const [path, rawVersion] = key.split(" ");
      const version = rawVersion!.replace(/\/go\.mod$/, "");
      if (!changed.has(path!) || (base[path!] !== version && head[path!] !== version)) return undefined;
    }
    // Package ownership can move between a module and one of its nested modules.
    for (const path of Object.keys(head)) if ([...changed].some(other => path.startsWith(`${other}/`) || other.startsWith(`${path}/`))) changed.add(path);
    return { modulePath: after.Module.Path, versions: head, changed: [...changed].sort(), paths: ["go.mod", ...(baseSum !== headSum ? ["go.sum"] : [])] };
  } catch { return undefined; }
  finally {
    if (dirname(directory) !== tmpdir()) throw new Error("Unexpected Go snapshot directory");
    rmSync(directory, { recursive: true, force: true });
  }
}
