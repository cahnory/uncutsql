import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DataStatementUse, TableIdentity } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const structure = `CREATE TABLE t (id INTEGER PRIMARY KEY, a, b);
  CREATE TABLE u (x, y);
  CREATE TABLE w (k);
  CREATE VIEW v AS SELECT x FROM u;
  CREATE VIEW vv AS SELECT x FROM v JOIN w ON w.k = v.x;`;

/** The uses that replaying `structure` then `sql` reports, and what the replay returns. */
const uses = (sql: string, fail = false): DataStatementUse[] => {
  const found: DataStatementUse[] = [];
  const ast = Effect.runSync(dialect.parse(`${structure}${sql}`));
  const run = dialect.toDatabaseSchema(ast, "after", { onDataStatement: (use) => found.push(use) });
  assert.equal(Effect.runSync(Effect.result(run))._tag, fail ? "Failure" : "Success");
  return found;
};

const one = (sql: string, fail = false) => {
  const found = uses(sql, fail);
  assert.equal(found.length, 1, sql);
  return found[0]!;
};

const id = (name: string) => ({ catalog: "main", name });
const cols = (table: string, ...names: string[]) =>
  names.map((column) => ({ column, table: id(table) }));
const set = (tables: string[], columns: readonly { column: string; table: TableIdentity }[]) => ({
  columns: [...columns].sort((a, b) =>
    `${a.table.name}.${a.column}`.localeCompare(`${b.table.name}.${b.column}`),
  ),
  tables: tables.map(id),
});
/** Orders a reported set, which has no order contract. */
const sorted = (value: DataStatementUse["reads"]) =>
  value === "every table"
    ? value
    : set(value.tables.map((table) => table.name).sort(), [...value.columns]);

test("a join and a WHERE report the columns read and the tables", () => {
  const use = one("UPDATE t SET a = u.x FROM u JOIN w ON w.k = u.y WHERE t.id = w.k;");
  assert.equal(use.kind, "update");
  assert.deepEqual(use.target, id("t"));
  assert.deepEqual(
    sorted(use.reads),
    set(["t", "u", "w"], [...cols("t", "id"), ...cols("u", "x", "y"), ...cols("w", "k")]),
  );
  assert.deepEqual(use.writes, { columns: cols("t", "a"), tables: [id("t")] });
  assert.deepEqual(use.overwrites, ["a"]);
  assert.match(use.print, /^UPDATE /);
  assert.match(use.condition!, /id/);
  assert.equal(use.statement, 5);
});

test("scalar, IN and EXISTS subqueries are reads", () => {
  const use = one(
    "DELETE FROM t WHERE a = (SELECT max(x) FROM u) AND b IN (SELECT k FROM w) AND EXISTS (SELECT 1 FROM u WHERE u.y = t.id);",
  );
  assert.equal(use.kind, "delete");
  assert.deepEqual(
    sorted(use.reads),
    set(["t", "u", "w"], [...cols("t", "a", "b", "id"), ...cols("u", "x", "y"), ...cols("w", "k")]),
  );
  assert.deepEqual(use.writes, { columns: [], tables: [id("t")] });
  assert.deepEqual(use.overwrites, []);
  assert.ok(use.condition?.length);
});

test("ON CONFLICT DO UPDATE overwrites its SET columns and excluded.* is not a read", () => {
  const use = one(
    "INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET a = excluded.a, b = t.b;",
  );
  assert.equal(use.kind, "insert");
  assert.deepEqual(use.overwrites, ["a", "b"]);
  assert.deepEqual(sorted(use.reads), set(["t"], cols("t", "b")));
  assert.deepEqual(use.writes, {
    columns: cols("t", "id", "a", "b"),
    tables: [id("t")],
  });
  assert.equal(use.condition, undefined);
});

test("INSERT … SELECT reads the source and writes the listed columns", () => {
  const use = one("INSERT INTO t (a, b) SELECT x, y FROM u;");
  assert.deepEqual(sorted(use.reads), set(["u"], cols("u", "x", "y")));
  assert.deepEqual(use.writes, { columns: cols("t", "a", "b"), tables: [id("t")] });
  assert.deepEqual(use.overwrites, []);
});

test("INSERT … VALUES and DEFAULT VALUES read nothing; the latter writes every column", () => {
  const values = one("INSERT INTO t (a) VALUES (1);");
  assert.deepEqual(values.reads, { columns: [], tables: [] });
  const defaults = one("INSERT INTO t DEFAULT VALUES;");
  assert.deepEqual(defaults.reads, { columns: [], tables: [] });
  assert.deepEqual(defaults.writes, { columns: cols("t", "id", "a", "b"), tables: [id("t")] });
});

test("INSERT OR REPLACE overwrites every column", () => {
  const use = one("INSERT OR REPLACE INTO t (id, a) VALUES (1, 2);");
  assert.equal(use.overwrites, "every column");
  assert.deepEqual(use.writes, { columns: cols("t", "id", "a", "b"), tables: [id("t")] });
});

test("a view read reports the view and the tables its query reads, recursively", () => {
  const use = one("SELECT x FROM vv;");
  assert.equal(use.kind, "query");
  assert.equal(use.target, undefined);
  assert.deepEqual(use.writes, { columns: [], tables: [] });
  const reads = sorted(use.reads) as ReturnType<typeof set>;
  assert.deepEqual(
    reads.tables.map((table) => table.name),
    ["u", "v", "vv", "w"],
  );
  assert.ok(reads.columns.some((item) => item.table.name === "u" && item.column === "x"));
});

test("an unresolved statement reads and writes every table", () => {
  const use = one("UPDATE t SET a = nope.x FROM u WHERE t.id = 1;", true);
  assert.equal(use.reads, "every table");
  assert.equal(use.writes, "every table");
  assert.equal(use.overwrites, "every column");
  const missing = one("DELETE FROM nowhere;", true);
  assert.equal(missing.reads, "every table");
  assert.equal(missing.writes, "every table");
  assert.equal(one("SELECT * FROM nowhere;", true).reads, "every table");
});

test("one use per data statement, in order, and none for structure", () => {
  const found = uses("DELETE FROM t; SELECT * FROM u; INSERT INTO w VALUES (1);");
  assert.deepEqual(
    found.map((use) => [use.kind, use.statement]),
    [
      ["delete", 5],
      ["query", 6],
      ["insert", 7],
    ],
  );
  assert.deepEqual(uses(""), []);
});

test("the callback changes neither the result nor the diagnostics", () => {
  const ast = Effect.runSync(dialect.parse(`${structure}UPDATE t SET a = 1; DELETE FROM nowhere;`));
  const plain = Effect.runSync(Effect.result(dialect.toDatabaseSchema(ast)));
  const told = Effect.runSync(
    Effect.result(dialect.toDatabaseSchema(ast, "after", { onDataStatement: () => undefined })),
  );
  assert.deepEqual(told, plain);
});
