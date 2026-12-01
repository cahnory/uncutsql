// ADR 0019 Decisions 1, 2 and 5: index options. PostgreSQL writes `postgresql:method` for a
// non-default access method and refuses keys of other dialects, naming the index; method
// capabilities are model diagnostics.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema, SchemaValue } from "@uncutsql/core";

import { canonicalDatabaseSchema, dialect, fromDatabaseSchema } from "../src/index.ts";

const model = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast)));
const withOptions = (
  database: DatabaseSchema,
  options: { readonly [key: string]: SchemaValue },
): DatabaseSchema => ({
  ...database,
  tables: database.tables.map((table) => ({
    ...table,
    ...(table.indexes === undefined
      ? {}
      : { indexes: table.indexes.map((index) => ({ ...index, options })) }),
  })),
});
const lower = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.flatMap(diffDatabases(before, after), (diff) =>
    dialect.lowerMigration(planDatabaseMigration(diff), before, after),
  );
const refused = (effect: Effect.Effect<unknown, { readonly message: string }>): string => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isFailure(result), "the model is accepted");
  return result.failure.message;
};
const written = (database: DatabaseSchema): string =>
  Effect.runSync(Effect.flatMap(fromDatabaseSchema(database), (ast) => dialect.format(ast))).trim();

const table = "CREATE TABLE t (id INTEGER PRIMARY KEY, x INTEGER)";
const plain = model(`${table}; CREATE INDEX t_x ON t (x)`);
const foreign = withOptions(plain, { "mysql:using": "HASH" });
const expected = /^Index t_x of public.t has option mysql:using, which PostgreSQL cannot write$/;

test("USING btree and no USING give the same model, without options", () => {
  const explicit = model(`${table}; CREATE INDEX t_x ON t USING BTREE (x)`);
  assert.deepEqual(explicit, plain);
  assert.ok(plain.tables[0]!.indexes!.every((index) => !Object.hasOwn(index, "options")));
  assert.deepEqual(
    Effect.runSync(fromDatabaseSchema(withOptions(plain, {}))),
    Effect.runSync(fromDatabaseSchema(plain)),
  );
});

test("a non-default method is the postgresql:method option and is written back", () => {
  for (const method of ["hash", "gin", "gist", "spgist", "brin"]) {
    const indexed = model(`${table}; CREATE INDEX t_x ON t USING ${method} (x)`);
    assert.deepEqual(indexed.tables[0]!.indexes![0]!.options, { "postgresql:method": method });
    assert.match(
      written(indexed),
      new RegExp(`CREATE INDEX t_x ON public.t USING ${method} \\(x\\);$`),
    );
    assert.deepEqual(
      Effect.runSync(canonicalDatabaseSchema(indexed)).tables[0]!.indexes![0]!.options,
      { "postgresql:method": method },
    );
  }
});

test("fromDatabaseSchema refuses a foreign option or a malformed method, naming the index", () => {
  assert.match(refused(fromDatabaseSchema(foreign)), expected);
  for (const method of ["btree", "hnsw", "GIN", 1]) {
    assert.match(
      refused(fromDatabaseSchema(withOptions(plain, { "postgresql:method": method }))),
      /^Index t_x of public.t has postgresql:method .*, which is not a non-default built-in access method/,
    );
  }
});

test("the canonical form refuses a foreign option and keeps an empty map absent", () => {
  assert.match(refused(canonicalDatabaseSchema(foreign)), expected);
  assert.deepEqual(
    Effect.runSync(canonicalDatabaseSchema(withOptions(plain, {}))),
    Effect.runSync(canonicalDatabaseSchema(plain)),
  );
});

test("planned migrations refuse a foreign option and recreate an index whose method changes", () => {
  assert.match(refused(lower(model(table), foreign)), expected);
  assert.match(refused(lower(plain, foreign)), expected);
  const script = (before: DatabaseSchema, after: DatabaseSchema) =>
    Effect.runSync(Effect.flatMap(lower(before, after), dialect.encodeMigration)).trim();
  assert.equal(script(plain, withOptions(plain, {})), script(plain, plain));
  const gin = withOptions(plain, { "postgresql:method": "gin" });
  assert.match(
    script(plain, gin),
    /DROP INDEX public\.t_x;\nCREATE INDEX t_x ON public\.t USING gin \(x\);/,
  );
});

test("combinations the access method forbids are model diagnostics", () => {
  const diagnostics = (sql: string): readonly string[] => {
    const result = Effect.runSync(
      Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
    );
    return Result.isFailure(result) ? [result.failure.message] : [];
  };
  const base = "CREATE TABLE t (a integer, b integer)";
  for (const [index, what] of [
    [
      "CREATE UNIQUE INDEX i ON t USING hash (a)",
      "access method hash does not support unique indexes",
    ],
    [
      "CREATE INDEX i ON t USING hash (a, b)",
      "access method hash does not support multicolumn indexes",
    ],
    [
      "CREATE INDEX i ON t USING spgist (a, b)",
      "access method spgist does not support multicolumn indexes",
    ],
    [
      "CREATE INDEX i ON t USING brin (a ASC)",
      "access method brin does not support ASC, DESC and NULLS options",
    ],
    [
      "CREATE INDEX i ON t USING gin (a NULLS FIRST)",
      "access method gin does not support ASC, DESC and NULLS options",
    ],
  ] as const) {
    const [message] = diagnostics(`${base}; ${index}`);
    assert.ok(message?.includes(`Index public.i: ${what}`), `${index}: ${message}`);
  }
  for (const index of [
    "CREATE UNIQUE INDEX i ON t USING btree (a DESC NULLS LAST, b)",
    "CREATE INDEX i ON t USING gist (a, b)",
    "CREATE INDEX i ON t USING brin (a, b) WHERE a > 0",
  ]) {
    assert.deepEqual(diagnostics(`${base}; ${index}`), [], index);
  }
});
