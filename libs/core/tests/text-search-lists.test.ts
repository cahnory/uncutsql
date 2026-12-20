// ADR 0073 Decision 2.1: text search objects in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  commentObjects,
  decodeDatabaseSchema,
  describeChange,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  textSearchKey,
  textSearchLabel,
  textSearchObjects,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseSchema, DatabaseTextSearchObject } from "../src/index.ts";

const english: DatabaseTextSearchObject = {
  definition: { owner: "postgres", parser: "default" },
  identity: { name: "english", schema: "public" },
  kind: "configuration",
};
const englishParser: DatabaseTextSearchObject = {
  definition: { start: "prsd_start" },
  identity: { name: "english", schema: "public" },
  kind: "parser",
};

const model = (fields: Partial<DatabaseSchema>): DatabaseSchema => ({ tables: [], ...fields });
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;
const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
  planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));

test("text search objects decode with strict fields, and absent equals empty", () => {
  const value = model({ textSearch: [english, englishParser] });
  assert.deepEqual(Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))), value);
  for (const bad of [
    { tables: [], textSearch: [{ definition: {}, identity: { name: "english" } }] },
    {
      tables: [],
      textSearch: [{ definition: {}, identity: { name: "english" }, kind: "dictionary", x: 1 }],
    },
    {
      tables: [],
      textSearch: [{ definition: {}, identity: { name: "english" }, kind: "dict" }],
    },
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(decodeDatabaseSchema(bad)))));
  }
  assert.deepEqual(Effect.runSync(decodeDatabaseSchema({ tables: [], textSearch: [] })), {
    tables: [],
    textSearch: [],
  });
});

test("a text search object is its kind and identity, labelled by both", () => {
  assert.notEqual(textSearchKey(english), textSearchKey(englishParser));
  assert.equal(textSearchLabel(english), "text search configuration public.english");
  assert.deepEqual(
    textSearchObjects(
      model({ textSearch: [english, englishParser] }),
      model({ textSearch: [english] }),
    ),
    [english, englishParser],
  );
});

test("validateDatabase reports a repeated object of each kind by its own code", () => {
  for (const kind of ["configuration", "dictionary", "parser", "template"] as const) {
    const item: DatabaseTextSearchObject = { ...english, kind };
    const found = validateDatabase(model({ textSearch: [item, item] }), "after");
    const code = `DuplicateTextSearch${kind[0]!.toUpperCase()}${kind.slice(1)}`;
    assert.deepEqual(
      found.map((diagnostic) => [diagnostic.code, diagnostic.message]),
      [[code, `text search ${kind} "english" already exists in schema "public"`]],
    );
  }
  assert.deepEqual(validateDatabase(model({ textSearch: [english, englishParser] }), "after"), []);
});

test("diff adds, removes and changes text search objects by kind and identity", () => {
  const changed = { ...english, definition: { owner: "postgres", parser: "other" } };
  assert.deepEqual(diff(model({}), model({ textSearch: [english] })), [
    { _tag: "TextSearchObjectAdded", textSearch: english },
  ]);
  assert.deepEqual(diff(model({ textSearch: [english] }), model({})), [
    { _tag: "TextSearchObjectRemoved", textSearch: english },
  ]);
  assert.deepEqual(diff(model({ textSearch: [english] }), model({ textSearch: [changed] })), [
    { _tag: "TextSearchObjectChanged", after: changed, before: english },
  ]);
  assert.deepEqual(
    diff(model({ textSearch: [english] }), model({ textSearch: [englishParser] })).map(
      (change) => change._tag,
    ),
    ["TextSearchObjectRemoved", "TextSearchObjectAdded"],
  );
});

test("comments of text search objects are diffed and labelled by their kind", () => {
  const commented = model({
    textSearch: [
      { ...english, comment: "words" },
      { ...englishParser, comment: "tokens" },
    ],
  });
  assert.deepEqual(
    diff(model({ textSearch: [english, englishParser] }), commented).map((change) => change._tag),
    ["CommentChanged", "CommentChanged"],
  );
  assert.deepEqual(
    commentObjects([commented]).map((item) => item.label),
    [
      "Comment on text search configuration public.english",
      "Comment on text search parser public.english",
    ],
  );
  assert.deepEqual(
    commentObjects([commented]).map((item) => item.identity),
    [english.identity, englishParser.identity],
  );
});

test("migration procedures create, drop and alter text search objects, and down reverses them", () => {
  const changed = { ...english, definition: { owner: "postgres", parser: "other" } };
  assert.deepEqual(plan(model({}), model({ textSearch: [english] })).procedures, [
    { _tag: "CreateTextSearchObject", textSearch: english },
  ]);
  assert.deepEqual(plan(model({ textSearch: [english] }), model({})).procedures, [
    { _tag: "DropTextSearchObject", textSearch: english },
  ]);
  assert.deepEqual(
    plan(model({ textSearch: [english] }), model({ textSearch: [changed] })).procedures,
    [{ _tag: "AlterTextSearchObject", after: changed, before: english }],
  );

  const down = (before: DatabaseSchema, after: DatabaseSchema) => {
    const reverted = planDownMigration(plan(before, after));
    assert.ok(typeof reverted !== "string");
    return reverted.procedures;
  };
  assert.deepEqual(down(model({}), model({ textSearch: [english] })), [
    { _tag: "DropTextSearchObject", textSearch: english },
  ]);
  assert.deepEqual(down(model({ textSearch: [english] }), model({})), [
    { _tag: "CreateTextSearchObject", textSearch: english },
  ]);
  assert.deepEqual(down(model({ textSearch: [english] }), model({ textSearch: [changed] })), [
    { _tag: "AlterTextSearchObject", after: english, before: changed },
  ]);
});

test("diff describes text search objects by kind and identity", () => {
  assert.equal(
    describeChange(diff(model({}), model({ textSearch: [english] }))[0]!),
    'TextSearchObjectAdded {"identity":{"name":"english","schema":"public"},"kind":"configuration"}',
  );
});
