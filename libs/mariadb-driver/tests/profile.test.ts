// MariaDB's driver profile (ADR 0012 Decision 4), checked without a server.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import type { DatabaseSchema } from "@uncutsql/core";
import { dialect } from "@uncutsql/mariadb";
import { executor } from "@uncutsql/mariadb-driver";
import { mysqlExecutor, mysqlProfile, sessionStatements } from "@uncutsql/mysql-driver";

import {
  checkServerVersion,
  mariadbColumnDefault,
  mariadbFingerprintQueries,
  mariadbInspectionQueries,
  mariadbProfile,
  mariadbSessionSettings,
  parseMariadbColumnType,
} from "../src/profile.ts";

test("the executor is mysqlExecutor under MariaDB's profile", () => {
  assert.deepEqual(Object.keys(executor).toSorted(), [
    "apply",
    "checkpoint",
    "dialect",
    "experimental",
    "name",
    "rollback",
  ]);
  assert.equal(executor.dialect, "mariadb");
  // ADR 0040: experimental, accepted as experimentalDriver: "mariadb".
  assert.equal(executor.experimental, true);
  assert.equal(executor.name, "mariadb");
  assert.equal(mariadbProfile.dialect.name, dialect.name);
  assert.equal(mariadbProfile.targetScheme, "mariadb");
  assert.equal(mariadbProfile.passwordVariable, "UNCUTSQL_MARIADB_PASSWORD");
  // P19: MySQL's four system databases.
  assert.deepEqual(mariadbProfile.systemDatabases, mysqlProfile.systemDatabases);
  assert.ok(mariadbProfile.trivia.rejected.some((rule) => rule.prefix === "/*M!"));
  assert.ok(Object.isFrozen(mariadbProfile));
});

test("the version check accepts 12.3.x-MariaDB only", async () => {
  for (const version of ["12.3.4-MariaDB", "12.3.9-MariaDB-log", "12.3.4-MariaDB-ubu2404"]) {
    await Effect.runPromise(checkServerVersion(version));
  }
  for (const version of [
    "12.2.1-MariaDB",
    "12.30.1-MariaDB",
    "12.3.4",
    "8.4.5",
    "11.4.2-MariaDB",
  ]) {
    const error = await Effect.runPromise(Effect.flip(checkServerVersion(version)));
    assert.equal(
      error.message,
      `@uncutsql/mariadb targets MariaDB 12.3 LTS (VERSION() is ${JSON.stringify(version)})`,
    );
  }
});

test("the session sets the subset's mode, the 1400 collation and a 5 s lock wait (P2, P18)", () => {
  assert.equal(mariadbSessionSettings.sqlMode, mysqlProfile.session.sqlMode);
  assert.equal(mariadbSessionSettings.clientCharset, "utf8mb4_0900_ai_ci");
  assert.deepEqual(sessionStatements("86400", mariadbSessionSettings), [
    `SET SESSION sql_mode = '${mysqlProfile.session.sqlMode}'`,
    "SET NAMES utf8mb4 COLLATE utf8mb4_uca1400_ai_ci",
    "SET SESSION foreign_key_checks = 1",
    "SET SESSION lock_wait_timeout = 5",
  ]);
  // A configured lock wait, MySQL's default included, is kept.
  assert.equal(sessionStatements("31536000", mariadbSessionSettings).length, 3);
});

test("COLUMN_TYPE display widths are dropped (P6)", () => {
  const cases: readonly (readonly [string, unknown])[] = [
    ["bigint(20)", { name: "bigint" }],
    ["bigint(20) unsigned", { name: "bigint", unsigned: true }],
    ["decimal(5,2)", { name: "decimal", precision: 5, scale: 2 }],
    ["int(10) unsigned", { name: "int", unsigned: true }],
    ["int(11)", { name: "int" }],
    ["int(11) unsigned zerofill", undefined],
    ["mediumint(9)", { name: "mediumint" }],
    ["smallint(6)", { name: "smallint" }],
    ["tinyint(1)", { name: "boolean" }],
    ["tinyint(3) unsigned", { name: "tinyint", unsigned: true }],
    ["tinyint(4)", { name: "tinyint" }],
    ["varchar(5)", { length: 5, name: "varchar" }],
    ["year(4)", { name: "year" }],
    ["bit", undefined],
    ["uuid", undefined],
  ];
  for (const [type, expected] of cases) {
    assert.deepEqual(parseMariadbColumnType(type), expected, type);
  }
});

test("COLUMN_DEFAULT forms map to no default, now, a literal or an expression (P15)", () => {
  const read = (columnDefault: string | undefined, typeName = "int") =>
    mariadbColumnDefault({ columnDefault, extra: "", typeName });
  assert.equal(read(undefined), undefined);
  assert.equal(read("NULL"), undefined);
  for (const literal of ["1", "-2.5", "1.50", "1e3", "'x'", "''", "'it''s'", "'NULL'", "'a\\'b'"]) {
    assert.deepEqual(read(literal, "varchar"), { literal: null }, literal);
  }
  assert.deepEqual(read("current_timestamp()", "datetime"), { now: 0 });
  assert.deepEqual(read("current_timestamp(3)", "timestamp"), { now: 3 });
  for (const expression of ["(1 + 1)", "uuid()", "current_timestamp()"]) {
    assert.deepEqual(read(expression, "varchar"), { expression: null }, expression);
  }
});

test("the catalog statements read IGNORED, skip temporary tables and have no expression kind", () => {
  const list = "'shop'";
  const queries = mariadbInspectionQueries(list);
  assert.match(queries.statistics, /IGNORED/);
  assert.doesNotMatch(queries.statistics, /EXPRESSION|IS_VISIBLE/);
  assert.doesNotMatch(queries.tableConstraints, /ENFORCED\s+AS/);
  assert.match(queries.tables, /TABLE_TYPE <> 'TEMPORARY'/);
  assert.equal(queries.columns, mysqlProfile.introspection.queries(list).columns);
  const fingerprint = mariadbFingerprintQueries(list);
  assert.deepEqual(Object.keys(fingerprint).toSorted(), ["check", "column", "view"]);
  assert.match(fingerprint.check!, /FROM INFORMATION_SCHEMA\.CHECK_CONSTRAINTS/);
  assert.doesNotMatch(fingerprint.check!, /LEVEL/);
});

test("extract is absent: the MariaDB executor has no extract", () => {
  assert.equal(mariadbProfile.extract, undefined);
  assert.equal("extract" in mysqlExecutor(mariadbProfile), false);
});

test("externalTables is deliberately absent: the executor refuses externals before connecting", async () => {
  assert.equal(mariadbProfile.externalTables, undefined);
  // MariaDB has no DECLARE EXTERNAL TABLE subset, so the model is a plain literal: the refusal
  // is structural and fires before any connection attempt or canonicalization.
  const desired: DatabaseSchema = {
    externals: {
      tables: [
        {
          columns: [{ constraints: [], dataType: { name: "int" }, key: "a", name: "a" }],
          constraints: [],
          identity: { name: "p", schema: "ext" },
          name: "p",
          options: {},
        },
      ],
    },
    tables: [],
  };
  const target = "mariadb://app@localhost/shop?socket=%2Fnonexistent%2Fmysqld.sock";
  const migration = migrationSource({ down: "SELECT 2;", id: 1, up: "SELECT 1;" });
  const verify = () => Effect.void;
  const flip = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));
  const refused = await flip(executor.apply(target, [migration], desired, verify));
  assert.equal(refused.message, "External objects are not supported by the mariadb driver profile");
  // A clean desired model is not refused: it reaches the connection attempt instead.
  const clean = await flip(executor.apply(target, [migration], { tables: [] }, verify));
  assert.match(clean.message, /^Cannot connect to mariadb:\/\/app@localhost\/shop/);
});
