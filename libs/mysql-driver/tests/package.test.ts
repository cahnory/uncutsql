import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect } from "effect";

import { ConnectionOpener } from "../src/connection-opener.ts";
import { openConnection } from "../src/connection.ts";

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

test("the connection-opener seam is internal: no runtime key anywhere, default is the real opener", async () => {
  // The seam lives in src/connection-opener.ts, imported by relative path only: neither the main
  // entry nor the development ./testing export may gain a runtime key.
  const entry = await import("@uncutsql/mysql-driver");
  const testing = await import("@uncutsql/mysql-driver/testing");
  assert.ok(!("ConnectionOpener" in entry), "no ConnectionOpener runtime key on the main entry");
  assert.ok(!("ConnectionOpener" in testing), "no ConnectionOpener runtime key on ./testing");
  assert.ok(!("ExternalCatalogQueries" in entry), "ExternalCatalogQueries stays type-only");
  // The reference's default service is the real mysql2 opener, so production is unaffected.
  assert.equal(Effect.runSync(ConnectionOpener), openConnection);
});

test("step metadata, classifiers, the group runner and GroupHook are relative-internal only", async () => {
  const entry = await import("@uncutsql/mysql-driver");
  const testing = await import("@uncutsql/mysql-driver/testing");
  for (const name of [
    "GroupHook",
    "capabilityOf",
    "internalTestProfile",
    "runGroup",
    "splitSteps",
    "stepBoundary",
  ]) {
    assert.ok(!(name in entry), `${name} stays off the package root`);
    assert.ok(!(name in testing), `${name} stays off ./testing`);
  }
  assert.equal(manifest.exports["./group-hook"], undefined);
  assert.equal(manifest.exports["./steps"], undefined);
  assert.equal(manifest.publishConfig.exports["./testing"], undefined);
});

test("the entry point exports the executor, the error, the checks and the script protocol", async () => {
  const driver = await import("@uncutsql/mysql-driver");
  assert.equal(Object.keys(driver).length, 22, "exact legacy root runtime key count");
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
  // No adopt, compact or extract (ADR 0010, "Execution loop and executor operations").
  assert.deepEqual(Object.keys(driver.executor).toSorted(), [
    "apply",
    "checkpoint",
    "dialect",
    "experimental",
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
