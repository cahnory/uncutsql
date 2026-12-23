// ADR 0074 Decision 6: PostgreSQL refuses default privileges until it writes them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const empty: DatabaseSchema = { namespaces: [], tables: [] };

test("PostgreSQL refuses default privileges with EncodeError", () => {
  const entry = { items: [], objects: "tables", role: "owner" } as const;
  const declared: DatabaseSchema = { ...empty, defaultPrivileges: [entry] };
  const procedure = { _tag: "SetDefaultPrivileges", after: [], objects: "tables", role: "owner" };
  for (const effect of [
    fromDatabaseSchema(declared),
    lowerMigration({ procedures: [] }, empty, declared),
    lowerMigration({ procedures: [procedure as never] }, empty, empty),
  ]) {
    const result = Effect.runSync(Effect.result(effect as Effect.Effect<unknown, unknown>));
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof EncodeError);
    assert.equal(
      result.failure.message,
      "Database model declares default privileges, which PostgreSQL migrations do not write yet",
    );
  }
});
