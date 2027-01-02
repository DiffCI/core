import { outerBlocks } from "./android.js";

/**
 * Words such as `gradle`, `rootProject` and `configure` can reach other projects, so a script plugin with one
 * requires full validation (gradle.ts, scriptChangesLayout). These uses can't, and are removed before that check
 * (#627). Each is a literal form; a name or path that is computed stays, and so does every other use.
 */

const IMPORT = /^[ \t]*import[ \t]+(?:static[ \t]+)?[\w.*]+(?:[ \t]+as[ \t]+\w+)?[ \t]*;?[ \t]*$/gm;
/** `apply plugin: "org.jlleitschuh.gradle.ktlint"`: which plugin it is, not what the word means here. */
const PLUGIN_ID = /(\bapply\s*\(?\s*plugin\s*[:=]\s*)(["'])[\w.-]+\2/g;
const URL = /(["'])https?:\/\/[^"'$\\\s]*\1/g;
/** `tasks.named("docs").configure { }` is `tasks.named("docs") { }`. */
const NAMED_TASK = /\btasks\s*\.\s*named\s*\(\s*(["'])([\w-]+)\1\s*(?:,\s*[\w.]+(?:::class(?:\.java)?)?\s*)?\)\s*\.\s*configure\b/g;
/** Tasks that decide what is compiled or which tests run. */
const BUILDS_TESTS = /compile|classes|resources|test|jar|kapt|ksp|generate/i;
/** A tool's configuration file. The extension rules out a folder, which could hold sources. */
const ROOT_FILE = /\brootProject\s*\.\s*file\s*\(\s*(["'])((?:[\w.-]+\/)*[\w.-]+\.(?:xml|ya?ml|properties|json|toml|txt|cfg|pro|html))\1\s*\)/g;
const WHEN_READY = /^gradle\s*\.\s*taskGraph\s*\.\s*whenReady$/;
/** What a listener could do to the tasks of other projects: give them other files, or set one of their properties. */
const CHANGES_TASKS = /\b(?:source|setSource|classpath|inputs|outputs|from|into|include|exclude|options|filter|dependsOn|setProperty|metaClass|invokeMethod)\b|\.\s*\w+\s*[-+]?=(?![=~])/;

export function withoutHarmlessWords(script: string): string {
  let text = script.replace(IMPORT, "").replace(PLUGIN_ID, "$1$2$2").replace(URL, "$1$1")
    .replace(NAMED_TASK, (whole, _quote, name: string) => BUILDS_TESTS.test(name) ? whole : "tasks.named")
    .replace(ROOT_FILE, (whole, _quote, path: string) => path.split("/").includes("..") ? whole : "file()");
  for (const { header, body } of outerBlocks(text).blocks) {
    // The rest of the script's words are still checked, those in this block included.
    if (WHEN_READY.test(header) && !CHANGES_TASKS.test(body)) text = text.replace(/\bgradle\s*\.\s*taskGraph\s*\.\s*whenReady\b(?=\s*\{)/, "");
  }
  return text;
}
