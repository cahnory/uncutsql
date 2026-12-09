// node scripts/check-node-compat.ts: checks the packages that accept the running Node.js, as their
// `engines.node` field says. CI runs it on the lowest Node.js a package accepts, while `pnpm verify`
// runs on the workspace's own version.
// 1. A package never depends on a workspace package that needs a newer Node.js.
// 2. Their runtime tests pass (`test`).
// 3. Built and installed from their packed tarballs, the public ones load, and the CLI generates,
//    verifies and applies migrations. The build comes after the tests: tsdown's `exports` option
//    rewrites the package.json files without their test-only entry points (`./conformance`, …).
// CI splits it into jobs: `--group <name>` runs only 1 and 2, on the packages of a test group
// (scripts/test-groups.ts); `--packed` runs only 1 and 3. On pull requests, `--group <name>
// --impacted <base>` runs only the tests the changes since <base> can affect (test-impacted.ts):
// main checks every test.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { root, workspacePackages } from "./release/workspace.ts";
import { runGroup, runTests } from "./test-groups.ts";

const [option, group, impactedOption, base] = process.argv.slice(2);
const grouped = option === "--group" && group !== undefined;
const impacted = impactedOption === undefined || (impactedOption === "--impacted" && base);
if (!(option === undefined || option === "--packed" || (grouped && impacted))) {
  throw new Error(
    "Usage: node scripts/check-node-compat.ts [--group <test group> [--impacted <base>] | --packed]",
  );
}

/** The `[major, minor, patch]` of `version`, with or without a leading `v`. */
const parse = (version: string): number[] => version.replace(/^v/, "").split(".").map(Number);

const atLeast = (version: number[], minimum: number[]): boolean => {
  for (let i = 0; i < 3; i++) {
    if (version[i] !== minimum[i]) {
      return version[i]! > minimum[i]!;
    }
  }
  return true;
};

const running = parse(process.version);
const packages = workspacePackages().map((p) => {
  const manifest = JSON.parse(readFileSync(join(p.dir, "package.json"), "utf8")) as {
    engines?: { node?: string };
    exports?: unknown;
    main?: string;
    scripts?: Record<string, string>;
  };
  const range = manifest.engines?.node;
  const minimum = range === undefined ? undefined : /^>=(\d+\.\d+\.\d+)$/.exec(range)?.[1];
  if (range !== undefined && minimum === undefined) {
    throw new Error(`${p.name}: engines.node "${range}" is not of the form >=x.y.z`);
  }
  return {
    ...p,
    accepted: minimum !== undefined && atLeast(running, parse(minimum)),
    /** Has a module to import, unlike the `uncutsql` placeholder (a bin only). */
    importable: manifest.exports !== undefined || manifest.main !== undefined,
    minimum,
    tested: manifest.scripts?.test !== undefined,
  };
});
const byName = new Map(packages.map((p) => [p.name, p]));
const accepted = packages.filter((p) => p.accepted);
const run = (command: string, args: string[], cwd: string): string =>
  execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

console.log(`Node.js ${process.version}: ${accepted.map((p) => p.name).join(", ")}`);

// In CI, the running version must be the lowest one a package accepts: a lowered engines.node
// without the matching CI change would claim a version that nothing checks.
const lowest = packages
  .flatMap((p) => (p.minimum === undefined ? [] : [parse(p.minimum)]))
  .reduce((a, b) => (atLeast(a, b) ? b : a));
if (process.env["CI"] && !(atLeast(running, lowest) && atLeast(lowest, running))) {
  throw new Error(
    `CI runs Node.js ${process.version}, but the lowest engines.node is >=${lowest.join(".")}. ` +
      "Set the node-version of the Node.js compatibility job in .github/workflows/ci.yml to it.",
  );
}

// 1. Dependencies.
const needNewer = accepted.flatMap((p) =>
  p.runtimeDependencies
    .map((d) => byName.get(d))
    .filter((d) => d !== undefined && !d.accepted)
    .map((d) => `${p.name} accepts ${process.version} but depends on ${d!.name} (>=${d!.minimum})`),
);
if (needNewer.length) {
  throw new Error(
    `Packages depend on packages that need a newer Node.js:\n${needNewer.map((p) => `  ${p}`).join("\n")}\n` +
      "Raise the dependent's engines.node, or make the dependency run on the lower version.",
  );
}

// 2. Runtime tests.
if (option !== "--packed") {
  const tested = accepted.filter((p) => p.tested).map((p) => p.name);
  if (option === "--group") {
    runGroup(group!, tested, base);
  } else {
    runTests(tested);
  }
}
if (option === "--group") {
  process.exit(0);
}

// 3. Packed packages. Overrides make every @uncutsql/* dependency resolve to its tarball, never to
// the version on npm.
execFileSync("pnpm", ["build"], { cwd: root, stdio: "inherit" });
const published = accepted.filter((p) => !p.private);
const work = mkdtempSync(join(tmpdir(), "uncutsql-node-compat-"));
const tarballs = join(work, "tarballs");
for (const p of published) {
  run("pnpm", ["pack", "--pack-destination", tarballs], p.dir);
}
const files = readdirSync(tarballs);
const tarballOf = (name: string): string => {
  const prefix = `${name.replace(/^@/, "").replace("/", "-")}-`;
  const file = files.find((f) => f.startsWith(prefix) && /^\d/.test(f.slice(prefix.length)));
  if (file === undefined) {
    throw new Error(`No tarball for ${name} in ${tarballs}`);
  }
  return `file:${join(tarballs, file)}`;
};
const consumer = join(work, "consumer");
mkdirSync(consumer);
const dependencies = Object.fromEntries(published.map((p) => [p.name, tarballOf(p.name)]));
writeFileSync(
  join(consumer, "package.json"),
  JSON.stringify({ dependencies, name: "consumer", overrides: dependencies, private: true }),
);
run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], consumer);

const failedImports: string[] = [];
for (const p of published.filter((p) => p.importable)) {
  try {
    run(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(p.name)})`],
      consumer,
    );
  } catch {
    failedImports.push(p.name);
  }
}
if (failedImports.length) {
  throw new Error(
    `Packed packages that do not load:\n${failedImports.map((p) => `  ${p}`).join("\n")}`,
  );
}
console.log(`Packed packages load: ${published.filter((p) => p.importable).length}`);

if (byName.get("@uncutsql/cli")?.accepted) {
  const cli = join(consumer, "node_modules/@uncutsql/cli/dist/index.mjs");
  for (const dialect of ["@uncutsql/postgresql", "@uncutsql/sqlite"]) {
    const driver = `${dialect}-driver`;
    const applies = dialect === "@uncutsql/sqlite" && byName.get(driver)?.accepted === true;
    const project = join(consumer, dialect.replace("@uncutsql/", ""));
    mkdirSync(join(project, "schema"), { recursive: true });
    writeFileSync(
      join(project, "uncutsql.config.json"),
      JSON.stringify({ dialect, driver, migrations: "./migrations", schema: "./schema" }),
    );
    const cliRun = (...args: string[]) => {
      try {
        run(process.execPath, [cli, ...args], project);
      } catch (cause) {
        const { stdout } = cause as { stdout?: string };
        throw new Error(`uncutsql ${args.join(" ")} failed with ${dialect}:\n${stdout ?? ""}`, {
          cause,
        });
      }
    };
    const schema = join(project, "schema", "main.uncut.sql");
    writeFileSync(schema, `CREATE TABLE account (id integer PRIMARY KEY, name text NOT NULL);\n`);
    cliRun("generate");
    writeFileSync(
      schema,
      `CREATE TABLE account (id integer PRIMARY KEY, name text NOT NULL, email text);\n` +
        `CREATE TABLE orders (id integer PRIMARY KEY, account_id integer NOT NULL REFERENCES account (id));\n`,
    );
    cliRun("generate");
    cliRun("verify");
    if (applies) {
      cliRun("apply", join(project, "app.db"));
    }
    console.log(`CLI with ${dialect}: generate, verify${applies ? ", apply" : ""}`);
  }
}

// Kept when a step fails, to look into.
rmSync(work, { force: true, recursive: true });
