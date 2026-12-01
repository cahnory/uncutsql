// ADR 0020 Decision 2: MySQL writes no index option, so it refuses any, naming the index.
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

const table = "CREATE TABLE t (id INT PRIMARY KEY, x INT)";
const plain = model(`${table}; CREATE INDEX t_x ON t (x)`);
const tagged = withOptions(plain, { "postgresql:method": "gin" });
const expected = /^Index t_x of t has option postgresql:method, which the subset cannot write$/;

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

// ADR 0021 Decisions 1 and 2: USING BTREE is kept as written with no model value; MySQL is not a
// consumer of mysql:using and keeps refusing it.

test("USING BTREE at either position models as no option and formats as written", () => {
  const typed = model(
    "CREATE TABLE t (id INT, x INT, PRIMARY KEY USING BTREE (id), KEY t_x (x) USING BTREE)",
  );
  assert.deepEqual(typed, model("CREATE TABLE t (id INT, x INT, PRIMARY KEY (id), KEY t_x (x))"));
  const indexed = model(`${table}; CREATE INDEX t_x USING BTREE ON t (x)`);
  assert.deepEqual(indexed, plain);
  for (const source of [
    "CREATE INDEX t_x USING BTREE ON t (x)",
    "CREATE INDEX t_x ON t (x) USING BTREE",
    "CREATE TABLE t (\n  a INT,\n  PRIMARY KEY USING BTREE (a),\n  UNIQUE KEY u USING BTREE (a),\n  INDEX i (a) USING BTREE\n)",
  ]) {
    const formatted = Effect.runSync(
      Effect.flatMap(dialect.parse(source), (ast) => dialect.format(ast)),
    );
    assert.equal(formatted.replace(/;\s*$/, "").trim(), source);
  }
});

test("fromDatabaseSchema and migrations refuse mysql:using with the PGA-08-2 message", () => {
  const hashed = withOptions(plain, { "mysql:using": "HASH" });
  const message = /^Index t_x of t has option mysql:using, which the subset cannot write$/;
  assert.match(refused(fromDatabaseSchema(hashed)), message);
  assert.match(refused(lower(plain, hashed)), message);
});
