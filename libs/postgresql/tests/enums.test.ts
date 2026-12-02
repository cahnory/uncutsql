// ADR 0028 Decision 2: until the model writes them, enums are refused by name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseEnum, DatabaseSchema } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  lowerMigration,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";

test("toDatabaseSchema refuses enum statements and user type names", () => {
  const statements = Effect.runSync(
    schema.decode({
      offset: 0,
      source: [
        "CREATE TYPE app.status AS ENUM ('a')",
        "ALTER TYPE status ADD VALUE 'b'",
        "DECLARE EXTERNAL TYPE auth.level AS ENUM ()",
        "CREATE TABLE t (a app.status, b text DEFAULT 'a'::mood[])",
        "CREATE FUNCTION f(a status) RETURNS SETOF mood LANGUAGE sql AS ''",
        "DECLARE EXTERNAL FUNCTION auth.g() RETURNS auth.level",
      ].join(";\n"),
    }),
  ).value;
  const result = Effect.runSync(Effect.result(toDatabaseSchema(statements)));
  assert.ok(Result.isFailure(result));
  const suffix = ": PostgreSQL enum types are not supported yet";
  assert.deepEqual(
    result.failure.diagnostics.map(({ code, column, message, table }) => {
      assert.equal(code, "UnsupportedEnum");
      assert.ok(message.endsWith(suffix), message);
      return [message.slice(0, -suffix.length), `${table.schema}.${table.name}`, column];
    }),
    [
      ["CREATE TYPE app.status", "app.status", undefined],
      ["ALTER TYPE … ADD VALUE public.status", "public.status", undefined],
      ["DECLARE EXTERNAL TYPE auth.level", "auth.level", undefined],
      ["User type app.status in public.t", "public.t", "a"],
      ["User type mood in public.t", "public.t", "b"],
      ["User type status in public.f", "public.f", undefined],
      ["User type mood in public.f", "public.f", undefined],
      ["User type auth.level in auth.g", "auth.g", undefined],
    ],
  );
});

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
