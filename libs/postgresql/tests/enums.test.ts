// ADR 0028 Decision 2: until the model writes them, enums are refused by name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseEnum, DatabaseSchema } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  lowerMigration,
  toDatabaseSchema,
} from "../src/index.ts";

const status: DatabaseEnum = {
  identity: { name: "status", schema: "auth" },
  name: "status",
  values: ["a"],
};
const empty = Effect.runSync(toDatabaseSchema([]));

for (const [label, model] of [
  ["Enum auth.status", { ...empty, enums: [status] }],
  ["External enum auth.status", { ...empty, externals: { enums: [status] } }],
] as const satisfies readonly (readonly [string, DatabaseSchema])[]) {
  const refusal = `${label} cannot be written: PostgreSQL enum types are not supported yet`;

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
