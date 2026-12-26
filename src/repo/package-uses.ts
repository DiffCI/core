// SPDX-License-Identifier: MIT
/**
 * Uses of an installed package that are not imports (#564, 2026-12-24).
 *
 * WHY. A lockfile change is narrowed to the tests that import an affected package. A test can also run an
 * executable the package installs (`execFileSync("leaf-runner")`), resolve it by name
 * (`require.resolve("leaf")`), preload it (`--import leaf`) or read its installed files
 * (`node_modules/leaf/data.json`). The import graph sees none of these, so such a test was skipped.
 *
 * WHAT. A matcher is built from the packages whose installed tree moved and the executables each one
 * provides. `null` executables are unknown (Yarn Classic records none, pnpm only that there are some): then
 * any command that is not a well-known system one, nor named after an unmoved dependency, may be theirs.
 * Extra matches only select more tests.
 *
 * LIMITS. Text is matched, not evaluated. A name built at runtime (`spawn(tool)`, `join("node_modules",
 * name)`) is not seen, like a computed import outside the graph's own model.
 */
export type PackageExecutables = Readonly<Record<string, readonly string[] | null>>;

/** What a lockfile says about each package whose installed tree a change moved. */
export type MovedPackages = Record<string, {
  /** The executables either side installs, or null when the lockfile does not name them. */
  bins: string[] | null;
  /** With null `bins`: every version either lockfile resolves. Only a single one can be read from the installed
   * manifest: a replaced or nested version may have installed other executables. */
  versions?: string[];
  /** pnpm: an importer's old version is gone, so no installed manifest names the executables it had. */
  replaced?: true;
}>;

/** The executables a manifest's `bin` declares: a string is one named after the package. */
export function binNames(name: string, bin: unknown): string[] {
  return typeof bin === "string" ? [name.split("/").pop()!] : bin && typeof bin === "object" ? Object.keys(bin) : [];
}

/** Whether pnpm exposes packages the project does not request (and so their executables) to it. */
export function pnpmHoistsPublicly(settings: string): boolean {
  return /node-?linker\s*[=:]\s*["']?hoisted|shamefully-?hoist\s*[=:]\s*["']?true|public-?hoist-?pattern/i.test(settings);
}

/** Executables not named after the package that installs them, so an unmoved package is recognised. */
export const EXECUTABLE_OWNERS: Readonly<Record<string, string>> = {
  tsc: "typescript", tsserver: "typescript", biome: "@biomejs/biome", changeset: "@changesets/cli", playwright: "@playwright/test",
  "sentry-cli": "@sentry/cli", ng: "@angular/cli", nest: "@nestjs/cli", babel: "@babel/cli", tauri: "@tauri-apps/cli", "run-s": "npm-run-all", "run-p": "npm-run-all",
};

export interface PackageUseMatcher {
  names: ReadonlySet<string>;
  scopes: ReadonlySet<string>;
  /** Executable name -> the package that installs it. */
  executables: ReadonlyMap<string, string>;
  unknownExecutables: boolean;
  unmoved: ReadonlySet<string>;
}

/** Commands an operating system, shell or language toolchain provides, never a moved npm package. */
const SYSTEM_COMMANDS = new Set(("node npm npx pnpm pnpx yarn yarnpkg bun bunx corepack deno git gh sh bash zsh dash fish cmd powershell pwsh docker docker-compose podman "
  + "kubectl helm terraform python python3 pip pip3 uv go gofmt cargo rustc rustup java javac mvn gradle ruby gem bundle php composer dotnet make cmake ctest ninja gcc g++ cc clang "
  + "curl wget tar unzip zip gzip ssh ssh-keygen scp openssl gpg rm cp mv mkdir rmdir ls dir cat echo printf grep rg sed awk find xargs chmod chown ln which where kill pkill killall ps lsof "
  + "taskkill tasklist icacls mklink open xdg-open start true false test env export set cd exit if then else fi for while do done sleep touch head tail sort uniq wc tee date uname whoami "
  + "hostname sqlite3 psql mysql redis-server redis-cli ffmpeg sudo xvfb-run time timeout nohup source eval exec").split(" "));

const EXECUTABLE_SUFFIX = /\.(?:cmd|exe|ps1|bat)$/i;
const RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;

export function packageUseMatcher(moved: PackageExecutables, unmoved: ReadonlySet<string>): PackageUseMatcher {
  const executables = new Map<string, string>();
  for (const [name, bins] of Object.entries(moved)) for (const bin of bins ?? []) executables.set(bin, name);
  return {
    names: new Set(Object.keys(moved)),
    scopes: new Set(Object.keys(moved).filter((name) => name.startsWith("@")).map((name) => name.split("/")[0]!)),
    executables, unmoved,
    unknownExecutables: Object.values(moved).some((bins) => bins === null),
  };
}

/** The commands a shell text runs, npx and environment assignments seen through. */
export function commandWords(text: string): string[] {
  const words: string[] = [];
  for (const part of text.split(/&&|\|\||[;|\n]|\$\(/)) {
    const tokens = part.trim().replace(/^[-@(]\s*/, "").split(/\s+/).filter(Boolean);
    let index = 0;
    const skip = () => { while (index < tokens.length && (tokens[index]!.startsWith("-") || ASSIGNMENT.test(tokens[index]!))) index++; };
    skip();
    for (let hops = 0; hops < 4 && index < tokens.length; hops++) {
      const bin = /(?:^|[\\/])\.bin[\\/]([^\\/]+)$/.exec(tokens[index]!)?.[1];
      const word = (bin ?? tokens[index]!).replace(EXECUTABLE_SUFFIX, "").replace(/^["'`(]+|["'`)]+$/g, "");
      if (!bin && /[\\/]/.test(word) && !word.startsWith("@")) break;
      words.push(word);
      if (!RUNNERS.has(word) && !MANAGERS.has(word) && !/^(?:exec|dlx|cross-env|dotenv|env|sudo|time|run|x)$/.test(word)) break;
      index++;
      skip();
    }
  }
  return words;
}

/** Why a shell text may run an affected package's executable, or undefined. */
export function commandUse(text: string, matcher: PackageUseMatcher): string | undefined {
  const preload = PRELOAD.exec(text)?.[1];
  if (preload && matcher.names.has(packageRoot(preload))) return `preloads ${packageRoot(preload)}`;
  for (const word of commandWords(text)) {
    const owner = matcher.executables.get(word);
    if (owner) return `runs ${word}, an executable of ${owner}`;
    const name = word.startsWith("@") ? word.split("@").slice(0, 2).join("@") : word.split("@")[0]!;
    if (matcher.names.has(name)) return `runs ${name}`;
    if (matcher.unknownExecutables && /^[a-z][\w.-]*$/i.test(word) && !SYSTEM_COMMANDS.has(word) && !MANAGER_VERBS.has(word) && !matcher.unmoved.has(word)) {
      return `runs ${word}, which an affected package may provide`;
    }
  }
  return undefined;
}
const MANAGER_VERBS = new Set("run exec dlx x install ci test start add remove pack publish view version config ls list link init cache store why update cross-env dotenv".split(" "));

const SPAWNS = /child_process|\bexeca\b|cross-spawn|["']zx|tinyexec|tinyspawn|nano-spawn|shelljs|node-pty|\bBun\.(?:spawn|\$)|Deno\.Command|\.bin\b/;
// The module can be loaded in the same expression: `require("node:child_process").execFileSync(`, `(await import(...)).spawn(`.
const SPAWN_CALL = /(?:(?<![.\w])|\b(?:cp|child_process|childProcess|shell|Bun)\.|\b(?:require|import)\s*\(\s*["'`](?:node:)?child_process["'`]\s*\)\s*\)?\s*\.\s*)(?:exec|execSync|execFile|execFileSync|execAsync|execFileAsync|spawn|spawnSync|spawnAsync|execa\w*|\$)\s*\(?\s*$/;
const COMMANDISH_CALL = /(?<!\.)\b\w*(?:exec|spawn|run|shell|command|cmd|cli)\w*\s*\(\s*$/i;
const RESOLVES = /\brequire\.resolve\b|import\.meta\.resolve\b|\bcreateRequire\b|\bnode_modules\b|resolve-from|import-meta-resolve/;
const RESOLVE_CALL = /\b\w*(?:resolve|require|import|mock)\w*(?:\.\w+)?\s*\(\s*$/i;
const PRELOAD_FLAG = /["'`](?:--(?:import|require|loader|experimental-loader)|-r)["'`]\s*,\s*$/;
const RUNNER_ARGUMENT = /["'`](?:npx|pnpx|bunx|exec|dlx)(?:\.cmd)?["'`]\s*,\s*\[?\s*(?:["'`]-[^"'`]*["'`]\s*,\s*)*$/;
const PRELOAD = /(?:^|\s)(?:--(?:import|require|loader|experimental-loader)|-r)[= ]["']?([@\w][\w./@-]*)/;
const INSTALLED_PATH = /\bnode_modules[\\/]+((?:@[\w.~-]+[\\/]+)?[\w~-][\w.~-]*)/g;

function packageRoot(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/** How source text uses an affected package other than by importing it, or undefined. */
export function findPackageUse(content: string, matcher: PackageUseMatcher): string | undefined {
  for (const match of content.matchAll(INSTALLED_PATH)) {
    const name = match[1]!.replace(/[\\/]+/g, "/");
    if (matcher.names.has(name)) return `names node_modules/${name}`;
  }
  const spawns = SPAWNS.test(content);
  const resolves = RESOLVES.test(content);
  let scopeSeen: string | undefined;
  // The text after every quote, up to the next one: a stray apostrophe cannot hide the string after it.
  for (const match of content.matchAll(/["'`](?=([^"'`\n]{1,400}))/g)) {
    const text = match[1]!;
    const before = content.slice(Math.max(0, match.index - 160), match.index);
    const root = packageRoot(text);
    if (matcher.names.has(root) && (resolves || RESOLVE_CALL.test(before) || PRELOAD_FLAG.test(before))) return `names ${root}`;
    if (resolves && scopeSeen && matcher.names.has(`${scopeSeen}/${text}`)) return `names ${scopeSeen}/${text}`;
    if (matcher.scopes.has(text)) scopeSeen = text;
    const preload = PRELOAD.exec(text)?.[1];
    if (preload && matcher.names.has(packageRoot(preload))) return `preloads ${packageRoot(preload)}`;
    if (/^\s*$/.test(text)) continue;
    for (const word of matcher.executables.size > 0 && (spawns || COMMANDISH_CALL.test(before) || /\b(?:npx|bunx|pnpx)\s|\.bin[\\/]/.test(text)) ? commandWords(text) : []) {
      const owner = matcher.executables.get(word);
      if (owner) return `runs ${word}, an executable of ${owner}`;
    }
    if (SPAWN_CALL.test(before) || RUNNER_ARGUMENT.test(before) || /\b(?:npx|bunx|pnpx)\s|\.bin[\\/]/.test(text)) {
      const use = commandUse(text, matcher);
      if (use) return use;
    }
  }
  return undefined;
}
