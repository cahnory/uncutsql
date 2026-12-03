// ADR 0029 Decision 2: a model with comments is refused by name, never written without them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const plain = Effect.runSync(
  Effect.flatMap(dialect.parse("CREATE TABLE t (a INTEGER);"), (ast) =>
    dialect.toDatabaseSchema(ast),
  ),
);
const commented: DatabaseSchema = {
  ...plain,
  tables: plain.tables.map((table) => ({ ...table, comment: "Items" })),
};
const refusal = "Comment on table main.t: comments are not supported in SQLite yet";

test("fromDatabaseSchema refuses a commented model by name", () => {
  const result = Effect.runSync(Effect.result(fromDatabaseSchema(commented)));
  assert.ok(Result.isFailure(result));
  assert.equal((result.failure as Error).message, `UnsupportedComment: ${refusal}`);
});

test("lowerMigration refuses either model and a SetComment procedure", () => {
  const set = planDatabaseMigration({
    changes: [
      {
        _tag: "CommentChanged",
        before: "Items",
        target: { identity: plain.tables[0]!.identity, kind: "table" },
      },
    ],
  });
  for (const [migration, before, after] of [
    [{ procedures: [] }, plain, commented],
    [{ procedures: [] }, commented, plain],
    [set, plain, plain],
  ] as const) {
    const result = Effect.runSync(Effect.result(lowerMigration(migration, before, after)));
    assert.ok(Result.isFailure(result));
    const error = result.failure as Error & { diagnostics?: { code: string; message: string }[] };
    assert.deepEqual(
      error.diagnostics?.map((item) => [item.code, item.message]),
      [["UnsupportedComment", `${refusal}; remove the comment`]],
    );
  }
});
