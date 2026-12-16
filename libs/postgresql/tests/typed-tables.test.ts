// Typed tables (ADR 0057 Decision 5.8): CREATE TABLE … OF, ALTER TABLE … OF and NOT OF parse and
// print canonically, replay as tables whose columns are the type's attributes, and write back.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { dialect, fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import type { AlterTable, CreateTable, CreateTemporaryTable } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const documentCodec = document(schema, trivia);

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(printed.trim().replace(/;$/, ""), expected);
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0];
};

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

test("CREATE TABLE … OF without a list parses and prints", () => {
  const table = roundTrip("create table s.t of s.ty", "CREATE TABLE s.t OF s.ty") as CreateTable;
  assert.equal(table._tag, "CreateTable");
  assert.deepEqual(table.ofType, { name: "ty", schema: "s" });
  assert.deepEqual(table.elements, []);
});

test("CREATE TABLE … OF takes WITH OPTIONS columns, constraints and the trailing clauses", () => {
  const table = roundTrip(
    "CREATE UNLOGGED TABLE IF NOT EXISTS t OF ty (\n  a WITH OPTIONS PRIMARY KEY,\n  b DEFAULT 1 NOT NULL,\n  c,\n  CONSTRAINT k CHECK (a > 0)\n) USING heap WITH (fillfactor = 70) TABLESPACE ts",
  ) as CreateTable;
  assert.deepEqual(
    table.elements.map((element) => element._tag),
    ["ColumnOptions", "ColumnOptions", "ColumnOptions", "Check"],
  );
  assert.deepEqual(table.elements[0], {
    _tag: "ColumnOptions",
    constraints: [{ _tag: "PrimaryKey" }],
    name: "a",
    withOptions: true,
  });
  assert.equal((table.elements[2] as { withOptions?: true }).withOptions, undefined);
  assert.equal(table.unlogged, true);
});

test("CREATE TEMP TABLE … OF parses and prints", () => {
  const table = roundTrip("CREATE TEMP TABLE t OF ty ON COMMIT DROP") as CreateTemporaryTable;
  assert.equal(table._tag, "CreateTemporaryTable");
  assert.deepEqual(table.table.ofType, { name: "ty" });
  assert.equal(table.onCommit, "DROP");
});

test("CREATE TABLE … OF takes PARTITION BY after the list, and the temporary form too", () => {
  const table = roundTrip(
    "CREATE TABLE t OF ty (\n  a WITH OPTIONS\n) PARTITION BY LIST (a)",
  ) as CreateTable;
  assert.deepEqual(table.partitionBy?.strategy, "list");
  const temporary = roundTrip(
    "CREATE TEMPORARY TABLE t OF ty PARTITION BY RANGE (a, b) ON COMMIT DROP",
  ) as CreateTemporaryTable;
  assert.equal(temporary.table.partitionBy?.key.length, 2);
});

test("a typed table takes neither a column type, LIKE, INHERITS nor an empty list", () => {
  for (const sql of [
    "CREATE TABLE t OF ty (a integer)",
    "CREATE TABLE t OF ty (LIKE s)",
    "CREATE TABLE t OF ty ()",
    "CREATE TABLE t OF ty INHERITS (p)",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(dialect.parse(sql)))), sql);
  }
});

test("ALTER TABLE … OF and NOT OF parse and print", () => {
  const alter = roundTrip(
    "alter table t of s.ty, not of",
    "ALTER TABLE t OF s.ty, NOT OF",
  ) as AlterTable;
  assert.deepEqual(alter.actions, [
    { _tag: "Of", type: { name: "ty", schema: "s" } },
    { _tag: "NotOf" },
  ]);
});

const pair = 'CREATE TYPE ty AS (a integer, b text COLLATE "C");';

const model = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isSuccess(result), `${sql} fails: ${JSON.stringify(result)}`);
  return result.success;
};

const tableOf = (sql: string, name = "t") => model(sql).tables.find((item) => item.name === name)!;

const written = (sql: string) =>
  Effect.runSync(
    Effect.gen(function* () {
      const value = yield* toDatabaseSchema(yield* documentCodec.decode(sql));
      return (yield* documentCodec.encode(yield* fromDatabaseSchema(value))).trim();
    }),
  );

test("a typed table has the attributes of its type as columns, with its own options", () => {
  const table = tableOf(
    `${pair} CREATE TABLE t OF ty (b WITH OPTIONS DEFAULT 'x' NOT NULL, CONSTRAINT k PRIMARY KEY (a))`,
  );
  assert.deepEqual(
    table.columns.map((column) => [column.name, column.dataType]),
    [
      ["a", { name: "integer" }],
      ["b", { name: "text" }],
    ],
  );
  assert.deepEqual(table.options?.["postgresql:ofType"], { name: "ty", schema: "public" });
  const kinds = table.columns[1]!.constraints.map((item) => item.kind);
  assert.deepEqual(kinds, ["Collate", "Default", "NotNull"]);
  assert.equal(table.constraints?.length, 1);
});

test("a typed table is a table of its type in every form PostgreSQL accepts", () => {
  for (const sql of [
    `${pair} CREATE UNLOGGED TABLE t OF ty (a WITH OPTIONS) USING heap WITH (fillfactor = 70)`,
    `${pair} CREATE TABLE t OF ty PARTITION BY LIST (a)`,
    `${pair} CREATE TABLE t OF ty (CONSTRAINT k CHECK (a > 0))`,
    `${pair} CREATE TABLE IF NOT EXISTS t OF ty`,
  ]) {
    assert.ok(tableOf(sql).options?.["postgresql:ofType"] !== undefined, sql);
  }
  const partitioned = tableOf(`${pair} CREATE TABLE t OF ty PARTITION BY LIST (a)`);
  assert.equal(partitioned.options?.["postgresql:partitionBy"] !== undefined, true);
});

test("a typed table is written back with OF and only the options it adds", () => {
  assert.equal(
    written(`${pair} CREATE TABLE t OF ty (b WITH OPTIONS DEFAULT 'x', a WITH OPTIONS);`)
      .split("\n")
      .filter((line) => !line.includes("CREATE TYPE"))
      .join("\n"),
    "CREATE TABLE public.t OF public.ty (\n  b WITH OPTIONS DEFAULT 'x'\n);",
  );
  assert.match(written(`${pair} CREATE TABLE t OF ty;`), /CREATE TABLE public\.t OF public\.ty;/);
});

test("a typed table refuses what PostgreSQL refuses, naming the cause", () => {
  assert.match(
    diagnostics("CREATE TABLE t OF nothing")[0]!,
    /^UndeclaredType: .*"nothing" does not exist/,
  );
  assert.match(
    diagnostics("CREATE TYPE s; CREATE TABLE t OF s")[0]!,
    /^UndeclaredType: .*"s" is only a shell/,
  );
  assert.match(
    diagnostics("CREATE TYPE e AS ENUM ('a'); CREATE TABLE t OF e")[0]!,
    /^WrongObjectKind: .*type e is not a composite type/,
  );
  assert.match(
    diagnostics("CREATE TABLE r (a integer); CREATE TABLE t OF r")[0]!,
    /^WrongObjectKind: .*type r is the row type of another table/,
  );
  assert.match(
    diagnostics(`${pair} CREATE TABLE t OF ty (x WITH OPTIONS)`)[0]!,
    /^UndeclaredColumn: .*column "x" does not exist/,
  );
  assert.match(
    diagnostics(`${pair} CREATE TABLE t OF ty (a WITH OPTIONS, a WITH OPTIONS)`)[0]!,
    /^DuplicateColumn: .*column "a" specified more than once/,
  );
  // Nothing is declared: a later use of the table does not find it.
  assert.ok(diagnostics("CREATE TABLE t OF ty; ALTER TABLE t ADD COLUMN b integer").length >= 2);
});

test("a temporary typed table replays", () => {
  assert.ok(Result.isSuccess(replay(`${pair} CREATE TEMP TABLE t OF ty`)));
});

test("ALTER TABLE … OF checks the columns as PostgreSQL does, and NOT OF clears the link", () => {
  const found = (columns: string) =>
    diagnostics(`${pair} CREATE TABLE t (${columns}); ALTER TABLE t OF ty`);
  assert.match(found("a integer")[0]!, /^IncompatibleChange: .*table is missing column "b"/);
  assert.match(found("a integer, x text")[0]!, /table has column "x" where type requires "b"/);
  assert.match(found("a integer, b integer")[0]!, /table "t" has different type for column "b"/);
  assert.match(found("a integer, b text")[0]!, /table "t" has different type for column "b"/);
  assert.match(found('a integer, b text COLLATE "C", c integer')[0]!, /table has extra column "c"/);
  assert.match(
    diagnostics(
      `${pair} CREATE TABLE p (a integer); CREATE TABLE t (a integer, b text COLLATE "C") INHERITS (p); ALTER TABLE t OF ty`,
    )[0]!,
    /typed tables cannot inherit/,
  );
  const linked = `${pair} CREATE TABLE t (a integer DEFAULT 1, b text COLLATE "C"); ALTER TABLE t OF ty`;
  assert.deepEqual(tableOf(linked).options?.["postgresql:ofType"], {
    name: "ty",
    schema: "public",
  });
  assert.equal(
    tableOf(`${linked}; ALTER TABLE t NOT OF`).options?.["postgresql:ofType"],
    undefined,
  );
  assert.match(
    diagnostics("CREATE TABLE t (a integer); ALTER TABLE t NOT OF")[0]!,
    /^WrongObjectKind: .*"t" is not a typed table/,
  );
  // The whole statement applies or none of it does.
  assert.equal(
    diagnostics(
      `${pair} CREATE TABLE t (a integer, b text); ALTER TABLE t ADD COLUMN z integer, OF ty`,
    ).length,
    1,
  );
});

test("a typed table takes no change of its columns or its inheritance", () => {
  for (const [action, reason] of [
    ["ADD COLUMN x integer", "cannot add column to typed table"],
    ["DROP COLUMN a", "cannot drop column from typed table"],
    ["ALTER COLUMN a TYPE bigint", "cannot alter column type of typed table"],
    ["RENAME COLUMN a TO z", "cannot rename column of typed table"],
    ["INHERIT p", "cannot change inheritance of typed table"],
  ] as const) {
    const found = diagnostics(
      `${pair} CREATE TABLE p (a integer, b text); CREATE TABLE t OF ty; ALTER TABLE t ${action}`,
    );
    assert.equal(found.length, 1, action);
    assert.match(found[0]!, new RegExp(`^WrongObjectKind: .*${reason}`));
  }
});

test("DROP TYPE refuses a type with typed tables, and CASCADE drops them", () => {
  const setup = `${pair} CREATE TABLE t OF ty; CREATE TABLE keep (a integer);`;
  assert.match(
    diagnostics(`${setup} DROP TYPE ty`)[0]!,
    /^DependentObject: .*table public\.t depends on type public\.ty/,
  );
  const remaining = model(`${setup} DROP TYPE ty CASCADE`);
  assert.deepEqual(
    remaining.tables.map((item) => item.name),
    ["keep"],
  );
  assert.equal(remaining.types, undefined);
});
