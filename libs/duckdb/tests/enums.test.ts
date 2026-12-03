// ADR 0028 Decision 2: a model with enum types is refused by name, never written without them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseEnum, DatabaseSchema } from "@uncutsql/core";

import { canonicalDatabaseSchema, fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const status: DatabaseEnum = {
  identity: { name: "status", schema: "main" },
  name: "status",
  values: ["a"],
};
const empty: DatabaseSchema = { namespaces: [], tables: [] };

for (const [label, model] of [
  ["Enum main.status", { ...empty, enums: [status] }],
  ["External enum main.status", { ...empty, externals: { enums: [status] } }],
] as const) {
  const refusal = `${label} cannot be written: the DuckDB subset has no enum types yet`;

  test(`fromDatabaseSchema and canonicalDatabaseSchema refuse: ${label}`, () => {
    for (const refused of [fromDatabaseSchema(model), canonicalDatabaseSchema(model)]) {
      const result = Effect.runSync(Effect.result<unknown, Error, never>(refused));
      assert.ok(Result.isFailure(result));
      assert.equal(result.failure.message, `UnsupportedEnum: ${refusal}`);
    }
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
