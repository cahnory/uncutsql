// ADR 0029 Decision 2: libSQL refuses comments by name, through SQLite's model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect, fromDatabaseSchema, lowerMigration } from "../src/index.ts";

test("fromDatabaseSchema and lowerMigration refuse a commented model by name", () => {
  const plain = Effect.runSync(
    Effect.flatMap(dialect.parse("CREATE TABLE t (a INTEGER);"), (ast) =>
      dialect.toDatabaseSchema(ast),
    ),
  );
  const commented = {
    ...plain,
    tables: plain.tables.map((table) => ({ ...table, comment: "Items" })),
  };
  for (const refused of [
    fromDatabaseSchema(commented),
    lowerMigration({ procedures: [] }, plain, commented),
  ]) {
    const result = Effect.runSync(Effect.result<unknown, Error, never>(refused));
    assert.ok(Result.isFailure(result));
    assert.match(
      result.failure.message,
      /Comment on table main\.t: comments are not supported in SQLite yet/,
    );
  }
});
