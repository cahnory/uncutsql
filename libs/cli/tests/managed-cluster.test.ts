// ADR 0074 Decision 2.4: the cluster check of toDesiredSchema runs without managedSchemas.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { SchemaDiffError } from "@uncutsql/core";
import type { Dialect } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { toDesiredSchema } from "../src/schema-input.ts";

const stub = (model: DatabaseSchema) =>
  ({ toDatabaseSchema: () => Effect.succeed(model) }) as unknown as Dialect<
    unknown,
    unknown,
    Error,
    never
  >;

test("toDesiredSchema refuses cluster changes without managedSchemas", async () => {
  const model: DatabaseSchema = {
    environment: { changes: [{ action: "create", kind: "role", name: "r" }] },
    tables: [],
  };
  const result = await Effect.runPromise(
    Effect.flip(toDesiredSchema(stub(model), undefined, undefined)),
  );
  assert.ok(result instanceof SchemaDiffError);
  assert.deepEqual(
    result.diagnostics.map(({ code, table }) => [code, table]),
    [["UnmanagedClusterObject", { name: "r" }]],
  );
});

test("toDesiredSchema accepts a model with no cluster changes", async () => {
  const model: DatabaseSchema = { tables: [] };
  assert.equal(await Effect.runPromise(toDesiredSchema(stub(model), undefined, undefined)), model);
});
