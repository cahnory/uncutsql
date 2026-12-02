// ADR 0029 Decision 2: D1 refuses comments by name, through SQLite's model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect } from "../src/index.ts";

test("lowerMigration refuses a commented model by name", () => {
  const plain = Effect.runSync(
    Effect.flatMap(dialect.parse("CREATE TABLE t (a INTEGER);"), (ast) =>
      dialect.toDatabaseSchema(ast),
    ),
  );
  const commented = {
    ...plain,
    tables: plain.tables.map((table) => ({ ...table, comment: "Items" })),
  };
  const result = Effect.runSync(
    Effect.result(dialect.lowerMigration({ procedures: [] }, plain, commented)),
  );
  assert.ok(Result.isFailure(result));
  assert.match(
    result.failure.message,
    /Comment on table main\.t: comments are not supported in SQLite yet/,
  );
});
