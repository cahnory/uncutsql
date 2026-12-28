// D1 resolves virtual tables with SQLite's resolver.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect as sqlite } from "@uncutsql/sqlite";

import { dialect } from "../src/index.ts";

const resolve = ({ parse, resolveSemanticSchema, toDatabaseSchema }: typeof dialect) =>
  Effect.runSync(
    parse("CREATE VIRTUAL TABLE v USING fts5(a);").pipe(
      Effect.flatMap(toDatabaseSchema),
      Effect.flatMap(resolveSemanticSchema),
    ),
  );

test("virtual tables have SQLite's facts", () => {
  const resolved = resolve(dialect);
  assert.equal(resolved.schema.relations[0]?.kind, "virtualTable");
  assert.deepEqual(resolved, resolve(sqlite));
});
