// ALTER TABLE … SET SCHEMA (ADR 0056 Decision 3): parse, print, replay, refusals and data flow.
// The native tests compare the same forms with PostgreSQL's catalog.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { StructureStep } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import type { AlterTable } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelOf = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isSuccess(result), sql);
  return result.success;
};

const codes = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(printed.trim().replace(/;$/, ""), expected);
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0] as AlterTable;
};

const base = `CREATE SCHEMA s;
CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, n integer, name text);
CREATE SEQUENCE q OWNED BY t.n;
CREATE INDEX t_name ON t (name);
CREATE TABLE c (t_id integer REFERENCES t (id));
CREATE VIEW v AS SELECT id FROM t;\n`;

test("SET SCHEMA parses to a typed action and prints canonically", () => {
  assert.deepEqual(
    roundTrip("alter table only t set schema S", "ALTER TABLE ONLY t SET SCHEMA s"),
    {
      _tag: "AlterTable",
      actions: [{ _tag: "SetSchema", schema: "s" }],
      only: true,
      table: "t",
    },
  );
  assert.deepEqual(
    roundTrip("ALTER TABLE IF EXISTS a.t * SET SCHEMA b", "ALTER TABLE IF EXISTS a.t SET SCHEMA b")
      .actions,
    [{ _tag: "SetSchema", schema: "b" }],
  );
});

test("SET SCHEMA is the only action of its statement", () => {
  for (const sql of [
    "ALTER TABLE t SET SCHEMA s, ADD COLUMN a integer",
    "ALTER TABLE t ADD COLUMN a integer, SET SCHEMA s",
    "ALTER TABLE t SET SCHEMA s, SET SCHEMA r",
    "ALTER TABLE t SET SCHEMA",
  ]) {
    assert.throws(
      () => Effect.runSync(documentCodec.decode(sql)),
      (error) => (error as { _tag?: string })._tag === "ParseError",
      sql,
    );
  }
});

test("the table moves with its columns, indexes, sequences, readers and referrers", () => {
  const moved = modelOf(`${base}ALTER TABLE t SET SCHEMA s`);
  const table = moved.tables.find((item) => item.name === "t")!;
  assert.equal(table.identity.schema, "s");
  assert.deepEqual(
    table.columns.map((column) => column.name),
    ["id", "n", "name"],
  );
  assert.deepEqual(
    moved.sequences?.map((sequence) => `${sequence.identity.schema}.${sequence.name}`),
    ["s.q"],
  );
  const written = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(moved))), documentCodec.encode),
  );
  assert.match(written, /CREATE INDEX t_name ON s\.t \(name\)/);
  assert.match(written, /REFERENCES s\.t \(id\)/);
  assert.match(written, /FROM s\.t/);
  assert.match(written, /ALTER SEQUENCE s\.q OWNED BY s\.t\.n/);
});

test("a move to the schema the table is in, and one on a missing table with IF EXISTS, do nothing", () => {
  const plain = modelOf(base);
  assert.deepEqual(modelOf(`${base}ALTER TABLE t SET SCHEMA public`), plain);
  assert.deepEqual(modelOf(`${base}ALTER TABLE IF EXISTS nope SET SCHEMA s`), plain);
});

test("SET SCHEMA is refused as PostgreSQL refuses it", () => {
  assert.match(codes(`${base}ALTER TABLE t SET SCHEMA nowhere`)[0]!, /^UndeclaredNamespace: /);
  assert.match(codes(`${base}ALTER TABLE nope SET SCHEMA s`)[0]!, /^UndeclaredTable: /);
  assert.deepEqual(codes(`${base}CREATE TABLE s.t (a integer); ALTER TABLE t SET SCHEMA s`), [
    'RelationNameCollision: ALTER TABLE public.t SET SCHEMA s: relation "t" already exists in schema "s"',
  ]);
  assert.deepEqual(codes(`${base}CREATE TYPE s.t AS ENUM ('a'); ALTER TABLE t SET SCHEMA s`), [
    'DuplicateType: ALTER TABLE public.t SET SCHEMA s: type "t" already exists in schema "s"',
  ]);
  assert.deepEqual(codes(`${base}CREATE SEQUENCE s.t_id_seq; ALTER TABLE t SET SCHEMA s`), [
    'RelationNameCollision: ALTER TABLE public.t SET SCHEMA s: relation "t_id_seq" already exists in schema "s"',
  ]);
  assert.deepEqual(codes(`${base}CREATE SEQUENCE s.q; ALTER TABLE t SET SCHEMA s`), [
    'RelationNameCollision: ALTER TABLE public.t SET SCHEMA s: relation "q" already exists in schema "s"',
  ]);
  assert.equal(
    codes(
      `DECLARE EXTERNAL TABLE ext.t (a integer); CREATE SCHEMA s; ALTER TABLE ext.t SET SCHEMA s`,
    ).length,
    1,
  );
});

test("the data flow reads the move as a table rename with the new identity", () => {
  const found = Effect.runSync(
    Effect.flatMap(dialect.parse(`${base}ALTER TABLE t SET SCHEMA s`), (ast) =>
      dialect.toDataFlow!(ast),
    ),
  );
  const steps = found.flatMap((flow) =>
    "steps" in flow ? (flow.steps as readonly StructureStep[]) : [],
  );
  assert.deepEqual(
    steps.filter((step) => step._tag === "TableRenamed"),
    [
      {
        _tag: "TableRenamed",
        from: { name: "t", schema: "public" },
        to: { name: "t", schema: "s" },
      },
    ],
  );
});
