// INCLUDE, WITH (…) and USING INDEX TABLESPACE of UNIQUE and PRIMARY KEY (ADR 0056 Decision 2.1,
// PGT-05): parse and print, the constraint properties, replay, refusals and write-back. The native
// tests check the same forms against the catalog (`tests/native/constraint-index-parameters.ts`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Constraint, DatabaseSchema } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { parseWithRoles } from "./declared-roles.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(parseWithRoles(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelOf = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${String(Result.isFailure(result) && JSON.stringify(result.failure))}`,
  );
  return result.success;
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

/** The text without the layout the printer chooses: case, spaces and the break after `(`. */
const flat = (text: string) =>
  text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\( /g, "(")
    .replace(/ \)/g, ")")
    .trim()
    .replace(/;$/, "");

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(flat(printed), flat(expected));
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
};

const refused = (sql: string) =>
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(sql)))), sql);

const table = (sql: string, name = "t") => modelOf(sql).tables.find((item) => item.name === name)!;

const keys = (sql: string): readonly Constraint[] =>
  table(sql).constraints.filter((item) => item.kind === "Unique" || item.kind === "PrimaryKey");

/** The SQL the model of `sql` writes back, through JSON as a restored model is. */
const written = (sql: string) =>
  Effect.runSync(
    Effect.flatMap(
      fromDatabaseSchema(JSON.parse(JSON.stringify(modelOf(sql)))),
      documentCodec.encode,
    ),
  );

test("the index clauses of a column UNIQUE and PRIMARY KEY parse and print", () => {
  roundTrip("CREATE TABLE t (a integer UNIQUE WITH (fillfactor = 70))");
  roundTrip("CREATE TABLE t (a integer PRIMARY KEY USING INDEX TABLESPACE pg_default)");
  roundTrip(
    "CREATE TABLE t (a integer UNIQUE NULLS NOT DISTINCT WITH (fillfactor = 70, deduplicate_items) USING INDEX TABLESPACE x DEFERRABLE INITIALLY DEFERRED)",
  );
  roundTrip("CREATE TABLE t (a integer, b integer UNIQUE WITH (fillfactor = 70) NOT DEFERRABLE)");
});

test("the index clauses of a table UNIQUE and PRIMARY KEY parse and print", () => {
  roundTrip("CREATE TABLE t (a integer, b integer, UNIQUE (a) INCLUDE (b))");
  roundTrip(
    "CREATE TABLE t (a integer, b integer, c integer, PRIMARY KEY (a, b) INCLUDE (c) WITH (fillfactor = 70) USING INDEX TABLESPACE pg_default DEFERRABLE)",
  );
  roundTrip(
    "CREATE TABLE t (a integer, b integer, UNIQUE NULLS NOT DISTINCT (a) INCLUDE (b) WITH (fillfactor = 70))",
  );
  roundTrip("ALTER TABLE t ADD UNIQUE NULLS NOT DISTINCT (a, b) INCLUDE (c)");
  roundTrip("ALTER TABLE t ADD CONSTRAINT k PRIMARY KEY (a) INCLUDE (b) WITH (fillfactor = 70)");
});

test("the clauses keep PostgreSQL's order and refuse what its grammar refuses", () => {
  for (const sql of [
    "CREATE TABLE t (a integer, b integer, UNIQUE (a) WITH (fillfactor = 70) INCLUDE (b))",
    "CREATE TABLE t (a integer, UNIQUE (a) USING INDEX TABLESPACE x WITH (fillfactor = 70))",
    "CREATE TABLE t (a integer, UNIQUE (a) DEFERRABLE INCLUDE (a))",
    "CREATE TABLE t (a integer, UNIQUE (a) INCLUDE ())",
    "CREATE TABLE t (a integer, UNIQUE (a) WITH ())",
    "CREATE TABLE t (a integer, UNIQUE (a) WITH (toast.fillfactor = 70))",
    "CREATE TABLE t (a integer UNIQUE WITH (toast.fillfactor = 70))",
    "CREATE TABLE t (a integer UNIQUE INCLUDE (b), b integer)",
    "CREATE TABLE t (a integer UNIQUE USING INDEX TABLESPACE)",
  ]) {
    refused(sql);
  }
});

test("the model keeps include, parameters and tablespace, each absent when empty or default", () => {
  assert.deepEqual(
    keys(
      "CREATE TABLE t (a integer, b integer, c integer, CONSTRAINT k UNIQUE (a) INCLUDE (c, b) WITH (fillfactor = 70, deduplicate_items = off) USING INDEX TABLESPACE fast)",
    ).map((item) => item.properties),
    [
      {
        columns: ["a"],
        include: ["c", "b"],
        name: "k",
        parameters: ["deduplicate_items=off", "fillfactor=70"],
        tablespace: "fast",
      },
    ],
  );
  assert.deepEqual(
    keys("CREATE TABLE t (a integer, UNIQUE (a) USING INDEX TABLESPACE pg_default)").map(
      (item) => item.properties,
    ),
    [{ columns: ["a"] }],
  );
  const column = table(
    "CREATE TABLE t (a integer PRIMARY KEY WITH (fillfactor = '80'))",
  ).columns[0]!.constraints.find((item) => item.kind === "PrimaryKey");
  assert.deepEqual(column?.properties, { parameters: ["fillfactor=80"] });
});

test("an INCLUDE column is not a key column", () => {
  const model = modelOf(
    "CREATE TABLE t (a integer, b integer, UNIQUE (a) INCLUDE (b)); ALTER TABLE t CLUSTER ON t_a_b_key",
  );
  assert.equal(model.tables[0]!.constraints.length, 1);
  assert.deepEqual(model.tables[0]!.constraints[0]!.properties["columns"], ["a"]);
});

test("the name of an unnamed UNIQUE lists its INCLUDE columns, as PostgreSQL derives it", () => {
  const sql = "CREATE TABLE t (a integer, b integer, UNIQUE (a) INCLUDE (b))";
  assert.match(
    written(`${sql}; ALTER TABLE t RENAME COLUMN b TO z`),
    /CONSTRAINT t_a_b_key UNIQUE/,
  );
});

test("PostgreSQL's refusal of a WITH list is the replay's", () => {
  assert.deepEqual(diagnostics("CREATE TABLE t (a integer UNIQUE WITH (nope = 1))"), [
    'IncompatibleChange: Column a: unrecognized parameter "nope"',
  ]);
  assert.deepEqual(diagnostics("CREATE TABLE t (a integer, UNIQUE (a) WITH (fillfactor = 9))"), [
    'IncompatibleChange: table public.t: value 9 out of bounds for option "fillfactor"',
  ]);
  assert.deepEqual(
    diagnostics("CREATE TABLE t (a integer); ALTER TABLE t ADD PRIMARY KEY (a) WITH (fastupdate)"),
    ['IncompatibleChange: ALTER TABLE public.t: unrecognized parameter "fastupdate"'],
  );
});

test("an undeclared INCLUDE column is refused", () => {
  assert.ok(
    diagnostics("CREATE TABLE t (a integer); ALTER TABLE t ADD UNIQUE (a) INCLUDE (nope)").some(
      (item) => item.startsWith("UndeclaredColumn"),
    ),
  );
});

test("dropping an INCLUDE column drops the constraint", () => {
  const model = modelOf(
    "CREATE TABLE t (a integer, b integer, CONSTRAINT k UNIQUE (a) INCLUDE (b)); ALTER TABLE t DROP COLUMN b",
  );
  assert.deepEqual(model.tables[0]!.constraints, []);
});

test("renaming an INCLUDE column renames it in the constraint", () => {
  const model = modelOf(
    "CREATE TABLE t (a integer, b integer, CONSTRAINT k UNIQUE (a) INCLUDE (b)); ALTER TABLE t RENAME COLUMN b TO z",
  );
  assert.deepEqual(model.tables[0]!.constraints[0]!.properties["include"], ["z"]);
});

test("a key written back keeps its index clauses, and an unkeyed schema is unchanged", () => {
  const sql =
    "CREATE TABLE t (a integer, b integer, c integer, CONSTRAINT k UNIQUE NULLS NOT DISTINCT (a) INCLUDE (b, c) WITH (fillfactor = 70) USING INDEX TABLESPACE fast, CONSTRAINT p PRIMARY KEY (b) WITH (fillfactor = 90))";
  assert.deepEqual(
    modelOf(written(sql)).tables[0]!.constraints,
    modelOf(sql).tables[0]!.constraints,
  );
  assert.ok(
    !/INCLUDE|WITH|TABLESPACE/.test(
      written("CREATE TABLE t (a integer UNIQUE, b integer, PRIMARY KEY (b))"),
    ),
  );
});
