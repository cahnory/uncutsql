import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffStructures, SchemaDiffError } from "../src/index.ts";
import type { DatabaseSchema, DatabaseTable } from "../src/index.ts";

const table = (name: string, columns: readonly string[]): DatabaseTable => ({
  columns: columns.map((key) => ({ constraints: [], dataType: "integer", key, name: key })),
  constraints: [],
  identity: { name },
  name,
  options: {},
});
const database = (...tables: DatabaseTable[]): DatabaseSchema => ({ tables });
const tags = (a: DatabaseSchema, b: DatabaseSchema, dialect = {}) =>
  Effect.runSync(diffStructures(dialect, a, b)).changes.map((change) => change._tag);

/** Folds column order, which a real normal form keeps: it makes normalization observable. */
const sortColumns = (schema: DatabaseSchema) =>
  Effect.succeed({
    tables: schema.tables.map((item) => ({
      ...item,
      columns: item.columns.toSorted((x, y) => x.key.localeCompare(y.key)),
    })),
  });

test("diffStructures compares raw models when the dialect has no normal form", () => {
  const a = database(table("t", ["a", "b"]));
  assert.deepEqual(tags(a, database(table("t", ["a", "b"]))), []);
  assert.deepEqual(tags(a, database(table("t", ["b", "a"]))), ["TableChanged"]);
  assert.deepEqual(tags(a, database()), ["TableRemoved"]);
});

test("diffStructures applies normalizeSchema to both sides", () => {
  const ordered = database(table("t", ["a", "b"]));
  const reversed = database(table("t", ["b", "a"]));
  const dialect = { normalizeSchema: sortColumns };
  assert.deepEqual(tags(ordered, reversed, dialect), []);
  assert.deepEqual(tags(reversed, ordered, dialect), []);
});

test("diffStructures fails with the normal form's error and with diff diagnostics", () => {
  const failure = new Error("no normal form");
  const failed = Effect.runSync(
    Effect.result(
      diffStructures({ normalizeSchema: () => Effect.fail(failure) }, database(), database()),
    ),
  );
  assert.ok(Result.isFailure(failed));
  assert.equal(failed.failure, failure);
  const duplicate = Effect.runSync(
    Effect.result(diffStructures({}, database(table("t", ["a"]), table("t", ["a"])), database())),
  );
  assert.ok(Result.isFailure(duplicate));
  assert.ok(duplicate.failure instanceof SchemaDiffError);
});
