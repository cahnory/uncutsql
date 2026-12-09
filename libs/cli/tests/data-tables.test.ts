import assert from "node:assert/strict";
import { test } from "node:test";

import type { DataStatementUse } from "@uncutsql/core";

import { describeDataStatements, holdsDataStatements } from "../src/data-tables.ts";
import type { LocatedUse } from "../src/data-tables.ts";

const use = (
  kind: DataStatementUse["kind"],
  reads: DataStatementUse["reads"],
  writes: DataStatementUse["writes"],
  statement = 0,
): LocatedUse => ({
  path: "m/000002.up.sql",
  statement,
  use: { kind, overwrites: [], print: "", reads, statement, writes },
});
const tables = (...names: string[]) => ({
  columns: [],
  tables: names.map((name) => ({ name })),
});

test("only insert, update, delete and truncate are data statements", () => {
  assert.equal(holdsDataStatements([use("query", tables("a"), tables())]), false);
  assert.equal(holdsDataStatements([use("lock", tables(), tables())]), false);
  for (const kind of ["insert", "update", "delete", "truncate"] as const) {
    assert.equal(holdsDataStatements([use(kind, tables(), tables("a"))]), true, kind);
  }
  assert.deepEqual(
    describeDataStatements([
      use("query", tables(), tables(), 0),
      use("insert", tables(), tables("a"), 2),
    ]),
    ["m/000002.up.sql: statement 3"],
  );
});
