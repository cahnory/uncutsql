// ADR 0074: MariaDB refuses privileges, in a model and in a `SetPrivileges` procedure.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const target = { identity: { name: "t", schema: "public" }, kind: "table" } as const;
const empty: DatabaseSchema = { namespaces: [], tables: [] };
const privileged: DatabaseSchema = { ...empty, privileges: [{ items: [], target }] };

test("MariaDB refuses privileges with EncodeError", () => {
  for (const effect of [
    fromDatabaseSchema(privileged),
    lowerMigration({ procedures: [] }, empty, privileged),
    lowerMigration({ procedures: [{ _tag: "SetPrivileges", after: [], target }] }, empty, empty),
  ]) {
    const result = Effect.runSync(Effect.result(effect as Effect.Effect<unknown, unknown>));
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof EncodeError);
    assert.equal(
      result.failure.message,
      "Database model declares privileges unsupported by MariaDB",
    );
  }
});

test("MariaDB refuses default privileges with EncodeError", () => {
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
      "Database model declares default privileges unsupported by MariaDB",
    );
  }
});
