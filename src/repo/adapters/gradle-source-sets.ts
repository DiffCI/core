import { posix } from "node:path";
import { elementName, outerBlocks, withoutStrings } from "./android.js";

/**
 * Literal folders that a build file's `sourceSets` block adds to source sets (#623). Gradle files are code, so
 * the whole file is read or nothing is: one statement in another form, a `sourceSets` outside the one place it
 * is looked for, or a folder that isn't a plain path inside the project returns undefined, and the adapter
 * requires full validation.
 */

const KINDS = ["java", "kotlin", "res", "assets", "resources"] as const;
export type SourceKind = (typeof KINDS)[number];
export interface AddedFolder {
  /** The source set as the build file names it: `main`, `testDebug`. */
  set: string;
  kind: SourceKind;
  /** Folder relative to the project, without a trailing slash. Resources may lie outside it (`../media/…`, #627). */
  dir: string;
}

/** `android`, or the same block by its type: `configure<ApplicationExtension>`. */
const ANDROID_BLOCK = /^(?:android|(?:extensions\s*\.\s*)?configure\s*<\s*(?:[a-z]\w*\.)*(?:Application|Library|Test|DynamicFeature|Common|Base|BaseApp)(?:Module)?Extension\s*>)$/;

/** A folder written as a string, `$projectDir/schemas`, or either inside `files(...)`; relative to the project. */
function folder(written: string, outside: boolean): string | undefined {
  const wrapped = /^files?\s*\(\s*(.*?)\s*\)$/.exec(written);
  const match = /^(["'])(?:\$projectDir\/|\$\{\s*projectDir\s*\}\/)?([^"'$\\]+)\1(?:\s*\.\s*toString\s*\(\s*\))?$/.exec(wrapped ? wrapped[1]! : written);
  if (!match || /^\/|^[A-Za-z][\w+.-]*:/.test(match[2]!)) return undefined;
  // Groovy interpolates double quotes only, so `'$projectDir/x'` is a folder with that odd name.
  if (match[1] === "'" && written.includes("$")) return undefined;
  const dir = posix.normalize(match[2]!).replace(/\/$/, "");
  return dir === "." || dir === ".." || dir.startsWith("../") && !outside ? undefined : dir;
}

/** One folder, several separated by commas, or a list of them. */
function folders(written: string, outside: boolean): string[] | undefined {
  const list = /^(?:(?:listOf|setOf)\s*\(([^()]*)\)|\[([^[\]]*)\])$/.exec(written);
  const items = (list ? list[1] ?? list[2]! : written).split(",").map((item) => folder(item.trim(), outside));
  return items.every((item) => item !== undefined) ? items as string[] : undefined;
}

/** The folders of `srcDir 'x'`, `srcDirs("x", "y")`, `srcDirs += 'x'`, `directories.add("x")` and the like. */
function addedFolders(statement: string, defaultFolder: string, outside: boolean): string[] | undefined {
  const call = /^(?:srcDirs?|directories\s*\.\s*(?:add|addAll))\s*\((.*)\)$/.exec(statement) ?? /^srcDirs?\s+(["'[].*)$/.exec(statement)
    ?? /^(?:srcDirs|directories)\s*\+=\s*(.+)$/.exec(statement);
  if (call) return folders(call[1]!.trim(), outside);
  // An assignment replaces the default folder unless it repeats it.
  const assigned = /^srcDirs\s*=\s*(.+)$/.exec(statement);
  const dirs = assigned ? folders(assigned[1]!.trim(), outside) : undefined;
  return dirs?.includes(defaultFolder) ? dirs : undefined;
}

/** The `sourceSets` blocks of a build file, in the place its kind of project declares them. */
function sourceSetBlocks(text: string, android: boolean): string[] {
  const top = outerBlocks(text).blocks;
  return (android
    ? [...top.filter(({ header }) => header === "android.sourceSets"), ...top.filter(({ header }) => ANDROID_BLOCK.test(header)).flatMap(({ body }) => outerBlocks(body).blocks.filter(({ header }) => header === "sourceSets"))]
    : top.filter(({ header }) => header === "sourceSets")).map(({ body }) => body);
}

/** A build file without the `sourceSets` blocks that only add literal folders: what else it says. */
export function withoutSourceSets(text: string): string {
  for (const android of [true, false]) {
    if (readSourceSetFolders(text, android)) return sourceSetBlocks(text, android).reduce((rest, body) => rest.replace(body, () => ""), text);
  }
  return text;
}

/** The folders added, and every source set the block names: naming one may create it, even with an empty body.
 * `text` has its comments removed. Android projects declare source sets inside `android`, others at the top level. */
export function readSourceSetFolders(text: string, android: boolean): { sets: Set<string>; added: AddedFolder[] } | undefined {
  const bodies = sourceSetBlocks(text, android);
  if (withoutStrings(text).match(/\bsourceSets\b/g)?.length !== bodies.length) return undefined;

  const added: AddedFolder[] = [];
  const sets = new Set<string>();
  const readKind = (set: string, kind: string, statement: string): boolean => {
    if (!(KINDS as readonly string[]).includes(kind)) return false;
    const dirs = addedFolders(statement, `src/${set}/${kind}`, kind === "resources");
    for (const dir of dirs ?? []) added.push({ set, kind: kind as SourceKind, dir });
    return dirs !== undefined;
  };
  const readSet = (set: string, body: string): boolean => {
    sets.add(set);
    const { blocks, statements } = outerBlocks(body);
    return statements.every((statement) => {
      const match = /^(\w+)\s*\.\s*([\s\S]+)$/.exec(statement);
      return match !== null && readKind(set, match[1]!, match[2]!);
    }) && blocks.every(({ header, body: inner }) => {
      const content = outerBlocks(inner);
      return !content.blocks.length && content.statements.every((statement) => readKind(set, header, statement));
    });
  };
  for (const body of bodies) {
    const { blocks, statements } = outerBlocks(body);
    for (const statement of statements) {
      const match = /^(\w+)\s*\.\s*([\s\S]+)$/.exec(statement);
      if (!match || !readSet(match[1]!, match[2]!)) return undefined;
    }
    for (const { header, body: inner } of blocks) {
      // `create("x")` and `all { }` say more than where a known source set's files are.
      const set = /^(?:create|register|maybeCreate|val)\b/.test(header) ? undefined : elementName(header);
      if (!set || !readSet(set, inner)) return undefined;
    }
  }
  return { sets, added };
}
