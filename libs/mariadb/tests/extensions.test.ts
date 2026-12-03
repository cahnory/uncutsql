// ADR 0026 Decision 2: MariaDB refuses extensions under its own name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const model: DatabaseSchema = { extensions: [{ name: "hstore" }], namespaces: [], tables: [] };
const refusal = "Extension hstore cannot be written: the MariaDB subset has no extensions yet";

test("fromDatabaseSchema and lowerMigration refuse extensions by name", () => {
  const written = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(written));
  assert.equal((written.failure as Error).message, refusal);
  const lowered = Effect.runSync(Effect.result(lowerMigration({ procedures: [] }, model, model)));
  assert.ok(Result.isFailure(lowered));
  const error = lowered.failure as Error & { diagnostics?: { code: string; message: string }[] };
  assert.deepEqual(
    error.diagnostics?.map((item) => [item.code, item.message]),
    [["UnsupportedExtension", `${refusal}; remove the extension`]],
  );
});
