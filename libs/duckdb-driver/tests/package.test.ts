import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const manifest = read("../package.json");
const dialect = read("../../duckdb/package.json");
const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

test("dependencies are core, the dialect, effect and the exact @duckdb/node-api pin", () => {
  assert.deepEqual(manifest.dependencies, {
    "@duckdb/node-api": "2.0.1-r.1",
    "@uncutsql/core": "workspace:*",
    "@uncutsql/duckdb": "workspace:*",
    effect: "4.1.4",
  });
  // The conformance suite is a test-only edge (ADR 0008 Decision 3).
  assert.deepEqual(Object.keys(manifest.devDependencies).toSorted(), [
    "@uncutsql/conformance",
    "tsdown",
  ]);
  assert.equal(manifest.devDependencies["@uncutsql/conformance"], "workspace:*");
});

test("the driver and the dialect pin the same @duckdb/node-api, so they move together", () => {
  assert.equal(
    dialect.devDependencies["@duckdb/node-api"],
    manifest.dependencies["@duckdb/node-api"],
  );
});

test("the driver depends on no SQLite, PostgreSQL, MySQL or CLI package", () => {
  for (const field of fields) {
    for (const name of Object.keys(manifest[field] ?? {})) {
      assert.doesNotMatch(
        name,
        /^@uncutsql\/(sqlite|postgresql|mysql|mariadb)(-driver)?$|^@uncutsql\/cli$/,
        `${field}: ${name}`,
      );
    }
  }
});

test("the dialect keeps @duckdb/node-api out of its runtime dependencies and never depends on the driver", () => {
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    assert.equal(dialect[field]?.["@duckdb/node-api"], undefined, field);
  }
  for (const field of fields) {
    assert.equal(dialect[field]?.["@uncutsql/duckdb-driver"], undefined, field);
  }
});

test("the entry point exports the executor and the script and target pieces", async () => {
  const driver = await import("@uncutsql/duckdb-driver");
  assert.deepEqual(Object.keys(driver).toSorted(), [
    "DuckdbExecutionError",
    "applyMigrations",
    "checkScript",
    "executor",
    "parseTarget",
    "rollbackMigration",
    "splitScript",
  ]);
  // No adopt, compact or extract (ADR 0014 Decision 7).
  assert.deepEqual(Object.keys(driver.executor).toSorted(), [
    "apply",
    "checkpoint",
    "dialect",
    "experimental",
    "name",
    "rollback",
  ]);
  assert.equal(driver.executor.dialect, "duckdb");
  // ADR 0040: experimental, accepted as experimentalDriver: "duckdb".
  assert.equal(driver.executor.experimental, true);
  assert.equal(driver.executor.name, "duckdb");
  const error = new driver.DuckdbExecutionError({
    appliedIds: [1],
    message: "failed",
    migrationId: 2,
    statementNumber: 3,
  });
  assert.equal(error._tag, "DuckdbExecutionError");
  assert.equal(error.message, "failed");
  assert.deepEqual(error.appliedIds, [1]);
  assert.equal(error.migrationId, 2);
  assert.equal(error.statementNumber, 3);
});

test("the entry point's sources import no @duckdb/node-api type", () => {
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.doesNotMatch(index, /from "@duckdb\//);
  assert.doesNotMatch(index, /export \* from/);
});
