// ADR 0020 Decision 6: DuckDB writes no view option, so it refuses any, naming the view.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema, SchemaValue } from "@uncutsql/core";

import { dialect, fromDatabaseSchema } from "../src/index.ts";

const model = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast)));
const withOptions = (
  database: DatabaseSchema,
  options: { readonly [key: string]: SchemaValue },
): DatabaseSchema => ({
  ...database,
  views: (database.views ?? []).map((view) => ({ ...view, options })),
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
const plain = model(`${table}; CREATE VIEW v AS SELECT x FROM t`);
const tagged = withOptions(plain, { "postgresql:materialized": true });
const expected = /^View main\.v has option postgresql:materialized, which DuckDB cannot write$/;

test("parsed views carry no options and an empty options map writes as an absent one", () => {
  assert.ok(plain.views!.every((view) => !Object.hasOwn(view, "options")));
  assert.deepEqual(
    Effect.runSync(fromDatabaseSchema(withOptions(plain, {}))),
    Effect.runSync(fromDatabaseSchema(plain)),
  );
});

test("fromDatabaseSchema refuses a view option with the view and key named", () => {
  assert.match(refused(fromDatabaseSchema(tagged)), expected);
});

test("planned migrations refuse an added or changed view option", () => {
  assert.match(refused(lower(model(table), tagged)), expected);
  assert.match(refused(lower(plain, tagged)), expected);
  assert.equal(
    Effect.runSync(
      Effect.flatMap(lower(plain, withOptions(plain, {})), dialect.encodeMigration),
    ).trim(),
    Effect.runSync(Effect.flatMap(lower(plain, plain), dialect.encodeMigration)).trim(),
  );
});
