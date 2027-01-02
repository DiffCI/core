import { parse } from "yaml";
import { workflowRunSteps } from "../workflow-test-steps.js";

/**
 * Android projects inside a Gradle build (#586): which plugin a project applies, which source sets its build
 * types and product flavours create, and which unit-test task CI runs for it. Everything is read from build files
 * as text, comments already removed, and only literal forms count: a name that can't be read is left out, so the
 * files of its source set stay unmodeled and the Gradle adapter requires full validation for them.
 */

export interface AndroidFlavour { name: string; dimension?: string }
export interface AndroidLayout { buildTypes: string[]; flavours: AndroidFlavour[] }
export type AndroidSourceSet = "main" | "test" | "androidTest";

const capital = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** The text with string contents blanked, at the same length, so braces and words inside strings don't count. */
export function withoutStrings(text: string): string {
  return text.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, (quoted) => quoted[0] + quoted.slice(1, -1).replace(/[^\n]/g, " ") + quoted.at(-1));
}

/** The blocks directly inside `text` with the statement that opens each, and the statements without a block. */
export function outerBlocks(text: string): { blocks: Array<{ header: string; body: string }>; statements: string[] } {
  const code = withoutStrings(text);
  const blocks: Array<{ header: string; body: string }> = [];
  const statements: string[] = [];
  let depth = 0;
  let start = 0;
  let open = 0;
  let header = "";
  for (let i = 0; i <= code.length; i++) {
    const char = code[i];
    if (char === "{") {
      if (depth++ === 0) { header = text.slice(start, i).trim(); open = i + 1; }
    } else if (char === "}") {
      if (depth > 0 && --depth === 0) { blocks.push({ header, body: text.slice(open, i) }); start = i + 1; }
    } else if (depth === 0 && (char === undefined || char === "\n" || char === ";")) {
      const statement = text.slice(start, i).trim();
      if (statement) statements.push(statement);
      start = i + 1;
    }
  }
  return { blocks, statements };
}

/** Plugin ids by their accessor in the default version catalog: `android-library` is `android.library`. */
export function catalogPlugins(toml: string): Map<string, string> {
  const plugins = new Map<string, string>();
  let inside = false;
  for (const line of toml.split(/\r?\n/)) {
    const table = /^\s*\[\s*([^\]]+?)\s*\]/.exec(line);
    if (table) { inside = table[1] === "plugins"; continue; }
    const entry = inside ? /^\s*["']?([\w.-]+)["']?\s*=\s*(?:\{.*?\bid\s*=\s*["']([^"']+)["']|["']([^"':]+):)/.exec(line) : null;
    if (entry) plugins.set(entry[1]!.replace(/[-_]/g, "."), entry[2] ?? entry[3]!);
  }
  return plugins;
}

/** The `com.android.*` plugins a build file applies with a literal id or a version-catalog alias. */
export function androidPlugins(text: string, catalog: ReadonlyMap<string, string>): Set<string> {
  const found = new Set<string>();
  const { blocks, statements } = outerBlocks(text);
  const add = (id: string | undefined) => { if (id?.startsWith("com.android.")) found.add(id); };
  for (const statement of statements) add(/^apply\s*(?:\(\s*)?plugin\s*[:=]\s*(["'])([\w.-]+)\1\s*\)?$/.exec(statement)?.[2]);
  for (const { header, body } of blocks) {
    if (header !== "plugins") continue;
    const lines = body.split(/[\n;]/).map((line) => line.trim()).filter(Boolean);
    lines.forEach((line, index) => {
      // `apply false` on the next line still belongs to this declaration.
      if (/^(?:\.|apply\b)/.test(lines[index + 1] ?? "")) return;
      add(/^id\s*(?:\(\s*)?(["'])([\w.-]+)\1\s*\)?(?:\s+version\s+\S+|\s+version\s*\([^()]*\))?$/.exec(line)?.[2]);
      add(catalog.get(/^alias\s*(?:\(\s*)?libs\.plugins\.([\w.]+)\s*\)?$/.exec(line)?.[1] ?? ""));
    });
  }
  return found;
}

/** The project a `com.android.test` project tests, from a literal `targetProjectPath`. */
export function testTargetProject(text: string): string | undefined {
  const named = text.match(/\btargetProjectPath\b/g)?.length === 1 ? /\btargetProjectPath\s*=?\s*(["'])(:[\w.:-]+)\1\s*$/m.exec(text) : null;
  return named?.[2];
}

/** The literal name an element of `productFlavors` or `buildTypes` declares; "" when it configures all of them. */
export function elementName(header: string): string | undefined {
  const named = /^(?:(?:create|register|maybeCreate|getByName|named)\s*\(\s*(["'])(\w+)\1\s*\)|(["'])(\w+)\3|val\s+(\w+)\s+by\s+(?:creating|registering|getting)|([A-Za-z_]\w*))$/.exec(header);
  const name = named ? named[2] ?? named[4] ?? named[5] ?? named[6]! : undefined;
  if (name === undefined || named![6] === undefined) return name;
  if (name === "all" || name === "configureEach") return "";
  return /^(?:each|forEach|if|else|for|while|do|try|finally|with|run|apply|also|let)$/.test(name) ? undefined : name;
}

/** Build types and product flavours declared by the build file and the scripts it applies. `computed` when a
 * flavour can't be read: its source sets are unknown. Unread build types need no flag, since only their own
 * source sets are affected and those stay unmodeled. */
export function readAndroidLayout(texts: readonly string[]): AndroidLayout & { computed: boolean } {
  const buildTypes = new Set(["debug", "release"]);
  const flavours = new Map<string, AndroidFlavour>();
  let computed = false;
  for (const text of texts) {
    let read = 0;
    const container = (header: string, body: string) => {
      if (header !== "productFlavors" && header !== "buildTypes") return;
      const flavour = header === "productFlavors";
      if (flavour) read++;
      const { blocks, statements } = outerBlocks(body);
      for (const element of [...blocks, ...statements.map((statement) => ({ header: statement, body: "" }))]) {
        const name = elementName(element.header);
        if (name === undefined) computed ||= flavour;
        else if (name && !flavour) buildTypes.add(name);
        else if (name) {
          const dimension = /\bdimension\s*[=(]?\s*(["'])([^"'\n]*)\1/.exec(element.body)?.[2];
          flavours.set(name, { name, dimension: dimension ?? flavours.get(name)?.dimension });
        }
      }
    };
    for (const { header, body } of outerBlocks(text).blocks) {
      if (header.startsWith("android.")) container(header.slice("android.".length), body);
      if (/^(?:android|(?:extensions\s*\.\s*)?configure\s*<[^<>]*>(?:\s*\([^()]*\))?)$/.test(header)) {
        for (const inner of outerBlocks(body).blocks) container(inner.header, inner.body);
      }
    }
    // Flavours named anywhere else (`android.productFlavors.create(name)`) can't be read.
    if ((withoutStrings(text).match(/\bproductFlavors\b/g)?.length ?? 0) > read) computed = true;
  }
  return { buildTypes: [...buildTypes], flavours: [...flavours.values()], computed };
}

/** Whether `name` is made of declared flavours, each at most once, and then at most one build type. */
function composed(name: string, layout: AndroidLayout, used: ReadonlySet<string> = new Set()): boolean {
  if (layout.buildTypes.some((type) => name === capital(type))) return true;
  return layout.flavours.some(({ name: flavour }) => {
    if (used.has(flavour) || !name.startsWith(capital(flavour))) return false;
    const rest = name.slice(flavour.length);
    return !rest || composed(rest, layout, new Set([...used, flavour]));
  });
}

/** What the directory `src/<name>` holds, or undefined for a source set no literal declaration explains. */
export function androidSourceSet(name: string, layout: AndroidLayout): AndroidSourceSet | undefined {
  if (name === "main" || name === "test" || name === "androidTest") return name;
  const prefixed = /^(androidTest|test)([A-Z]\w*)$/.exec(name);
  if (prefixed && composed(prefixed[2]!, layout)) return prefixed[1] as AndroidSourceSet;
  return /^[a-z]/.test(name) && composed(capital(name), layout) ? "main" : undefined;
}

/** Every build variant: one flavour of each dimension, in any dimension order, and a build type. */
export function androidVariantNames(layout: AndroidLayout): string[] {
  const dimensions = new Set(layout.flavours.map((flavour) => flavour.dimension));
  // More combinations than any real project: no variant is recognised, so the `test` task is used.
  if (dimensions.size > 4) return [];
  const combine = (prefix: string, left: ReadonlySet<string | undefined>): string[] => left.size
    ? layout.flavours.filter((flavour) => left.has(flavour.dimension))
      .flatMap((flavour) => combine(prefix + capital(flavour.name), new Set([...left].filter((dimension) => dimension !== flavour.dimension))))
    : layout.buildTypes.map((type) => prefix + capital(type));
  return combine("", dimensions).map((name) => name.charAt(0).toLowerCase() + name.slice(1));
}

/** Options of `gradlew` whose next word is their value, never a task. */
const VALUE_OPTION = /^(?:-x|--exclude-task|-P|-D|-I|--init-script|-g|--gradle-user-home|--tests|--max-workers|--console|--warning-mode|--project-cache-dir)$/;

/** The tasks a shell command gives Gradle, or undefined when they can't be read. `$` stands for an expression. */
function gradleTasks(command: string): string[] | undefined {
  const tasks: string[] = [];
  for (const segment of command.replace(/\$\{\{[\s\S]*?\}\}/g, "$").replace(/\\\r?\n/g, " ").split(/\r?\n|&&|\|\||[;|]/)) {
    const words = segment.trim().split(/\s+/).map((word) => word.replace(/["']/g, ""));
    const wrapper = words.findIndex((word) => /(?:^|[\\/])gradlew(?:\.bat)?$|^gradle$/.test(word));
    if (wrapper === -1) continue;
    for (let i = wrapper + 1; i < words.length; i++) {
      const word = words[i]!;
      // Another build: what it runs says nothing about this one, and reading on could mislead.
      if (/^(?:-p|--project-dir|-b|--build-file|-c|--settings-file)(?:=|$)/.test(word)) return undefined;
      if (VALUE_OPTION.test(word)) i++;
      else if (!word.startsWith("-")) tasks.push(word);
    }
  }
  return tasks;
}

/** Every Gradle task the workflows name, or undefined when some can't be read. */
function workflowTasks(texts: readonly string[]): string[] | undefined {
  const tasks: string[] = [];
  for (const text of texts) {
    let document: { jobs?: Record<string, unknown>; runs?: unknown } | null;
    try { document = parse(text); } catch { return undefined; }
    // A composite action's steps sit under `runs`; read them as one job.
    const source = document && typeof document === "object" && document.runs ? JSON.stringify({ jobs: { action: document.runs } }) : text;
    const commands = workflowRunSteps(source).filter((step) => !step.directory || /^\.?\/?$/.test(step.directory)).map((step) => step.command);
    for (const [, value] of text.matchAll(/^\s*arguments\s*:\s*(.*)$/gm)) {
      if (/^[|>&*]|^$/.test(value!.trim())) return undefined;
      commands.push(`gradle ${value!.trim()}`);
    }
    for (const command of commands) {
      const read = gradleTasks(command);
      if (!read) return undefined;
      tasks.push(...read);
    }
  }
  return tasks;
}

/** The variant tasks (`testDebugUnitTest`) CI runs for a project, or undefined when `test`, which runs every
 * variant's unit tests, is the task to use: CI runs it too, or runs something that can't be told apart from it,
 * or names no variant this project has, or the project has test sources those variants never compile. */
export function gradleUnitTestTasks(workflows: readonly string[], project: string, layout: AndroidLayout, testSourceSets: readonly string[]): string[] | undefined {
  const tasks = workflowTasks(workflows);
  if (!tasks) return undefined;
  const variants = new Map(androidVariantNames(layout).map((name) => [`test${capital(name)}UnitTest`, name]));
  const chosen = new Map<string, string>();
  for (const task of tasks) {
    const split = task.lastIndexOf(":");
    const owner = split > 0 ? `:${task.slice(0, split).replace(/^:/, "")}` : split === 0 ? ":" : undefined;
    const name = task.slice(split + 1);
    if (owner !== undefined && !owner.includes("$") && owner !== project) continue;
    const variant = variants.get(name);
    if (variant) { chosen.set(name, variant); continue; }
    if (/^test\w+UnitTest$/.test(name)) continue;
    // Device tests are not unit tests, whatever their task is called.
    if (/androidtest|^connected/i.test(name)) continue;
    if (/^(?:check|build|buildNeeded|buildDependents)$/.test(name) || /test/i.test(name) || /^(?:check|build)?\$/.test(name)) return undefined;
  }
  const covered = [...chosen.values()].map((variant) => capital(variant));
  const compiled = (set: string) => set === "test" || covered.some((variant) => {
    const type = layout.buildTypes.filter((name) => variant.endsWith(capital(name))).sort((a, b) => b.length - a.length)[0]!;
    const flavours = layout.flavours.filter((flavour) => variant.includes(capital(flavour.name)));
    return composed(set.slice("test".length), { buildTypes: [type], flavours });
  });
  return chosen.size && testSourceSets.every(compiled) ? [...chosen.keys()].sort() : undefined;
}
