import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("dependencies are core, libsql, sqlite, sqlite-driver, effect and libsql 0.5.29 exactly", () => {
  assert.deepEqual(manifest.dependencies, {
    "@uncutsql/core": "workspace:*",
    "@uncutsql/libsql": "workspace:*",
    "@uncutsql/sqlite": "workspace:*",
    "@uncutsql/sqlite-driver": "workspace:*",
    effect: "4.1.4",
    libsql: "0.5.29",
  });
  assert.equal(manifest.peerDependencies, undefined);
});

test("the entry point exports the executor, apply, rollback and the error", async () => {
  const driver = await import("@uncutsql/libsql-driver");
  assert.deepEqual(Object.keys(driver).toSorted(), [
    "LibsqlExecutionError",
    "applyMigrations",
    "executor",
    "rollbackMigration",
  ]);
  assert.equal(driver.executor.dialect, "libsql");
  assert.equal(driver.applyMigrations, driver.executor.apply);
  assert.equal(driver.rollbackMigration, driver.executor.rollback);
});
