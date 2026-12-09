// ADR 0028 Decision 2: a model with enum types is refused by name, never written without them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseEnum, DatabaseSchema } from "@uncutsql/core";

import { canonicalDatabaseSchema, fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const status: DatabaseEnum = {
  identity: { name: "status", schema: "app" },
  name: "status",
  values: ["a"],
};
const empty: DatabaseSchema = { namespaces: [], tables: [] };
const pair = { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" };

for (const [label, model] of [
  ["Enum app.status", { ...empty, enums: [status] }],
  ["External enum app.status", { ...empty, externals: { enums: [status] } }],
] as const) {
  const refusal = `${label} cannot be written: the MySQL subset has no enum types yet`;

  test(`fromDatabaseSchema refuses: ${label}`, () => {
    const result = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
    assert.ok(Result.isFailure(result));
    assert.equal((result.failure as Error).message, `UnsupportedEnum: ${refusal}`);
  });

  test(`canonicalDatabaseSchema refuses: ${label}`, () => {
    assert.throws(
      () => Effect.runSync(canonicalDatabaseSchema(model, { connection: pair, server: pair })),
      {
        message: `UnsupportedEnum: ${refusal}`,
      },
    );
  });

  test(`lowerMigration refuses either model: ${label}`, () => {
    for (const [before, after] of [
      [empty, model],
      [model, empty],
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
