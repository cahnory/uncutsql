// node scripts/test-groups.ts <group>: runs the tests of one group of packages. CI tests each group
// in its own job (.github/workflows/ci.yml), so the tests take as long as the slowest group rather
// than all of them: a runner has 4 cores, which one package's test files already keep busy.
// `rest` holds every package the other groups do not name, so a new package is always tested.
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
    "@uncutsql/postgresql",
    "@uncutsql/postgresql-driver",
    "@uncutsql/postgresql-corpus",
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

const testGroups = [...Object.keys(named), "rest"];

/** The names of the packages of `group`, among `names`. */
export function packagesOf(group: string, names: string[]): string[] {
  if (group === "rest") {
    const taken = new Set(Object.values(named).flat());
    return names.filter((name) => !taken.has(name));
  }
  const packages = (named as Record<string, string[] | undefined>)[group];
  if (packages === undefined) {
    throw new Error(`Unknown test group "${group}": ${testGroups.join(", ")}`);
  }
  return names.filter((name) => packages.includes(name));
}

/** Runs the `test` script of `names`, as `pnpm test` does for all packages. */
export function runTests(names: string[]): void {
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
    { cwd: root, stdio: "inherit" },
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
    runTests(
      packagesOf(
        argument,
        tested.map((p) => p.name),
      ),
    );
  } else {
    throw new Error(
      `Usage: node scripts/test-groups.ts <${testGroups.join("|")}> | --check | --commands`,
    );
  }
}
