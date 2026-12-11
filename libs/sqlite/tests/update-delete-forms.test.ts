// The UPDATE and DELETE forms of SQG-06: OR verbs, alias, INDEXED BY, row-value SET, RETURNING
// and WITH.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { ParseError } from "@uncutsql/codec";
import type { DataFlow, DataStatementUse, SchemaDiffError } from "@uncutsql/core";

import { dialect, schema, toDatabaseSchema } from "../src/index.ts";
import { flows } from "./fit-verdict.ts";

const tables = `CREATE TABLE t (a INTEGER, b TEXT, c TEXT);
  CREATE INDEX t_a ON t (a);
  CREATE TABLE u (a INTEGER PRIMARY KEY, d TEXT);`;

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));
const found = (sql: string) =>
  (
    Effect.runSync(Effect.flip(toDatabaseSchema(parse(`${tables}${sql};`)))) as SchemaDiffError
  ).diagnostics.map(({ code, message }) => ({ code, message }));

const forms = [
  "UPDATE t SET (a, b) = (1, 'x')",
  "UPDATE t SET (a, b) = (SELECT a, d FROM u), c = 0",
  "UPDATE OR ROLLBACK t SET a = 1",
  "UPDATE OR ABORT t SET a = 1",
  "UPDATE OR REPLACE t SET a = 1",
  "UPDATE OR FAIL t SET a = 1",
  "UPDATE OR IGNORE t SET a = 1",
  "UPDATE t AS x SET a = x.a + 1",
  "UPDATE t INDEXED BY t_a SET b = 'x' WHERE a = 1",
  "UPDATE t NOT INDEXED SET b = 'x' WHERE a = 1",
  "UPDATE t SET a = 1 RETURNING *",
  "UPDATE t SET a = 1 RETURNING a AS x, b",
  "WITH c AS (SELECT 1 AS x) UPDATE t SET a = (SELECT x FROM c)",
  "WITH c AS (SELECT 1 AS x) UPDATE OR IGNORE main.t AS y NOT INDEXED SET a = c.x FROM c WHERE y.a = 1 RETURNING t.a",
  "DELETE FROM t AS x WHERE x.a = 1",
  "DELETE FROM t INDEXED BY t_a WHERE a = 1",
  "DELETE FROM t NOT INDEXED WHERE a = 1",
  "DELETE FROM t RETURNING *",
  "DELETE FROM t WHERE a = 1 RETURNING a, b AS label",
  "WITH c AS (SELECT 1 AS x) DELETE FROM t WHERE a IN c",
  "WITH RECURSIVE c(x) AS (SELECT 1) DELETE FROM t AS y INDEXED BY t_a WHERE y.a IN c RETURNING a",
];

test("UPDATE and DELETE forms round-trip and run on SQLite", () => {
  for (const sql of forms) {
    const database = new DatabaseSync(":memory:");
    database.exec(tables);
    database.exec(sql);
    const ast = parse(`${sql};`);
    const formatted = Effect.runSync(schema.encode(ast));
    assert.deepEqual(parse(formatted), ast, sql);
    assert.equal(Effect.runSync(schema.encode(parse(formatted))), formatted, sql);
    model(`${tables}${sql};`);
  }
});

test("a trigger body refuses what SQLite refuses there", () => {
  for (const body of [
    "WITH c AS (SELECT 1) UPDATE t SET a = 1",
    "WITH c AS (SELECT 1) DELETE FROM t",
    "UPDATE t SET a = 1 RETURNING a",
    "DELETE FROM t RETURNING a",
    "UPDATE t INDEXED BY t_a SET a = 1",
    "DELETE FROM t NOT INDEXED",
  ]) {
    const sql = `CREATE TRIGGER x AFTER INSERT ON u BEGIN ${body}; END`;
    const database = new DatabaseSync(":memory:");
    database.exec(tables);
    assert.throws(() => database.exec(sql), body);
    const error = Effect.runSync(Effect.flip(dialect.parse(`${sql};`)));
    assert.ok(error instanceof ParseError, body);
  }
});

test("alias, INDEXED BY, CTE and RETURNING names resolve as SQLite resolves them", () => {
  model(`${tables}
    UPDATE t AS x SET a = x.a, (b, c) = (u.d, x.c) FROM u WHERE u.a = x.a RETURNING t.a, b;
    WITH t AS (SELECT 1 AS only) UPDATE t SET a = (SELECT only FROM t);
    WITH c (v) AS (SELECT 1) DELETE FROM t AS x WHERE x.a IN c RETURNING (SELECT v FROM c);`);
  const column = (verb: string, name: string) => ({
    code: "UndeclaredColumn",
    message: `${verb}: column ${name} is not declared`,
  });
  const table = (verb: string, name: string) => ({
    code: "UndeclaredTable",
    message: `${verb}: table ${name} is not named by the query`,
  });
  for (const [sql, expected] of [
    ["UPDATE t AS x SET a = t.a", table("UPDATE t", "t")],
    ["DELETE FROM t AS x WHERE t.a = 1", table("DELETE FROM t", "t")],
    ["UPDATE t AS x SET a = 1 RETURNING x.a", table("UPDATE t", "x")],
    ["DELETE FROM t AS x RETURNING x.a", table("DELETE FROM t", "x")],
    ["UPDATE t SET a = 1 FROM u RETURNING u.d", table("UPDATE t", "u")],
    ["UPDATE t SET a = 1 RETURNING nope", column("UPDATE t", "nope")],
    ["DELETE FROM t RETURNING nope", column("DELETE FROM t", "nope")],
    ["UPDATE t SET (a, nope) = (1, 2)", column("UPDATE t", "nope")],
    ["WITH c AS (SELECT nope FROM u) DELETE FROM t WHERE a IN c", column("DELETE FROM t", "nope")],
    ["WITH c AS (SELECT 1 AS v) UPDATE t SET a = (SELECT nope FROM c)", column("UPDATE t", "nope")],
    [
      "UPDATE t INDEXED BY nope SET a = 1",
      { code: "UndeclaredIndex", message: "UPDATE t: index nope is not declared" },
    ],
    [
      "DELETE FROM t INDEXED BY nope",
      { code: "UndeclaredIndex", message: "DELETE FROM t: index nope is not declared" },
    ],
  ] as const) {
    const database = new DatabaseSync(":memory:");
    database.exec(tables);
    assert.throws(() => database.exec(sql), sql);
    assert.deepEqual(found(sql), [expected], sql);
  }
});

const uses = (sql: string) => {
  const seen: DataStatementUse[] = [];
  Effect.runSync(
    toDatabaseSchema(parse(`${tables}${sql};`), "after", {
      onDataStatement: (use) => seen.push(use),
    }),
  );
  const [use] = seen;
  const reads = use!.reads === "every table" ? undefined : use!.reads;
  const writes = use!.writes === "every table" ? undefined : use!.writes;
  return {
    overwrites: use!.overwrites,
    reads: reads?.columns.map(({ column, table }) => `${table.name}.${column}`).sort(),
    writes: writes?.columns.map(({ column }) => column),
  };
};

test("onDataStatement reports the columns read, written and overwritten", () => {
  assert.deepEqual(uses("UPDATE t AS x SET (a, b) = (x.c, 'y') RETURNING a"), {
    overwrites: ["a", "b"],
    reads: ["t.a", "t.c"],
    writes: ["a", "b"],
  });
  assert.deepEqual(uses("UPDATE OR REPLACE t INDEXED BY t_a SET a = 1"), {
    overwrites: "every column",
    reads: [],
    writes: ["a"],
  });
  assert.deepEqual(uses("UPDATE OR IGNORE t SET a = 1").overwrites, ["a"]);
  assert.deepEqual(uses("WITH w AS (SELECT d FROM u) DELETE FROM t WHERE b IN w RETURNING c"), {
    overwrites: [],
    reads: ["t.b", "t.c", "u.d"],
    writes: [],
  });
});

const flowOf = (sql: string) => flows(`${tables}${sql};`).at(-1) as DataFlow;
const lowered = (sql: string) => {
  const { assignments, rows } = flowOf(sql);
  return { assignments, shape: rows.shape };
};

test("alias, INDEXED BY and RETURNING do not change what is written", () => {
  const update = lowered("UPDATE t SET a = a + 1, b = c WHERE t.b = 'x'");
  assert.deepEqual(
    lowered("UPDATE t AS x INDEXED BY t_a SET a = a + 1, b = x.c WHERE x.b = 'x' RETURNING *"),
    update,
  );
  assert.deepEqual(lowered("UPDATE t SET (a, b) = (a + 1, c) WHERE t.b = 'x'"), update);
  assert.deepEqual(
    lowered("WITH w AS (SELECT d FROM u) UPDATE t SET a = a + 1, b = c WHERE t.b = 'x'"),
    update,
  );
  assert.deepEqual(
    lowered("DELETE FROM t AS x NOT INDEXED WHERE x.a = 1 RETURNING a"),
    lowered("DELETE FROM t WHERE a = 1"),
  );
  assert.deepEqual(
    lowered("UPDATE t AS x SET b = u.d FROM u WHERE u.a = x.a"),
    lowered("UPDATE t SET b = u.d FROM u WHERE u.a = t.a"),
  );
  assert.equal(lowered("UPDATE t AS x SET b = u.d FROM u WHERE u.a = x.a").shape._tag, "Filtered");
});

test("a subquery row value, a WITH name and OR IGNORE or REPLACE are not modeled", () => {
  const subquery = lowered("UPDATE t SET (a, b) = (SELECT a, d FROM u)");
  assert.deepEqual(
    subquery.assignments.map(({ column, value }) => [column, value._tag]),
    [
      ["a", "Opaque"],
      ["b", "Opaque"],
    ],
  );
  for (const verb of ["IGNORE", "REPLACE"]) {
    assert.equal(lowered(`UPDATE OR ${verb} t SET a = 1`).shape._tag, "Opaque", verb);
  }
  assert.equal(lowered("UPDATE OR ROLLBACK t SET a = 1").shape._tag, "Total");

  const fed = lowered(
    "WITH w AS (SELECT d FROM u) UPDATE t SET b = CAST((SELECT d FROM w) AS TEXT) WHERE b IN w",
  );
  assert.equal(fed.assignments[0]!.value._tag, "Opaque");
  assert.equal(fed.shape._tag, "Filtered");
  assert.equal(fed.shape._tag === "Filtered" && fed.shape.condition._tag, "OpaqueCondition");
  const removed = lowered("WITH w AS (SELECT d FROM u) DELETE FROM t WHERE b IN w").shape;
  assert.equal(removed._tag === "Filtered" && removed.condition._tag, "OpaqueCondition");

  // The WITH name hides the table u, whose key would make the join one-to-one.
  const hidden = lowered(
    "WITH u AS (SELECT 1 AS a, 'x' AS d) UPDATE t SET b = CAST(u.d AS TEXT) FROM u WHERE u.a = t.a",
  );
  assert.equal(hidden.shape._tag, "Opaque");
  assert.equal(hidden.assignments[0]!.value._tag, "Opaque");
});

test("UPDATE OR REPLACE also deletes", () => {
  const triggered = `CREATE TABLE log (x);
    CREATE TRIGGER gone AFTER DELETE ON t BEGIN INSERT INTO log VALUES (old.a); END;`;
  assert.deepEqual(flowOf(`${triggered} UPDATE t SET a = 1`).sideWrites, []);
  assert.deepEqual(flowOf(`${triggered} UPDATE OR REPLACE t SET a = 1`).sideWrites, [
    { catalog: "main", name: "log" },
  ]);
});

test("a data change outside the transaction is refused", () => {
  const error = Effect.runSync(
    Effect.flip(
      toDatabaseSchema(
        parse(`${tables} BEGIN; COMMIT; WITH w AS (SELECT 1) DELETE FROM t RETURNING a;`),
      ),
    ),
  ) as SchemaDiffError;
  assert.deepEqual(
    error.diagnostics.map(({ code }) => code),
    ["DataStatementOutsideTransaction"],
  );
});
