// SPDX-License-Identifier: MIT
/**
 * Which build runs the tests of a repository that commits both a root `pom.xml` and Gradle settings?
 *
 * The two builds can have different modules, tests and dependencies, so a selection is only right for the one CI
 * runs. The GitHub workflows say which that is. An answer needs both halves: a root command that plainly runs one
 * build's tests, and nothing anywhere that may run the other's. A script, a Makefile, another CI system's file or
 * an action that can't be read counts against an answer, and without one the repository keeps full validation.
 */
import { posix } from "node:path";
import { parse } from "yaml";

export type JvmBuild = "maven" | "gradle";

/** What one command line does with a build: runs its tests, can't run them, or may. */
type Use = "tests" | "none" | "unclear";

interface Call { build: JvmBuild; use: Use; root: boolean }

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const ACTION = /(?:^|\/)action\.ya?ml$/;
/** Other CI systems, which this reader doesn't parse: one counts as running every build it names. A file left
 * behind may still be in use, and one that names neither build can't be read (a shared Jenkins pipeline). */
const OTHER_CI = /^(?:\.circleci\/.+|\.gitlab-ci\.ya?ml|\.gitlab\/.+\.ya?ml|\.travis\.ya?ml|\.?appveyor\.ya?ml|azure-pipelines[^/]*\.ya?ml|\.azure(?:-pipelines)?\/.+|bitbucket-pipelines\.ya?ml|Jenkinsfile[^/]*|\.buildkite\/.+|\.teamcity\/.+|\.semaphore\/.+|\.drone\.ya?ml|\.cirrus\.ya?ml|\.woodpecker(?:\.ya?ml|\/.+)|\.builds\/.+|cloudbuild\.ya?ml|buildspec\.ya?ml)$/i;
/** Files a CI step can run or hand to a tool that runs commands. */
const COMMAND_FILE = /(?:\.(?:sh|bash|zsh|ps1|psm1|bat|cmd|py|rb|pl|mk|just|[cm]?[jt]s|groovy|kts)|(?:^|\/)(?:(?:GNU)?[Mm]akefile|[Jj]ustfile|Taskfile\.ya?ml|package\.json|composer\.json|build\.xml|tox\.ini|noxfile\.py|Rakefile|Earthfile|Dockerfile[^/]*|[^/]*\.Dockerfile|docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml))$/;
/** The wrappers themselves, and source trees, whose files name the tools without CI running them. */
const NOT_A_COMMAND_FILE = /(?:^|\/)(?:gradlew|mvnw)(?:\.bat|\.cmd)?$|(?:^|\/)(?:node_modules|src\/(?:main|test))\//;

const TOOL: ReadonlyArray<[JvmBuild, RegExp]> = [
  ["maven", /(?:^|[\\/])(?:mvnw?|mvnd|mvnw\.cmd|mvn\.cmd)$/],
  ["gradle", /(?:^|[\\/])(?:gradlew(?:\.bat)?|gradle)$/],
];
/** Either tool named anywhere, for text that is not read command by command. */
const MENTION: Record<JvmBuild, RegExp> = {
  maven: /(?<![\w-])(?:mvnw?|mvnd)(?![\w-])/g,
  gradle: /(?<![\w-])gradlew?(?![\w-])/g,
};

const MAVEN_TEST_PHASE = /^(?:test|prepare-package|package|pre-integration-test|integration-test|post-integration-test|verify|install|deploy)$/;
const MAVEN_OTHER_PHASE = /^(?:clean|pre-clean|post-clean|validate|initialize|generate-sources|process-sources|generate-resources|process-resources|compile|process-classes|generate-test-sources|process-test-sources|generate-test-resources|process-test-resources|test-compile|process-test-classes|site|site-deploy)$/;
const MAVEN_VALUE_OPTION = /^(?:-P|--activate-profiles|-pl|--projects|-s|--settings|-gs|--global-settings|-t|--toolchains|-gt|--global-toolchains|-T|--threads|-rf|--resume-from|-l|--log-file|-D|--define|-b|--builder|-ep|--encrypt-password|-emp|--encrypt-master-password)$/;
const MAVEN_SKIPS_TESTS = /^(?:-D|--define=?)(?:skipTests|maven\.test\.skip)(?:=true)?$/;

const GRADLE_TEST_TASK = /^(?:test|check|build)$/;
/** Tasks of Gradle and its core plugins that never run tests. Any other name may. */
const GRADLE_OTHER_TASK = /^(?:clean|assemble|jar|war|classes|testClasses|compileJava|compileTestJava|compileKotlin|javadoc|javadocJar|sourcesJar|dependencies|dependencyInsight|projects|properties|tasks|help|wrapper|init|publish|publishToMavenLocal|publishAllPublicationsTo\w+|sign\w*Publications?)$/;
const GRADLE_VALUE_OPTION = /^(?:-x|--exclude-task|-P|--project-prop|-D|--system-prop|-I|--init-script|-g|--gradle-user-home|--max-workers|--console|--warning-mode|--project-cache-dir|--priority|-F|--dependency-verification)$/;

/** Actions that run neither build. `gradle/actions/setup-gradle` and the like are read by their `arguments`. */
const NEUTRAL_ACTION = /^(?:actions\/[\w-]+(?:\/[\w-]+)*|github\/codeql-action\/.+|gradle\/(?:actions\/(?:setup-gradle|wrapper-validation|dependency-submission)|gradle-build-action|wrapper-validation-action)|graalvm\/setup-graalvm|codecov\/codecov-action|coverallsapp\/github-action|docker\/(?:login|setup-buildx|setup-qemu|metadata)-action|softprops\/action-gh-release|peter-evans\/[\w-]+|peaceiris\/actions-gh-pages|jamesives\/github-pages-deploy-action|crazy-max\/ghaction-import-gpg|dorny\/(?:test-reporter|paths-filter)|mikepenz\/action-junit-report|ossf\/scorecard-action|step-security\/harden-runner|dependabot\/fetch-metadata|diffci\/core)$/i;

const BUILDS = ["maven", "gradle"] as const;
/** The builds that text names as a command: `~/.gradle/caches` and `org.gradle.daemon` are not one. */
const named = (text: string): JvmBuild[] => BUILDS.filter((build) => [...text.matchAll(MENTION[build])].some(({ 0: name, index }) => {
  const before = /[\w./\\~-]*$/.exec(text.slice(Math.max(0, index - 200), index))![0];
  const after = /^[\w./\\-]*/.exec(text.slice(index + name.length, index + name.length + 200))![0];
  return TOOL.some(([, tool]) => tool.test(before + name + after.replace(/\.+$/, "")));
}));
const unclear = (builds: readonly JvmBuild[]): Call[] => builds.map((build) => ({ build, use: "unclear", root: false }));

interface Repository { files: ReadonlySet<string>; read(path: string): string }

/** The calls to either build in shell text. */
function buildCalls(text: string, root: boolean, repository: Repository): Call[] {
  const calls: Call[] = [];
  // Redirections are dropped, so `2>&1` does not read as a task.
  const lines = text.replace(/\$\{\{[\s\S]*?\}\}/g, "$").replace(/[\\`^]\r?\n/g, " ").replace(/\d?>+[ \t]*&?(?:\$\w+|"[^"$`\n]*"|[^\s$()"`;&|]+)/g, " ")
    .split(/\r?\n/).filter((line) => !/^\s*#/.test(line));
  // A step that changes directory runs what follows somewhere else.
  const atRoot = root && !/(?:^|[\s;&|(])(?:cd|pushd|Set-Location)\s/.test(lines.join("\n"));
  for (const segment of lines.join("\n").split(/\n|&&|\|\||[;|&()]/)) {
    const words = segment.trim().split(/\s+/).map((word) => word.replace(/["'`]/g, ""));
    let found = false;
    for (let at = 0; at < words.length; at++) {
      const build = TOOL.find(([, name]) => name.test(words[at]!))?.[0];
      if (!build) continue;
      found = true;
      // `MVN=./mvnw` names a command that runs somewhere this doesn't follow.
      if (/^\w+=/.test(words[at]!)) { calls.push(...unclear([build])); break; }
      // `chmod +x gradlew` and `which mvn` name the tool and run nothing.
      if (at > 0 && /^(?:chmod|which|type|ls|test|\[|cat|git|cp|mv|rm|dos2unix|echo|stat|file|apt|apt-get|brew|choco|sdk)$/.test(words.find((word) => word !== "sudo")!)) break;
      // Anything between the start and the tool other than settings and known prefixes is not read.
      const plain = words.slice(0, at).some((word) => /^(?:@diffci\/cli|diffci)(?:@|$)/.test(word)) || words.slice(0, at).every((word) => /^\w+=/.test(word) || /^(?:sudo|time|bash|sh|env|exec|xvfb-run|-a|-e|call|then|do|else|!|if)$/.test(word));
      const path = words[at]!.replace(/\\/g, "/");
      const here = atRoot && plain && !/^(?:\.\.|\/)|^(?:\.\/)?[^./][^/]*\//.test(path);
      calls.push({ build, ...(build === "maven" ? mavenUse : gradleUse)(words.slice(at + 1), here) });
      break;
    }
    if (found) continue;
    calls.push(...unclear(named(segment)));
    // A script the step runs or names, whatever its extension. One that is not in the repository can't be read.
    const command = words.find((word) => word && !/^\w+=/.test(word) && !/^(?:sudo|time|bash|sh|env|exec|source|\.)$/.test(word) && !word.startsWith("-")) ?? "";
    for (const word of words) {
      const path = posix.normalize(word.replace(/\\/g, "/"));
      if (atRoot && repository.files.has(path) && !NOT_A_COMMAND_FILE.test(path)) {
        if (word === command) calls.push(...unclear(named(repository.read(path))));
      } else if (word === command && /^(?:\.{0,2}\/|[\w.-]+\/)/.test(word.replace(/\\/g, "/")) && !/^\/(?:usr|bin|opt|etc)\//.test(word)) calls.push(...unclear(BUILDS));
    }
  }
  return calls;
}

function mavenUse(words: readonly string[], root: boolean): { use: Use; root: boolean } {
  let use: Use = "none", goals = 0, skip = false, onlyInfo = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word.startsWith("#")) break;
    const file = /^(?:-f|--file)$/.test(word) ? words[++i] ?? "" : /^(?:--file=|-f=?)(.+)$/.exec(word)?.[1];
    if (file !== undefined) { if (!/^(?:\.\/)?pom\.xml$/.test(file)) root = false; continue; }
    if (MAVEN_SKIPS_TESTS.test(word) || /^(?:-D|--define)$/.test(word) && /^(?:skipTests|maven\.test\.skip)(?:=true)?$/.test(words[i + 1] ?? "")) skip = true;
    if (/^(?:--version|-version|-v|--help|-h)$/.test(word)) onlyInfo = true;
    if (MAVEN_VALUE_OPTION.test(word)) { i++; continue; }
    if (word.startsWith("-") || !word) continue;
    goals++;
    if (MAVEN_TEST_PHASE.test(word)) use = use === "unclear" ? use : "tests";
    else if (MAVEN_OTHER_PHASE.test(word)) continue;
    // A plugin goal runs that plugin alone, unless it is one that runs tests.
    else if (/:/.test(word) && !word.includes("$") && !/surefire|failsafe|test|exec|invoker|pitest|antrun/i.test(word)) continue;
    else use = "unclear";
  }
  // Without a goal, Maven runs the POM's `defaultGoal`.
  if (!goals && !onlyInfo) use = "unclear";
  return { use: skip && use === "tests" ? "none" : use, root };
}

function gradleUse(words: readonly string[], root: boolean): { use: Use; root: boolean } {
  let use: Use = "none", tasks = 0, skip = false, onlyInfo = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word.startsWith("#")) break;
    if (/^(?:-p|--project-dir|-b|--build-file|-c|--settings-file)(?:=|$)/.test(word)) { root = false; if (!word.includes("=")) i++; continue; }
    if (/^(?:-x|--exclude-task)$/.test(word) && /^:?test$/.test(words[i + 1] ?? "")) skip = true;
    if (/^(?:--version|-v|--stop|--help|-h|--status)$/.test(word)) onlyInfo = true;
    if (GRADLE_VALUE_OPTION.test(word)) i++;
    else if (word.startsWith("-") || !word) continue;
    else {
      tasks++;
      const name = word.slice(word.lastIndexOf(":") + 1);
      if (word.includes("$") || !GRADLE_TEST_TASK.test(name) && !GRADLE_OTHER_TASK.test(name)) use = "unclear";
      else if (GRADLE_TEST_TASK.test(name) && use !== "unclear") use = "tests";
    }
  }
  // Without a task, Gradle runs the build file's default tasks. `-x test` can leave other test tasks in `check`.
  if (!tasks && !onlyInfo || skip && use === "tests") use = "unclear";
  return { use, root };
}

const disabled = ({ if: condition }: Record<string, unknown>): boolean => condition === false || typeof condition === "string" && /^\s*(?:\$\{\{\s*)?false(?:\s*\}\})?\s*$/.test(condition);
const values = (value: unknown): JvmBuild[] => named(JSON.stringify(value ?? "").replace(/"/g, " "));
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Every call in a workflow or composite action, or undefined when something in it can't be read. */
function workflowCalls(text: string, repository: Repository): Call[] | undefined {
  let document: unknown;
  try { document = parse(text); } catch { return undefined; }
  if (!isRecord(document)) return undefined;
  const action = isRecord(document.runs) ? document.runs : undefined;
  // A JavaScript or Docker action runs its own code.
  if (action && !Array.isArray(action.steps)) return undefined;
  const jobs = action ? [action] : isRecord(document.jobs) ? Object.values(document.jobs) : undefined;
  if (!jobs) return undefined;
  const calls: Call[] = [];
  const directory = (value: unknown): unknown => isRecord(value) && isRecord(value.defaults) && isRecord(value.defaults.run) ? value.defaults.run["working-directory"] : undefined;
  for (const job of jobs) {
    if (!isRecord(job)) return undefined;
    if (disabled(job)) continue;
    // `${{ matrix.tool }} test` and `$BUILD`: a build named in a value runs where this doesn't follow.
    calls.push(...unclear(values([document.env, job.env, job.strategy])));
    if (job.uses !== undefined) {
      // A reusable workflow of this repository is read as a file of its own.
      if (typeof job.uses !== "string" || !job.uses.startsWith("./")) return undefined;
      continue;
    }
    if (!Array.isArray(job.steps)) return undefined;
    for (const step of job.steps) {
      if (!isRecord(step)) return undefined;
      if (disabled(step)) continue;
      calls.push(...unclear(values(step.env)));
      const inputs = isRecord(step.with) ? step.with : {};
      if (step.uses !== undefined) {
        if (typeof step.uses !== "string") return undefined;
        const name = step.uses.split("@")[0]!;
        if (!name.startsWith("./") && !NEUTRAL_ACTION.test(name)) return undefined;
        if (/^actions\/github-script$/i.test(name)) calls.push(...unclear(values(inputs)));
        if (/^gradle\//i.test(name) && inputs.arguments !== undefined) {
          calls.push(...buildCalls(`gradle ${String(inputs.arguments).replace(/\r?\n/g, " ")}`, inputs["build-root-directory"] === undefined, repository));
        }
        continue;
      }
      if (typeof step.run !== "string") return undefined;
      const from = step["working-directory"] ?? directory(job) ?? directory(document);
      calls.push(...buildCalls(step.run, from === undefined || from === null || typeof from === "string" && /^(?:\.\/?)?$/.test(from), repository));
    }
  }
  return calls;
}

/** The build whose tests the GitHub workflows run, or undefined when they run both, neither, or can't be read. */
export function jvmBuildRunByCi(files: readonly string[], read: (path: string) => string): JvmBuild | undefined {
  const calls: Call[] = [];
  const repository = { files: new Set(files), read };
  try {
    for (const file of files) {
      const workflow = WORKFLOW.test(file);
      if (workflow || ACTION.test(file)) {
        const found = workflowCalls(read(file), repository);
        if (!found) return undefined;
        // An action only counts as use when a workflow reaches it, which is not followed.
        calls.push(...workflow ? found : found.map((call) => ({ ...call, root: false })));
      } else if (OTHER_CI.test(file)) {
        const builds = named(read(file));
        if (!builds.length) return undefined;
        calls.push(...unclear(builds));
      } else if (COMMAND_FILE.test(file) && !NOT_A_COMMAND_FILE.test(file) && !/\.gradle\.kts$/.test(file)) {
        calls.push(...unclear(named(read(file))));
      } else if (/(?:^|\/)pom\.xml$/.test(file)) {
        // One build can run the other (exec-maven-plugin, an Exec task).
        if (/gradlew|<executable>[^<]*gradle/.test(read(file))) calls.push(...unclear(["gradle"]));
      } else if (/\.gradle(?:\.kts)?$/.test(file) && /["'](?:[^"'\s]*\/)?mvnw?["'\s]/.test(read(file))) calls.push(...unclear(["maven"]));
    }
  } catch { return undefined; }
  const chosen = BUILDS.filter((build) => calls.some((call) => call.build === build && call.use === "tests" && call.root));
  if (chosen.length !== 1) return undefined;
  const other = chosen[0] === "maven" ? "gradle" : "maven";
  return calls.some((call) => call.build === other && call.use !== "none") ? undefined : chosen[0];
}
