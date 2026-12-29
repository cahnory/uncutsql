import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const manifest = read("../package.json");
const dialect = read("../../mysql/package.json");
const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

test("dependencies are core, the dialect, effect and the exact mysql2 pin of ADR 0010", () => {
  assert.deepEqual(manifest.dependencies, {
    "@uncutsql/core": "workspace:*",
    "@uncutsql/mysql": "workspace:*",
    effect: "4.1.4",
    mysql2: "3.24.6",
  });
  // The conformance suite is a test-only edge (ADR 0008 Decision 3).
  assert.deepEqual(Object.keys(manifest.devDependencies).toSorted(), [
    "@uncutsql/conformance",
    "tsdown",
  ]);
  assert.equal(manifest.devDependencies["@uncutsql/conformance"], "workspace:*");
  // The dialect's native tests pin the same client.
  assert.equal(dialect.devDependencies.mysql2, manifest.dependencies.mysql2);
});

test("the driver depends on no SQLite, PostgreSQL or CLI package", () => {
  for (const field of fields) {
    for (const name of Object.keys(manifest[field] ?? {})) {
      assert.doesNotMatch(
        name,
        /^@uncutsql\/(sqlite|sqlite-driver|postgresql|postgresql-driver|cli)$/,
        `${field}: ${name}`,
      );
    }
  }
});

test("mysql2 stays only a dev dependency of the dialect, which never depends on the driver", () => {
  assert.equal(dialect.devDependencies.mysql2, "3.24.6");
  for (const field of fields.filter((name) => name !== "devDependencies")) {
    assert.equal(dialect[field]?.mysql2, undefined, field);
  }
  for (const field of fields) {
    assert.equal(dialect[field]?.["@uncutsql/mysql-driver"], undefined, field);
  }
});

test("the dialect exposes its native test harness in development exports only", () => {
  assert.equal(dialect.exports["./native-testing"], "./tests/native/server.ts");
  assert.equal(dialect.publishConfig.exports["./native-testing"], undefined);
  assert.ok(!dialect.files.includes("tests"));
});

test("the test hook is a development export only", async () => {
  assert.equal(manifest.exports["./testing"], "./src/hook.ts");
  assert.equal(manifest.publishConfig.exports["./testing"], undefined);
  assert.deepEqual(manifest.files, ["dist"]);
  const testing = await import("@uncutsql/mysql-driver/testing");
  assert.deepEqual(Object.keys(testing).toSorted(), ["StatementHook"]);
});

test("the entry point exports the executor, the error, the checks and the script protocol", async () => {
  const driver = await import("@uncutsql/mysql-driver");
  assert.deepEqual(Object.keys(driver).toSorted(), [
    "MysqlExecutionError",
    "applyMigrations",
    "catalogFingerprint",
    "checkNameCase",
    "checkScript",
    "checkServerVersion",
    "executor",
    "fingerprintDifferences",
    "historyTables",
    "inspectDatabase",
    "lowerCaseNamesMessage",
    "mysqlExecutor",
    "mysqlProfile",
    "parseColumnType",
    "parseTarget",
    "passwordVariable",
    "redactMessage",
    "redactTarget",
    "rollbackMigration",
    "sessionSqlMode",
    "sessionStatements",
    "splitScript",
  ]);
  // No adopt or compact (ADR 0010, "Execution loop and executor operations").
  assert.deepEqual(Object.keys(driver.executor).toSorted(), [
    "apply",
    "checkpoint",
    "dialect",
    "experimental",
    "extract",
    "name",
    "rollback",
  ]);
  assert.equal(driver.executor.dialect, "mysql");
  // ADR 0040: experimental, accepted as experimentalDriver: "mysql".
  assert.equal(driver.executor.experimental, true);
  assert.equal(driver.executor.name, "mysql");
  const error = new driver.MysqlExecutionError({
    appliedIds: [1],
    message: "failed",
    migrationId: 2,
    statementCount: 4,
    statementNumber: 3,
  });
  assert.equal(error._tag, "MysqlExecutionError");
  assert.equal(error.message, "failed");
  assert.deepEqual(error.appliedIds, [1]);
  assert.equal(error.migrationId, 2);
  assert.equal(error.statementNumber, 3);
  assert.equal(error.statementCount, 4);
});
