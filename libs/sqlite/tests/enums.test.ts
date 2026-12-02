// ADR 0028 Decision 2: a model with enum types is refused by name, never written without them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseEnum, DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const status: DatabaseEnum = { identity: { name: "status" }, name: "status", values: ["a"] };

for (const [label, model] of [
  ["Enum status", { enums: [status], tables: [] }],
  ["External enum status", { externals: { enums: [status] }, tables: [] }],
] as const satisfies readonly (readonly [string, DatabaseSchema])[]) {
  const refusal = `${label} cannot be written: the SQLite subset has no enum types yet`;

  test(`fromDatabaseSchema refuses: ${label}`, () => {
    const result = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
    assert.ok(Result.isFailure(result));
    assert.equal((result.failure as Error).message, `UnsupportedEnum: ${refusal}`);
  });

  test(`lowerMigration refuses either model: ${label}`, () => {
    for (const [before, after] of [
      [{ tables: [] }, model],
      [model, { tables: [] }],
      [model, model],
    ] as const) {
      const result = Effect.runSync(
        Effect.result(lowerMigration({ procedures: [] }, before, after)),
      );
      assert.ok(Result.isFailure(result));
      const error = result.failure as Error & { diagnostics?: { code: string; message: string }[] };
      assert.deepEqual(
        error.diagnostics?.map((item) => [item.code, item.message]),
        [["UnsupportedEnum", `${refusal}; remove the enum`]],
      );
    }
  });
}
