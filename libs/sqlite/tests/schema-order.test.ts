import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { orderSchemaDocuments } from "@uncutsql/core";

import { dialect, schema } from "../src/index.ts";

test("SQLite sets no schemaDependencies and keeps path order", () => {
  assert.equal(dialect.schemaDependencies, undefined);
  const documents = [
    "CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a (id));",
    "CREATE TABLE a (id INTEGER PRIMARY KEY);",
    "CREATE INDEX a_id ON a (id);",
  ].map((sql) => Effect.runSync(schema.decode(sql)));
  assert.deepEqual(orderSchemaDocuments(dialect, documents), Result.succeed([0, 1, 2]));
});
