import assert from "node:assert/strict";
import { test } from "node:test";

import type { DataStatementUse } from "@uncutsql/core";

import {
  dataConflict,
  dataTables,
  describeDataStatements,
  holdsDataStatements,
} from "../src/data-tables.ts";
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

test("the data tables are the union of reads and writes; unresolved counts as everything", () => {
  const set = dataTables([use("insert", tables("b"), tables("a"))]);
  assert.deepEqual([...set.tables.values()].sort(), ["a", "b"]);
  assert.deepEqual(set.unresolved, []);
  const open = dataTables([use("update", "every table", "every table", 4)]);
  assert.deepEqual(open.unresolved, ["m/000002.up.sql: statement 5"]);
});

test("a conflict names shared tables, and unresolved statements on either side", () => {
  const own = dataTables([use("insert", tables(), tables("a"))]);
  const other = dataTables([use("insert", tables(), tables("b"))]);
  assert.equal(dataConflict(own, other), undefined);
  assert.match(
    dataConflict(own, dataTables([use("delete", tables(), tables("a", "c"))]))!,
    /shared tables: a$/,
  );
  const open = dataTables([use("delete", "every table", "every table")]);
  assert.match(dataConflict(own, open)!, /unresolved statements .*statement 1/);
  assert.match(dataConflict(open, other)!, /unresolved statements .*statement 1/);
});
