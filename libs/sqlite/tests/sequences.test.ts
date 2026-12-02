// ADR 0022 Decision 1: a model with sequences is refused by name, never written without them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema, DatabaseSequence } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const sequence: DatabaseSequence = {
  definition: {},
  identity: { catalog: "main", name: "s" },
  name: "s",
};
const model: DatabaseSchema = { sequences: [sequence], tables: [] };

test("fromDatabaseSchema refuses a sequence by name", () => {
  const result = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(result));
  assert.match(
    (result.failure as Error).message,
    /Sequence main\.s cannot be written: SQLite has no sequences/,
  );
  assert.deepEqual(Effect.runSync(fromDatabaseSchema({ sequences: [], tables: [] })), []);
});

test("lowerMigration refuses every sequence procedure by name", () => {
  for (const procedure of [
    { _tag: "CreateSequence", sequence },
    { _tag: "DropSequence", sequence },
    { _tag: "AlterSequence", after: sequence, before: sequence },
    { _tag: "RenameSequence", after: sequence, before: sequence },
  ] as const) {
    const result = Effect.runSync(
      Effect.result(lowerMigration({ procedures: [procedure] }, { tables: [] }, { tables: [] })),
    );
    assert.ok(Result.isFailure(result), procedure._tag);
    assert.match(
      (result.failure as Error).message,
      /Sequence main\.s cannot be written: SQLite has no sequences/,
    );
  }
});
