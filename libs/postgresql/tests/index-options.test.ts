// ADR 0019 Decision 2: PostgreSQL writes no index option before PGA-08-3, so it refuses any, naming the index.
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

const table = "CREATE TABLE t (id INTEGER PRIMARY KEY, x INTEGER)";
const plain = model(`${table}; CREATE INDEX t_x ON t (x)`);
const tagged = withOptions(plain, { "postgresql:method": "gin" });
const expected =
  /^Index t_x of public.t has option postgresql:method, which PostgreSQL cannot write$/;

test("parsed indexes carry no options and an empty options map writes as an absent one", () => {
  assert.ok(plain.tables[0]!.indexes!.every((index) => !Object.hasOwn(index, "options")));
  assert.deepEqual(
    Effect.runSync(fromDatabaseSchema(withOptions(plain, {}))),
    Effect.runSync(fromDatabaseSchema(plain)),
  );
});

test("fromDatabaseSchema refuses an index option with the index and key named", () => {
  assert.match(refused(fromDatabaseSchema(tagged)), expected);
});

test("the canonical form refuses an index option and keeps an empty map absent", () => {
  assert.match(refused(canonicalDatabaseSchema(tagged)), expected);
  assert.deepEqual(
    Effect.runSync(canonicalDatabaseSchema(withOptions(plain, {}))),
    Effect.runSync(canonicalDatabaseSchema(plain)),
  );
});

test("planned migrations refuse an added or changed index option", () => {
  assert.match(refused(lower(model(table), tagged)), expected);
  assert.match(refused(lower(plain, tagged)), expected);
  assert.equal(
    Effect.runSync(
      Effect.flatMap(lower(plain, withOptions(plain, {})), dialect.encodeMigration),
    ).trim(),
    Effect.runSync(Effect.flatMap(lower(plain, plain), dialect.encodeMigration)).trim(),
  );
});
