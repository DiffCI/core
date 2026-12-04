import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { buildClosure, buildKey, discoverBuilds, planBuilds, type BuildClosureInput } from "../../src/repo/build-closure.js";

type Repo = Record<string, string>;
/** An in-memory repository: tracked files with their text, and the static imports the graph found. */
function input(files: Repo, imports: Record<string, string[]> = {}, extra: Partial<BuildClosureInput> = {}): BuildClosureInput {
  const closureOf = (file: string): string[] | undefined => {
    if (!(file in imports) && !/\.[cm]?[jt]sx?$/.test(file)) return undefined;
    const seen = new Set<string>();
    const visit = (current: string) => { for (const next of imports[current] ?? []) if (!seen.has(next)) { seen.add(next); visit(next); } };
    visit(file);
    return [...seen];
  };
  return { files: Object.keys(files), read: (path) => files[path], dependenciesOf: closureOf, unresolved: [], ...extra };
}
const closure = (files: Repo, id: string, imports?: Record<string, string[]>, extra?: Partial<BuildClosureInput>) => {
  const targets = discoverBuilds(Object.keys(files));
  return buildClosure(targets.find((target) => target.id === id)!, input(files, imports, extra));
};

const nextApp: Repo = {
  "package.json": "{}", "pnpm-lock.yaml": "lock", "tsconfig.json": "{}", ".env.production": "A=1", "next.config.mjs": "export default {}",
  "app/layout.tsx": "x", "app/page.tsx": "x", "components/Button.tsx": "x", "lib/format.ts": "x", "public/logo.svg": "x",
  "tests/button.test.tsx": "x", "docs/readme.md": "x", "scripts/release.mjs": "x",
};
const nextImports = { "app/page.tsx": ["components/Button.tsx", "lib/format.ts"], "components/Button.tsx": ["lib/format.ts"], "tests/button.test.tsx": ["components/Button.tsx"] };

describe("Next.js build closure", () => {
  it("holds the routes, what they import, public assets, config, env, manifests and the lockfile", () => {
    const result = closure(nextApp, "next.config.mjs", nextImports);
    assert.equal(result.unmodelled, undefined);
    assert.deepEqual(result.files, [".env.production", "app/layout.tsx", "app/page.tsx", "components/Button.tsx", "lib/format.ts", "next.config.mjs", "package.json", "pnpm-lock.yaml", "public/logo.svg", "tsconfig.json"]);
  });

  it("leaves out tests, docs and CI-only scripts that no entry reaches", () => {
    const files = closure(nextApp, "next.config.mjs", nextImports).files;
    for (const excluded of ["tests/button.test.tsx", "docs/readme.md", "scripts/release.mjs"]) assert.ok(!files.includes(excluded), excluded);
  });

  it("is unmodelled when a closure file has an unresolved or computed import", () => {
    const result = closure(nextApp, "next.config.mjs", nextImports, { unresolved: [{ importer: "lib/format.ts", specifier: "./generated" }] });
    assert.match(result.unmodelled ?? "", /unresolved import \.\/generated in lib\/format\.ts/);
    assert.match(closure(nextApp, "next.config.mjs", nextImports, { unresolved: [{ importer: "app/page.tsx", specifier: "x", computed: true }] }).unmodelled ?? "", /computed import/);
    // An unresolved import in a file the build does not reach does not matter.
    assert.equal(closure(nextApp, "next.config.mjs", nextImports, { unresolved: [{ importer: "tests/button.test.tsx", specifier: "./gone" }] }).unmodelled, undefined);
  });
});

const viteApp: Repo = {
  "package.json": "{}", "package-lock.json": "lock", "vite.config.ts": "export default {}", "tsconfig.json": "{}",
  "index.html": '<html><link rel="icon" href="/favicon.svg"><script type="module" src="/src/main.ts"></script></html>',
  "src/main.ts": "x", "src/app.ts": "x", "src/unused.ts": "x", "public/favicon.svg": "x", "src/app.test.ts": "x", "README.md": "x",
};

describe("Vite build closure", () => {
  it("follows the HTML entry's script, linked assets, public files and config", () => {
    const result = closure(viteApp, "vite.config.ts", { "src/main.ts": ["src/app.ts"] });
    assert.equal(result.unmodelled, undefined);
    assert.deepEqual(result.files, ["index.html", "package-lock.json", "package.json", "public/favicon.svg", "src/app.ts", "src/main.ts", "tsconfig.json", "vite.config.ts"]);
  });

  it("is unmodelled for library or Rollup-input builds and for an entry that is not tracked", () => {
    assert.match(closure({ ...viteApp, "vite.config.ts": "export default { build: { lib: { entry: 'src/x.ts' } } }" }, "vite.config.ts").unmodelled ?? "", /library, SSR or Rollup/);
    assert.match(closure({ ...viteApp, "index.html": '<script type="module" src="/src/gone.ts"></script>' }, "vite.config.ts").unmodelled ?? "", /not a tracked file/);
  });
});

const dockerRepo: Repo = {
  Dockerfile: "FROM node:22\nWORKDIR /app\nCOPY package.json pnpm-lock.yaml ./\nRUN pnpm install\nCOPY src ./src\nCOPY --from=build /out /out\n",
  ".dockerignore": "node_modules\ndocs\n*.md\n", "package.json": "{}", "pnpm-lock.yaml": "lock", "src/server.ts": "x", "src/util.ts": "x", "docs/guide.md": "x", "README.md": "x", "tests/a.test.ts": "x",
};

describe("Dockerfile build closure", () => {
  it("holds the Dockerfile, its ignore file and only the context files its COPY lines name", () => {
    const result = closure(dockerRepo, "Dockerfile");
    assert.deepEqual(result.files, [".dockerignore", "Dockerfile", "package.json", "pnpm-lock.yaml", "src/server.ts", "src/util.ts"]);
  });

  it("copies the whole context for COPY . . except what .dockerignore excludes, so docs-only commits reuse", () => {
    const files = { ...dockerRepo, Dockerfile: "FROM node:22\nCOPY . .\n" };
    const result = closure(files, "Dockerfile").files;
    assert.ok(result.includes("src/server.ts") && result.includes("tests/a.test.ts"));
    assert.ok(!result.includes("docs/guide.md") && !result.includes("README.md"), "ignored docs stay out of the key");
    const noIgnore = closure({ ...files, ".dockerignore": "" }, "Dockerfile").files;
    assert.ok(noIgnore.includes("docs/guide.md"), "without an ignore, a docs change changes the image");
  });

  it("honours negated ignore patterns", () => {
    const files = { ...dockerRepo, Dockerfile: "FROM x\nCOPY . .\n", ".dockerignore": "**/*.md\n!README.md\n" };
    const result = closure(files, "Dockerfile").files;
    assert.ok(result.includes("README.md") && !result.includes("docs/guide.md"));
  });

  it("is unmodelled for remote ADD, build arguments, heredocs, mounts and an undeclared nested context", () => {
    for (const [dockerfile, why] of [
      ["FROM x\nADD https://example.com/a.tgz /a\n", /remote/], ["FROM x\nARG DIR=src\nCOPY $DIR /app\n", /build argument/],
      ["FROM x\nCOPY <<EOF /a\nhi\nEOF\n", /heredoc/], ["FROM x\nRUN --mount=type=bind,source=.,target=/s make\n", /mounts files/],
    ] as const) assert.match(closure({ ...dockerRepo, Dockerfile: dockerfile }, "Dockerfile").unmodelled ?? "", why);
    const nested = { ...dockerRepo, "services/api/Dockerfile": "FROM x\nCOPY . .\n" };
    assert.match(closure(nested, "services/api/Dockerfile").unmodelled ?? "", /nested Dockerfile is not declared/);
    const declared = closure(nested, "services/api/Dockerfile", undefined, { dockerContexts: { "services/api/Dockerfile": "." } });
    assert.equal(declared.unmodelled, undefined);
    assert.ok(declared.files.includes("src/server.ts"));
  });

  it("handles a declared nested context directory", () => {
    const repo = { "services/api/Dockerfile": "FROM x\nCOPY src ./src\n", "services/api/src/a.ts": "x", "services/api/notes.md": "x", "other/b.ts": "x" };
    const result = closure(repo, "services/api/Dockerfile", undefined, { dockerContexts: { "services/api/Dockerfile": "services/api" } });
    assert.deepEqual(result.files, ["services/api/Dockerfile", "services/api/src/a.ts"]);
  });
});

describe("Wrangler build closure", () => {
  const worker: Repo = {
    "package.json": "{}", "pnpm-lock.yaml": "lock", "wrangler.toml": 'name = "w"\nmain = "src/index.ts"\n[assets]\ndirectory = "./public"\n',
    "src/index.ts": "x", "src/helper.ts": "x", "src/unused.ts": "x", "public/a.html": "x", "test/a.test.ts": "x",
  };
  it("holds the entry, its imports, assets, config and lockfile", () => {
    assert.deepEqual(closure(worker, "wrangler.toml", { "src/index.ts": ["src/helper.ts"] }).files, ["package.json", "pnpm-lock.yaml", "public/a.html", "src/helper.ts", "src/index.ts", "wrangler.toml"]);
  });
  it("is unmodelled for a custom build, module rules, build output as main and a missing entry in the graph", () => {
    assert.match(closure({ ...worker, "wrangler.toml": 'name = "w"\nmain = "src/index.ts"\n[build]\ncommand = "make"\n' }, "wrangler.toml").unmodelled ?? "", /custom build/);
    assert.match(closure({ ...worker, "wrangler.toml": 'name = "w"\nmain = "dist/worker.js"\n' }, "wrangler.toml").unmodelled ?? "", /not a tracked file/);
    const files = { ...worker, "wrangler.toml": 'name = "w"\nmain = "src/index.html"\n' , "src/index.html": "x" };
    assert.match(closure(files, "wrangler.toml").unmodelled ?? "", /outside the dependency graph/);
  });
});

describe("planBuilds", () => {
  const files: Repo = { ...nextApp, Dockerfile: "FROM x\nCOPY . .\n", ".dockerignore": "docs\n*.md\n" };
  const plan = (changed: string[], extra: { blanket?: string } = {}) => planBuilds({
    ...input(files, nextImports),
    blobAtHead: (path) => files[path] === undefined ? undefined : path,
    blobAtBase: (path) => (changed.includes(path) ? "old" : files[path] === undefined ? undefined : path),
    ...extra,
  });
  const decisions = (result: ReturnType<typeof plan>) => Object.fromEntries(result.map((item) => [item.id, item.decision]));

  it("reuses every build on a docs-only commit and names the build that changed otherwise", () => {
    assert.deepEqual(decisions(plan(["docs/readme.md"])), { Dockerfile: "reuse", "next.config.mjs": "reuse" });
    const changed = plan(["components/Button.tsx"]);
    assert.deepEqual(decisions(changed), { Dockerfile: "build", "next.config.mjs": "build" });
    assert.deepEqual(changed.find((item) => item.id === "next.config.mjs")!.evidence, ["components/Button.tsx"]);
    assert.deepEqual(decisions(plan(["tests/button.test.tsx"])), { Dockerfile: "build", "next.config.mjs": "reuse" }, "a test file is in the image context but not in the Next build");
  });

  it("builds everything when a global fallback or a missing analysis says so", () => {
    const result = plan([], { blanket: "DiffCI fell back to the full suite (lockfile changed)" });
    assert.ok(result.every((item) => item.decision === "build" && item.reason.includes("full suite")));
  });

  it("changes the key with the inputs only", () => {
    const blobs = (overrides: Record<string, string> = {}) => (path: string) => overrides[path] ?? path;
    const list = closure(nextApp, "next.config.mjs", nextImports).files;
    assert.equal(buildKey(list, blobs()), buildKey(list, blobs({ "docs/readme.md": "x" })));
    assert.notEqual(buildKey(list, blobs()), buildKey(list, blobs({ "lib/format.ts": "changed" })));
  });
});
