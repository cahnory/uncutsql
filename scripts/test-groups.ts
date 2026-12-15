// node scripts/test-groups.ts <group>: runs the tests of one group of packages. CI tests each group
// in its own job (.github/workflows/ci.yml), so the tests take as long as the slowest group rather
// than all of them: a runner has 4 cores, which one package's test files already keep busy.
// `rest` holds every package the other groups do not name, so a new package is always tested. A
// group one job tests too slowly is split into shards (`cli-1`, `cli-2`, …), each a group and a job
// of its own that runs its share of the group's test files (Node.js `--test-shard`).
//
// node scripts/test-groups.ts --check: fails when a named package does not exist, or when the CI
// matrices do not list exactly these groups (a group left out would go untested). Part of check:lint.
//
// node scripts/test-groups.ts --commands: prints the commands CI checks `pnpm verify` as, one per
// line: `pnpm check`, then one per group. Release skips its check when CI passed all of them.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { root, workspacePackages } from "./release/workspace.ts";

/** The groups, the slowest packages first, each with the packages it tests; `rest` takes the others. */
const named = {
  cli: ["@uncutsql/cli"],
  postgresql: [
    "@uncutsql/query",
    "@uncutsql/postgresql",
    "@uncutsql/postgresql-driver",
    "@uncutsql/postgresql-corpus",
    "@uncutsql/syntax-coverage",
  ],
  sqlite: [
    "@uncutsql/sqlite",
    "@uncutsql/sqlite-driver",
    "@uncutsql/demo",
    "@uncutsql/libsql",
    "@uncutsql/libsql-driver",
    "@uncutsql/d1",
    "@uncutsql/d1-driver",
  ],
} satisfies Record<string, string[]>;

/** The number of shards of the groups that have some. */
const shards: { [group in keyof typeof named]?: number } = { cli: 3 };

const testGroups = [
  ...Object.keys(named).flatMap((group) => {
    const count = shards[group as keyof typeof named];
    return count === undefined
      ? [group]
      : Array.from({ length: count }, (_, i) => `${group}-${i + 1}`);
  }),
  "rest",
];

/** The names of the packages of `group` (a group or one of its shards), among `names`. */
function packagesOf(group: string, names: string[]): string[] {
  if (!testGroups.includes(group)) {
    throw new Error(`Unknown test group "${group}": ${testGroups.join(", ")}`);
  }
  if (group === "rest") {
    const taken = new Set(Object.values(named).flat());
    return names.filter((name) => !taken.has(name));
  }
  const packages = (named as Record<string, string[] | undefined>)[group.replace(/-\d+$/, "")]!;
  return names.filter((name) => packages.includes(name));
}

/** The `--test-shard` value (`2/3`) of `group`, when it is a shard. */
function shardOf(group: string): string | undefined {
  const [, base, index] = /^(.+)-(\d+)$/.exec(group) ?? [];
  const count = shards[base as keyof typeof named];
  return count === undefined ? undefined : `${index}/${count}`;
}

/**
 * Runs the tests of `group` (its share of them, for a shard), among the packages `names`; given a
 * base, only those that the changes since it can affect (scripts/test-impacted.ts).
 */
export function runGroup(group: string, names: string[], base?: string): void {
  const packages = packagesOf(group, names);
  if (base === undefined) {
    runTests(packages, shardOf(group));
    return;
  }
  execFileSync(
    process.execPath,
    [
      join(root, "scripts/test-impacted.ts"),
      "--base",
      base,
      ...packages.flatMap((name) => ["--only", name]),
    ],
    { cwd: root, env: shardEnv(shardOf(group)), stdio: "inherit" },
  );
}

/**
 * The environment that runs a shard's share of each package's test files. NODE_OPTIONS carries it:
 * `node --test` takes options before the test files only, and every test script ends with them.
 */
function shardEnv(shard: string | undefined): NodeJS.ProcessEnv {
  if (shard === undefined) {
    return process.env;
  }
  const options = [process.env["NODE_OPTIONS"], `--test-shard=${shard}`];
  return { ...process.env, NODE_OPTIONS: options.filter(Boolean).join(" ") };
}

/**
 * Runs the `test` script of `names`, as `pnpm test` does for all packages; given a shard, only its
 * share of each package's test files.
 */
export function runTests(names: string[], shard?: string): void {
  if (names.length === 0) {
    console.log("No package to test.");
    return;
  }
  execFileSync(
    "pnpm",
    [
      "--reporter=append-only",
      "-r",
      "--no-sort",
      "--no-bail",
      "--aggregate-output",
      ...names.flatMap((name) => ["--filter", name]),
      "run",
      "test",
    ],
    {
      cwd: root,
      env: shardEnv(shard),
      stdio: "inherit",
    },
  );
}

function check(): void {
  const names = new Set(workspacePackages().map((p) => p.name));
  const problems = Object.values(named)
    .flat()
    .filter((name) => !names.has(name))
    .map((name) => `${name} is in a test group but is not a workspace package`);
  // Every `test-group: [...]` matrix of the CI workflow lists exactly the groups.
  const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const matrices = [...workflow.matchAll(/^\s*test-group:\s*\[([^\]]*)\]/gm)];
  if (matrices.length === 0) {
    problems.push("ci.yml has no `test-group: [...]` matrix");
  }
  for (const [line, list] of matrices) {
    const listed = list!.split(",").map((g) => g.trim());
    if (listed.join() !== testGroups.join()) {
      problems.push(`ci.yml has "${line.trim()}", expected [${testGroups.join(", ")}]`);
    }
  }
  if (problems.length) {
    throw new Error(`Test groups:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [argument] = process.argv.slice(2);
  if (argument === "--check") {
    check();
  } else if (argument === "--commands") {
    console.log(
      ["pnpm check", ...testGroups.map((g) => `node scripts/test-groups.ts ${g}`)].join("\n"),
    );
  } else if (argument !== undefined) {
    const tested = workspacePackages().filter((p) => {
      const manifest = JSON.parse(readFileSync(join(p.dir, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
      };
      return manifest.scripts?.test !== undefined;
    });
    runGroup(
      argument,
      tested.map((p) => p.name),
    );
  } else {
    throw new Error(
      `Usage: node scripts/test-groups.ts <${testGroups.join("|")}> | --check | --commands`,
    );
  }
}
