// SQLite, PostgreSQL and MySQL in one process (ADR 0008 Decision 3, check 5). SQLite is imported
// statically and its corpus outputs are taken before the other dialects are imported; the suite
// then asserts that every output stays byte-identical, with the operations interleaved across all
// dialects in both orders.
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

coexistence(
  {
    MySQL: {
      dialect: mysql.dialect,
      fromDatabaseSchema: mysql.fromDatabaseSchema,
      schemas: mysqlSchemas,
    },
    PostgreSQL: {
      dialect: postgresql.dialect,
      fromDatabaseSchema: postgresql.fromDatabaseSchema,
      schemas: postgresqlSchemas,
    },
    SQLite: sqliteSubject,
  },
  { SQLite: sqliteBaseline },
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
