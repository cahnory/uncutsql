// Static replay of ADR 0036 slice S7-1: source order, locations, session statements and drops.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const model = (sql: string): DatabaseSchema => Effect.runSync(dialect.toDatabaseSchema(parse(sql)));

const diagnosticsOf = (ast: ReturnType<typeof parse>): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(ast)));
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure._tag, "SchemaDiffError");
  return (result.failure as { readonly diagnostics: readonly DiffDiagnostic[] }).diagnostics;
};

/** The one diagnostic of a script, as `[statement, code, message]`. */
const single = (sql: string): readonly [number | undefined, string, string] => {
  const found = diagnosticsOf(parse(sql));
  assert.equal(found.length, 1, JSON.stringify(found.map((item) => item.message)));
  return [found[0]!.statement, found[0]!.code, found[0]!.message];
};

test("session statements change nothing and keep their optional word", () => {
  assert.deepEqual(
    model("BEGIN; CREATE TABLE a (id INTEGER); COMMIT WORK;"),
    model("CREATE TABLE a (id INTEGER)"),
  );
  const text = "BEGIN TRANSACTION;\nCOMMIT WORK;\nDROP TABLE s.t RESTRICT;\nDROP SCHEMA s;";
  assert.equal(Effect.runSync(dialect.format(parse(text))), text);
});

test("drops remove their object, and the name can be used again", () => {
  const baseline = model("");
  assert.deepEqual(
    model(
      `CREATE SCHEMA s; CREATE TABLE s.p (id INTEGER PRIMARY KEY);
       CREATE TABLE s.c (p INTEGER REFERENCES p); CREATE INDEX i ON s.c (p);
       CREATE VIEW s.v AS SELECT p FROM c;
       DROP VIEW s.v; DROP TABLE s.c; DROP TABLE s.p; DROP SCHEMA s;`,
    ),
    baseline,
  );
  // DROP TABLE takes the table's indexes; a self-reference does not hold it.
  assert.deepEqual(
    model(
      `CREATE TABLE t (id INTEGER PRIMARY KEY, up INTEGER REFERENCES t); CREATE INDEX i ON t (up);
       DROP TABLE t; CREATE TABLE u (a INTEGER); CREATE INDEX i ON u (a); DROP INDEX i;`,
    ),
    model("CREATE TABLE u (a INTEGER)"),
  );
  assert.deepEqual(
    model(
      "CREATE TABLE t (a INTEGER); CREATE INDEX i ON t (a); CREATE INDEX j ON t (a); DROP INDEX main.I",
    ),
    model("CREATE TABLE t (a INTEGER); CREATE INDEX j ON t (a)"),
  );
});

test("DROP TABLE needs a table that no other table references", () => {
  assert.deepEqual(single("DROP TABLE t"), [
    0,
    "UndeclaredTable",
    "DROP TABLE main.t: table main.t is not declared by an earlier statement",
  ]);
  assert.deepEqual(single("DROP TABLE nope.t")[1], "UndeclaredTable");
  assert.deepEqual(
    single("CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t; DROP TABLE v"),
    [2, "WrongObjectKind", "DROP TABLE main.v: main.v is a view"],
  );
  assert.deepEqual(
    single(
      `CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p INTEGER REFERENCES p);
       DROP TABLE p; CREATE TABLE p (id INTEGER); DROP TABLE c;`,
    ),
    [2, "DependentObject", "DROP TABLE main.p: a foreign key of table main.c references it"],
  );
});

test("DROP VIEW and DROP INDEX need an object of their kind", () => {
  assert.deepEqual(single("DROP VIEW v"), [
    0,
    "UndeclaredView",
    "DROP VIEW main.v: view main.v is not declared by an earlier statement",
  ]);
  assert.deepEqual(single("CREATE TABLE t (a INTEGER); DROP VIEW t"), [
    1,
    "WrongObjectKind",
    "DROP VIEW main.t: main.t is a table",
  ]);
  assert.deepEqual(single("DROP INDEX i"), [
    0,
    "UndeclaredIndex",
    "DROP INDEX main.i: index main.i is not declared by an earlier statement",
  ]);
  assert.deepEqual(single("CREATE TABLE t (a INTEGER); DROP INDEX t"), [
    1,
    "WrongObjectKind",
    "DROP INDEX main.t: main.t is a table",
  ]);
  // An unqualified index is looked up in main only; its table's drop took it.
  assert.equal(
    single(
      "CREATE SCHEMA s; CREATE TABLE s.t (a INTEGER); CREATE INDEX i ON s.t (a); DROP INDEX i",
    )[1],
    "UndeclaredIndex",
  );
  assert.equal(
    single("CREATE TABLE t (a INTEGER); CREATE INDEX i ON t (a); DROP TABLE t; DROP INDEX i")[1],
    "UndeclaredIndex",
  );
});

test("DROP SCHEMA needs a declared, empty schema", () => {
  assert.deepEqual(single("DROP SCHEMA s"), [
    0,
    "UndeclaredNamespace",
    "DROP SCHEMA s: schema s is not declared by an earlier statement",
  ]);
  assert.deepEqual(single("DROP SCHEMA main"), [
    0,
    "PredefinedNamespace",
    "DROP SCHEMA main: main is predefined and cannot be dropped",
  ]);
  assert.deepEqual(single("CREATE SCHEMA s; CREATE TABLE s.t (a INTEGER); DROP SCHEMA s"), [
    2,
    "DependentObject",
    "DROP SCHEMA s: table s.t is still in the schema",
  ]);
  assert.deepEqual(
    single(
      "CREATE TABLE t (a INTEGER); CREATE SCHEMA s; CREATE VIEW s.v AS SELECT a FROM t; DROP SCHEMA s; CREATE SCHEMA s",
    ),
    [3, "DependentObject", "DROP SCHEMA s: view s.v is still in the schema"],
  );
});

test("a view binds at CREATE VIEW, and a later drop of what it reads is not refused", () => {
  const dropped = model(
    "CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t; DROP TABLE t",
  );
  assert.deepEqual(dropped.tables, []);
  assert.equal(dropped.views?.length, 1);
  assert.deepEqual(
    single(
      `CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t; DROP TABLE t;
       CREATE VIEW w AS SELECT a FROM v;`,
    ),
    [3, "UnknownTable", "View main.w reads view v, which reads t, which is no longer declared"],
  );
  // A name that now denotes a view reading itself does not bind.
  assert.equal(
    single(
      `CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t; DROP TABLE t;
       CREATE VIEW t AS SELECT a FROM v;`,
    )[1],
    "UnknownTable",
  );
});

test("a failed statement changes nothing, and nothing more is reported on what it names", () => {
  assert.equal(
    single(
      `CREATE TABLE a (x INTEGER, UNIQUE (nope)); CREATE INDEX i ON a (x);
       CREATE VIEW v AS SELECT x FROM a; CREATE TABLE b (y INTEGER REFERENCES a);
       DROP INDEX i; DROP VIEW v; DROP TABLE a;`,
    )[1],
    "UnknownColumn",
  );
  assert.equal(single("CREATE TABLE s.t (a INTEGER); DROP TABLE s.t")[1], "UndeclaredNamespace");
  assert.equal(single("CREATE SCHEMA temp; DROP TABLE temp.t")[1], "PredefinedNamespace");
  // Independent failures are all reported.
  assert.deepEqual(
    diagnosticsOf(parse("DROP TABLE a; CREATE TABLE b (x INTEGER); DROP VIEW c")).map((item) => [
      item.statement,
      item.code,
    ]),
    [
      [0, "UndeclaredTable"],
      [2, "UndeclaredView"],
    ],
  );
});

test("diagnostics locate the statement in its document of a combined script", () => {
  const combined = dialect.combineSchemas!([
    parse("CREATE TABLE a (x INTEGER); BEGIN"),
    parse("COMMIT; DROP TABLE b"),
  ]);
  const [found] = diagnosticsOf(combined);
  assert.equal(found?.document, 1);
  assert.equal(found?.statement, 1);
  const [one] = diagnosticsOf(parse("DROP TABLE b"));
  assert.equal(one?.statement, 0);
  assert.ok(!("document" in one!));
});

test("unread statements and forms are parse errors saying they are not supported yet", () => {
  for (const [sql, message] of [
    ["DROP TABLE IF EXISTS t", "DROP TABLE IF EXISTS at 1:12 is not supported yet"],
    ["DROP VIEW v CASCADE", "DROP VIEW … CASCADE at 1:13 is not supported yet"],
    ["BEGIN TRANSACTION READ ONLY", "BEGIN … READ at 1:19 is not supported yet"],
    ["BEGIN;\nINSERT INTO t VALUES (1)", "The INSERT statement at 2:1 is not supported yet"],
  ] as const) {
    const result = Effect.runSync(Effect.result(dialect.parse(sql)));
    assert.ok(Result.isFailure(result), sql);
    assert.equal(result.failure.message, message, sql);
  }
});
