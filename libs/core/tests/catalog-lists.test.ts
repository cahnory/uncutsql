// ADR 0073 Decision 2.1: languages, transforms, access methods and conversions in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  commentObjects,
  decodeDatabaseSchema,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  validateDatabase,
} from "../src/index.ts";
import type {
  DatabaseAccessMethod,
  DatabaseConversion,
  DatabaseLanguage,
  DatabaseSchema,
  DatabaseTransform,
} from "../src/index.ts";

const plpgsql: DatabaseLanguage = {
  definition: { handler: "plpgsql_call_handler" },
  name: "plpgsql",
};
const sql: DatabaseLanguage = { definition: { trusted: true }, name: "sql" };
const intArray: DatabaseTransform = {
  definition: { fromSql: "int_from_sql" },
  language: "plpgsql",
  type: { name: "int" },
};
const intText: DatabaseTransform = {
  definition: { toSql: "int_to_sql" },
  language: "sql",
  type: { name: "int" },
};
const btree: DatabaseAccessMethod = {
  definition: { handler: "bthandler" },
  kind: "index",
  name: "btree",
};
const heap: DatabaseAccessMethod = {
  definition: { handler: "heap_tableam" },
  kind: "table",
  name: "heap",
};
const latin: DatabaseConversion = {
  definition: { default: false, from: "UTF8", to: "LATIN1" },
  identity: { name: "utf8_to_latin1", schema: "public" },
  name: "utf8_to_latin1",
};

const model = (fields: Partial<DatabaseSchema>): DatabaseSchema => ({ tables: [], ...fields });
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;
const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
  planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));

test("the four lists decode with strict fields, and absent equals empty", () => {
  const value = model({
    accessMethods: [btree, heap],
    conversions: [latin],
    languages: [plpgsql, sql],
    transforms: [intArray, intText],
  });
  assert.deepEqual(Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))), value);
  for (const bad of [
    { languages: [{ definition: {} }], tables: [] },
    { languages: [{ definition: {}, name: "x", owner: "y" }], tables: [] },
    { tables: [], transforms: [{ definition: {}, language: "sql" }] },
    { tables: [], transforms: [{ definition: {}, language: "sql", name: "t", type: "int" }] },
    { accessMethods: [{ definition: {}, kind: "view", name: "x" }], tables: [] },
    { accessMethods: [{ definition: {}, name: "x" }], tables: [] },
    { conversions: [{ definition: {}, identity: { name: "c" } }], tables: [] },
  ]) {
    assert.throws(() => Effect.runSync(decodeDatabaseSchema(bad)));
  }
});

test("validateDatabase reports each repeated key of the four lists", () => {
  assert.deepEqual(
    validateDatabase(
      model({
        accessMethods: [btree, heap],
        conversions: [latin],
        languages: [plpgsql, sql],
        transforms: [intArray, intText],
      }),
      "after",
    ),
    [],
  );
  const codes = (fields: Partial<DatabaseSchema>) =>
    validateDatabase(model(fields), "after").map((item) => [item.code, item.message]);
  assert.deepEqual(codes({ languages: [plpgsql, { ...sql, name: "plpgsql" }] }), [
    ["DuplicateLanguage", 'language "plpgsql" already exists'],
  ]);
  assert.deepEqual(codes({ transforms: [intArray, { ...intArray, definition: {} }] }), [
    ["DuplicateTransform", 'transform for type {"name":"int"} language "plpgsql" already exists'],
  ]);
  assert.deepEqual(codes({ accessMethods: [btree, { ...heap, name: "btree" }] }), [
    ["DuplicateAccessMethod", 'access method "btree" already exists'],
  ]);
  assert.deepEqual(codes({ conversions: [latin, { ...latin, name: "other" }] }), [
    ["DuplicateConversion", 'conversion "public.utf8_to_latin1" already exists'],
  ]);
});

test("diff pairs each list by its key and compares definitions", () => {
  const changedLanguage = { ...plpgsql, definition: { handler: "other_handler" } };
  assert.deepEqual(diff(model({}), model({ languages: [plpgsql] })), [
    { _tag: "LanguageAdded", language: plpgsql },
  ]);
  assert.deepEqual(diff(model({ languages: [plpgsql] }), model({})), [
    { _tag: "LanguageRemoved", language: plpgsql },
  ]);
  assert.deepEqual(diff(model({ languages: [plpgsql] }), model({ languages: [changedLanguage] })), [
    { _tag: "LanguageChanged", after: changedLanguage, before: plpgsql },
  ]);

  const changedTransform = { ...intArray, definition: { fromSql: "other" } };
  assert.deepEqual(diff(model({}), model({ transforms: [intArray] })), [
    { _tag: "TransformAdded", transform: intArray },
  ]);
  assert.deepEqual(diff(model({ transforms: [intArray] }), model({ transforms: [intText] })), [
    { _tag: "TransformRemoved", transform: intArray },
    { _tag: "TransformAdded", transform: intText },
  ]);
  assert.deepEqual(
    diff(model({ transforms: [intArray] }), model({ transforms: [changedTransform] })),
    [{ _tag: "TransformChanged", after: changedTransform, before: intArray }],
  );

  const changedMethod = { ...btree, definition: { handler: "other" } };
  assert.deepEqual(diff(model({}), model({ accessMethods: [btree] })), [
    { _tag: "AccessMethodAdded", accessMethod: btree },
  ]);
  assert.deepEqual(
    diff(model({ accessMethods: [btree] }), model({ accessMethods: [changedMethod] })),
    [{ _tag: "AccessMethodChanged", after: changedMethod, before: btree }],
  );
  // A different kind under the same name is a removal and an addition.
  const asTable = { ...btree, kind: "table" as const };
  assert.deepEqual(diff(model({ accessMethods: [btree] }), model({ accessMethods: [asTable] })), [
    { _tag: "AccessMethodRemoved", accessMethod: btree },
    { _tag: "AccessMethodAdded", accessMethod: asTable },
  ]);

  const changedConversion = { ...latin, definition: { default: true, from: "UTF8", to: "LATIN1" } };
  assert.deepEqual(diff(model({}), model({ conversions: [latin] })), [
    { _tag: "ConversionAdded", conversion: latin },
  ]);
  assert.deepEqual(
    diff(model({ conversions: [latin] }), model({ conversions: [changedConversion] })),
    [{ _tag: "ConversionChanged", after: changedConversion, before: latin }],
  );
});

test("diff compares the comments of the four lists", () => {
  const changes = diff(
    model({
      accessMethods: [btree],
      conversions: [latin],
      languages: [plpgsql],
      transforms: [intArray],
    }),
    model({
      accessMethods: [{ ...btree, comment: "b-tree" }],
      conversions: [{ ...latin, comment: "latin" }],
      languages: [{ ...plpgsql, comment: "procedural" }],
      transforms: [{ ...intArray, comment: "int" }],
    }),
  );
  assert.deepEqual(
    changes.map((change) => ("target" in change ? change.target : change._tag)),
    [
      { kind: "language", name: "plpgsql" },
      { kind: "transform", language: "plpgsql", type: { name: "int" } },
      { kind: "accessMethod", name: "btree" },
      { identity: latin.identity, kind: "conversion" },
    ],
  );
});

test("comment objects label the four kinds", () => {
  const labels = commentObjects([
    model({
      accessMethods: [{ ...btree, comment: "b" }],
      conversions: [{ ...latin, comment: "c" }],
      languages: [{ ...plpgsql, comment: "l" }],
      transforms: [{ ...intArray, comment: "t" }],
    }),
  ]).map((item) => item.label);
  assert.deepEqual(labels, [
    "Comment on language plpgsql",
    'Comment on transform for {"name":"int"} language plpgsql',
    "Comment on access method btree",
    "Comment on conversion public.utf8_to_latin1",
  ]);
});

test("migration procedures create, drop and alter the four lists, and down reverses them", () => {
  const changedLanguage = { ...plpgsql, definition: { handler: "other_handler" } };
  assert.deepEqual(plan(model({}), model({ languages: [plpgsql] })).procedures, [
    { _tag: "CreateLanguage", language: plpgsql },
  ]);
  assert.deepEqual(
    plan(model({ languages: [plpgsql] }), model({ languages: [changedLanguage] })).procedures,
    [{ _tag: "AlterLanguage", after: changedLanguage, before: plpgsql }],
  );
  assert.deepEqual(plan(model({ transforms: [intArray] }), model({})).procedures, [
    { _tag: "DropTransform", transform: intArray },
  ]);
  assert.deepEqual(plan(model({ accessMethods: [btree] }), model({})).procedures, [
    { _tag: "DropAccessMethod", accessMethod: btree },
  ]);
  assert.deepEqual(plan(model({}), model({ conversions: [latin] })).procedures, [
    { _tag: "CreateConversion", conversion: latin },
  ]);

  const changedConversion = { ...latin, definition: { default: true, from: "UTF8", to: "LATIN1" } };
  const down = (before: DatabaseSchema, after: DatabaseSchema) => {
    const reverted = planDownMigration(plan(before, after));
    assert.ok(typeof reverted !== "string");
    return reverted.procedures;
  };
  assert.deepEqual(down(model({}), model({ languages: [plpgsql] })), [
    { _tag: "DropLanguage", language: plpgsql },
  ]);
  assert.deepEqual(down(model({ languages: [plpgsql] }), model({ languages: [changedLanguage] })), [
    { _tag: "AlterLanguage", after: plpgsql, before: changedLanguage },
  ]);
  assert.deepEqual(down(model({ transforms: [intArray] }), model({})), [
    { _tag: "CreateTransform", transform: intArray },
  ]);
  assert.deepEqual(down(model({ accessMethods: [btree] }), model({})), [
    { _tag: "CreateAccessMethod", accessMethod: btree },
  ]);
  assert.deepEqual(
    down(model({ conversions: [latin] }), model({ conversions: [changedConversion] })),
    [{ _tag: "AlterConversion", after: latin, before: changedConversion }],
  );
});
