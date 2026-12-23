// ADR 0074 Decision 5: until the lists are generated, PostgreSQL refuses them and never ignores
// them; canonical models drop them, as owners.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { canonicalDatabaseSchema, fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const target = { identity: { name: "t", schema: "public" }, kind: "table" } as const;
const empty: DatabaseSchema = {
  namespaces: [
    { identity: { name: "public" }, name: "public", options: { "postgresql:predefined": true } },
  ],
  tables: [],
};
const privileged: DatabaseSchema = { ...empty, privileges: [{ items: [], target }] };

test("PostgreSQL refuses privileges with EncodeError", () => {
  for (const effect of [
    fromDatabaseSchema(privileged),
    lowerMigration({ procedures: [] }, empty, privileged),
    lowerMigration({ procedures: [{ _tag: "SetPrivileges", after: [], target }] }, empty, empty),
  ]) {
    const result = Effect.runSync(Effect.result(effect as Effect.Effect<unknown, unknown>));
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof EncodeError);
    assert.match(result.failure.message, /privileges/);
  }
});

test("canonical models drop privileges", () => {
  const canonical = Effect.runSync(canonicalDatabaseSchema(privileged));
  assert.equal(canonical.privileges, undefined);
});
