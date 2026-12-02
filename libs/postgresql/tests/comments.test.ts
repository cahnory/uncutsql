// ADR 0029: PostgreSQL refuses a model with comments by name until it writes them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { canonicalDatabaseSchema, fromDatabaseSchema, lowerMigration } from "../src/index.ts";
import { modelOf } from "./workflow.ts";

test("a commented model is refused by name", () => {
  const plain = modelOf("CREATE TABLE public.t (a integer);");
  const commented: DatabaseSchema = {
    ...plain,
    tables: plain.tables.map((table) => ({
      ...table,
      columns: table.columns.map((column) => ({ ...column, comment: "Count" })),
    })),
  };
  for (const refused of [
    fromDatabaseSchema(commented),
    canonicalDatabaseSchema(commented),
    lowerMigration({ procedures: [] }, plain, commented),
  ]) {
    const result = Effect.runSync(Effect.result<unknown, Error, never>(refused));
    assert.ok(Result.isFailure(result));
    assert.match(
      result.failure.message,
      /Comment on column public\.t\.a: comments are not supported in PostgreSQL yet/,
    );
  }
});
