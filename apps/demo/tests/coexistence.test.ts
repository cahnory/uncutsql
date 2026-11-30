// SQLite and PostgreSQL in one process (ADR 0008 Decision 3, check 5). SQLite is imported
// statically and its corpus outputs are taken before PostgreSQL is imported; the suite then
// asserts that every output stays byte-identical, with the operations interleaved across both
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

coexistence(
  {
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
