// SQLite, PostgreSQL, MySQL, MariaDB and DuckDB in one process (ADR 0008 Decision 3, check 5).
// SQLite is imported statically and its corpus outputs are taken before the other dialects are
// imported, MySQL's before MariaDB is imported, and those of all four before DuckDB is imported
// (ADR 0014 Decision 8); the suite then asserts that every output stays byte-identical, with the
// operations interleaved across all dialects in both orders.
import { test } from "node:test";

import { assertIndependent, coexistence, snapshotOutputs } from "@uncutsql/conformance";
import * as sqlite from "@uncutsql/sqlite";
import { schemas as sqliteSchemas } from "@uncutsql/sqlite/conformance";

const sqliteSubject = {
  dialect: sqlite.dialect,
  fromDatabaseSchema: sqlite.fromDatabaseSchema,
  schemas: sqliteSchemas,
};
const sqliteBaseline = snapshotOutputs(sqliteSubject);

const postgresql = await import("@uncutsql/postgresql");
const { schemas: postgresqlSchemas } = await import("@uncutsql/postgresql/conformance");
const mysql = await import("@uncutsql/mysql");
const { schemas: mysqlSchemas } = await import("@uncutsql/mysql/conformance");
const mysqlSubject = {
  dialect: mysql.dialect,
  fromDatabaseSchema: mysql.fromDatabaseSchema,
  schemas: mysqlSchemas,
};
// MariaDB assembles MySQL's grammar, model and lowering with its own hooks (ADR 0012): MySQL's
// outputs are taken before that assembly is built, and must not change after it.
const mysqlBaseline = snapshotOutputs(mysqlSubject);

const mariadb = await import("@uncutsql/mariadb");
const { schemas: mariadbSchemas } = await import("@uncutsql/mariadb/conformance");
const mariadbSubject = {
  dialect: mariadb.dialect,
  fromDatabaseSchema: mariadb.fromDatabaseSchema,
  schemas: mariadbSchemas,
};
const postgresqlSubject = {
  dialect: postgresql.dialect,
  fromDatabaseSchema: postgresql.fromDatabaseSchema,
  schemas: postgresqlSchemas,
};
// DuckDB is imported last: the outputs of every other dialect are taken before it loads.
const mariadbBaseline = snapshotOutputs(mariadbSubject);
const postgresqlBaseline = snapshotOutputs(postgresqlSubject);

const duckdb = await import("@uncutsql/duckdb");
const { schemas: duckdbSchemas } = await import("@uncutsql/duckdb/conformance");

coexistence(
  {
    DuckDB: {
      dialect: duckdb.dialect,
      fromDatabaseSchema: duckdb.fromDatabaseSchema,
      schemas: duckdbSchemas,
    },
    MariaDB: mariadbSubject,
    MySQL: mysqlSubject,
    PostgreSQL: postgresqlSubject,
    SQLite: sqliteSubject,
  },
  {
    MariaDB: mariadbBaseline,
    MySQL: mysqlBaseline,
    PostgreSQL: postgresqlBaseline,
    SQLite: sqliteBaseline,
  },
);

test("SQLite and PostgreSQL grammar instances are independent frozen records", () => {
  assertIndependent(
    {
      postgresql: postgresql.postgresqlGrammar(),
      sqlite: sqlite.sqliteGrammar(),
      sqliteDefault: sqlite.grammar,
    },
    ["createTable", "columnConstraint"],
  );
});

test("the MySQL grammar is independent of the SQLite and PostgreSQL grammars", () => {
  assertIndependent(
    {
      mysql: mysql.grammar,
      postgresql: postgresql.postgresqlGrammar(),
      sqlite: sqlite.sqliteGrammar(),
    },
    ["createTable"],
  );
});

test("the MariaDB grammar is independent of the MySQL, SQLite and PostgreSQL grammars", () => {
  assertIndependent(
    {
      mariadb: mariadb.grammar,
      mysql: mysql.grammar,
      postgresql: postgresql.postgresqlGrammar(),
      sqlite: sqlite.sqliteGrammar(),
    },
    ["createTable"],
  );
});
