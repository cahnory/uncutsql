import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const manifest = read("../package.json");
const dialect = read("../../postgresql/package.json");
const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

test("dependencies are core, the dialect, effect and the exact pg pin of ADR 0004", () => {
  assert.deepEqual(manifest.dependencies, {
    "@uncutsql/core": "workspace:*",
    "@uncutsql/postgresql": "workspace:*",
    effect: "4.1.4",
    pg: "8.23.1",
  });
  // The conformance suite is a test-only edge (ADR 0008 Decision 3).
  assert.deepEqual(Object.keys(manifest.devDependencies).toSorted(), [
    "@types/pg",
    "@uncutsql/conformance",
    "tsdown",
  ]);
  assert.equal(manifest.devDependencies["@types/pg"], "8.23.1");
  // The dialect's native tests pin the same client.
  assert.equal(dialect.devDependencies.pg, manifest.dependencies.pg);
});

test("the driver depends on no SQLite or CLI package", () => {
  for (const field of fields) {
    for (const name of Object.keys(manifest[field] ?? {})) {
      assert.doesNotMatch(name, /^@uncutsql\/(sqlite|sqlite-driver|cli)$/, `${field}: ${name}`);
    }
  }
});

test("the dialect keeps pg out of its runtime dependencies and never depends on the driver", () => {
  assert.equal(dialect.dependencies.pg, undefined);
  assert.equal(dialect.peerDependencies?.pg, undefined);
  assert.equal(dialect.optionalDependencies?.pg, undefined);
  for (const field of fields) {
    assert.equal(dialect[field]?.["@uncutsql/postgresql-driver"], undefined, field);
  }
});

test("the dialect exposes its native test harness in development exports only", () => {
  assert.equal(dialect.exports["./native-testing"], "./tests/native/server.ts");
  assert.equal(dialect.publishConfig.exports["./native-testing"], undefined);
  assert.ok(!dialect.files.includes("tests"));
});

test("the entry point exports the executor, the error and the slice 5 and 6 pieces", async () => {
  const driver = await import("@uncutsql/postgresql-driver");
  assert.deepEqual(Object.keys(driver).toSorted(), [
    "PostgresExecutionError",
    "applyMigrations",
    "catalogFingerprint",
    "checkServerVersion",
    "executor",
    "extract",
    "inspectDatabase",
    "parseTarget",
    "redactMessage",
    "redactTarget",
    "rollbackMigration",
    "scriptBody",
    "setUpTransaction",
    "splitScript",
    "transactionSettings",
    "verifyServerVersion",
  ]);
  const error = new driver.PostgresExecutionError({
    appliedIds: [1],
    message: "failed",
    migrationId: 2,
  });
  assert.equal(error._tag, "PostgresExecutionError");
  assert.equal(error.message, "failed");
  assert.deepEqual(error.appliedIds, [1]);
  assert.equal(error.migrationId, 2);
});
