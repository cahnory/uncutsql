import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const manifest = read("../package.json");
const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

test("dependencies are core, the dialect, the MySQL driver and effect (ADR 0012 Decision 5)", () => {
  assert.deepEqual(manifest.dependencies, {
    "@uncutsql/core": "workspace:*",
    "@uncutsql/mariadb": "workspace:*",
    "@uncutsql/mysql-driver": "workspace:*",
    effect: "4.1.4",
  });
  assert.deepEqual(
    manifest.devDependencies,
    read("../../mysql-driver/package.json").devDependencies,
  );
});

test("mysql2 stays behind @uncutsql/mysql-driver", () => {
  for (const field of fields) {
    assert.equal(manifest[field]?.mysql2, undefined, field);
  }
  const root = new URL("../", import.meta.url);
  for (const file of globSync(["src/**/*.ts", "tests/**/*.ts"], { cwd: root })) {
    const text = readFileSync(new URL(file, root), "utf8");
    assert.doesNotMatch(text, /from "mysql2(\/[^"]*)?"/, file);
  }
});

test("the entry point exports the executor, its two runs and the target functions", async () => {
  const driver = await import("@uncutsql/mariadb-driver");
  assert.deepEqual(Object.keys(driver).toSorted(), [
    "applyMigrations",
    "executor",
    "parseTarget",
    "redactTarget",
    "rollbackMigration",
  ]);
});
