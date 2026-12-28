// ADR 0073 Decision 2.1: operators and casts in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  castObjects,
  commentObjects,
  decodeDatabaseSchema,
  describeChange,
  diffDatabases,
  operatorObjects,
  planDatabaseMigration,
  planDownMigration,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseCast, DatabaseOperator, DatabaseSchema } from "../src/index.ts";

const int = { name: "int" };
const text = { name: "text" };
const plus: DatabaseOperator = {
  definition: { commutator: "+" },
  identity: { name: "+", schema: "public" },
  left: int,
  right: int,
};
const bang: DatabaseOperator = {
  definition: {},
  identity: { name: "!", schema: "public" },
  right: int,
};
const toText: DatabaseCast = {
  definition: { context: "assignment", function: "int_to_text" },
  source: int,
  target: text,
};

const model = (fields: Partial<DatabaseSchema>): DatabaseSchema => ({ tables: [], ...fields });
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;
const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
  planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));

test("operators and casts decode with strict fields, and absent equals empty", () => {
  const value = model({ casts: [toText], operators: [plus, bang] });
  assert.deepEqual(Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))), value);
  for (const bad of [
    { operators: [{ definition: {}, identity: { name: "+" } }], tables: [] },
    {
      operators: [{ definition: {}, identity: { name: "+" }, owner: "x", right: int }],
      tables: [],
    },
    { casts: [{ definition: {}, source: int }], tables: [] },
    { casts: [{ definition: {}, extra: 1, source: int, target: text }], tables: [] },
  ]) {
    assert.throws(() => Effect.runSync(decodeDatabaseSchema(bad)));
  }
  assert.deepEqual(diff(model({ casts: [] }), model({})), []);
  assert.deepEqual(diff(model({ operators: [] }), model({})), []);
  assert.deepEqual(validateDatabase(model({ operators: [] }), "after"), []);
});

test("validateDatabase reports repeated operators and casts", () => {
  const codes = (fields: Partial<DatabaseSchema>) =>
    validateDatabase(model(fields), "after").map((item) => [item.code, item.message]);
  assert.deepEqual(codes({ operators: [plus, { ...plus, definition: {} }] }), [
    ["DuplicateOperator", 'operator public.+({"name":"int"}, {"name":"int"}) already exists'],
  ]);
  assert.deepEqual(codes({ operators: [bang, { ...bang, definition: {} }] }), [
    ["DuplicateOperator", 'operator public.!(NONE, {"name":"int"}) already exists'],
  ]);
  assert.deepEqual(codes({ casts: [toText, { ...toText, definition: {} }] }), [
    ["DuplicateCast", 'cast from type {"name":"int"} to type {"name":"text"} already exists'],
  ]);
  assert.deepEqual(
    codes({ casts: [toText, { ...toText, target: int }], operators: [plus, bang] }),
    [],
  );
});

test("diff pairs operators by identity and operands, and casts by types", () => {
  const changedPlus = { ...plus, definition: { commutator: "+", negator: "-" } };
  assert.deepEqual(diff(model({}), model({ operators: [plus] })), [
    { _tag: "OperatorAdded", operator: plus },
  ]);
  assert.deepEqual(diff(model({ operators: [plus] }), model({})), [
    { _tag: "OperatorRemoved", operator: plus },
  ]);
  assert.deepEqual(diff(model({ operators: [plus] }), model({ operators: [changedPlus] })), [
    { _tag: "OperatorChanged", after: changedPlus, before: plus },
  ]);
  // A prefix and an infix operator of the same name are different operators.
  assert.deepEqual(diff(model({ operators: [plus] }), model({ operators: [plus, bang] })), [
    { _tag: "OperatorAdded", operator: bang },
  ]);
  assert.deepEqual(diff(model({}), model({ casts: [toText] })), [
    { _tag: "CastAdded", cast: toText },
  ]);
  assert.deepEqual(diff(model({ casts: [toText] }), model({})), [
    { _tag: "CastRemoved", cast: toText },
  ]);
  const changedCast = { ...toText, definition: { context: "explicit", function: "int_to_text" } };
  assert.deepEqual(diff(model({ casts: [toText] }), model({ casts: [changedCast] })), [
    { _tag: "CastChanged", after: changedCast, before: toText },
  ]);
  assert.deepEqual(
    diff(model({ casts: [toText] }), model({ casts: [{ ...toText, target: int }] })).map(
      (change) => change._tag,
    ),
    ["CastRemoved", "CastAdded"],
  );
});

test("diff describes operators by identity and operands, and casts by types", () => {
  const described = (change: ReturnType<typeof diff>[number]) => describeChange(change);
  assert.equal(
    described(diff(model({}), model({ operators: [bang] }))[0]!),
    'OperatorAdded {"identity":{"name":"!","schema":"public"},"right":{"name":"int"}}',
  );
  assert.equal(
    described(
      diff(model({ casts: [toText] }), model({ casts: [{ ...toText, definition: {} }] }))[0]!,
    ),
    'CastChanged {"source":{"name":"int"},"target":{"name":"text"}}',
  );
});

test("comments of operators and casts are diffed and labelled", () => {
  const commented = model({
    casts: [{ ...toText, comment: "cast" }],
    operators: [{ ...plus, comment: "plus" }],
  });
  assert.deepEqual(
    diff(model({ casts: [toText], operators: [plus] }), commented)
      .filter((change) => change._tag === "CommentChanged")
      .map((change) => change._tag),
    ["CommentChanged", "CommentChanged"],
  );
  assert.deepEqual(
    commentObjects([commented]).map((item) => item.label),
    [
      'Comment on operator public.+({"name":"int"}, {"name":"int"})',
      'Comment on cast ({"name":"int"} AS {"name":"text"})',
    ],
  );
  assert.deepEqual(
    commentObjects([model({ operators: [{ ...bang, comment: "bang" }] })]).map(
      (item) => item.label,
    ),
    ['Comment on operator public.!(NONE, {"name":"int"})'],
  );
});

test("migration procedures create, drop and alter operators and casts, and down reverses them", () => {
  const changedPlus = { ...plus, definition: { commutator: "+", negator: "-" } };
  const changedCast = { ...toText, definition: { context: "explicit", function: "int_to_text" } };
  assert.deepEqual(plan(model({}), model({ operators: [plus] })).procedures, [
    { _tag: "CreateOperator", operator: plus },
  ]);
  assert.deepEqual(
    plan(model({ operators: [plus] }), model({ operators: [changedPlus] })).procedures,
    [{ _tag: "AlterOperator", after: changedPlus, before: plus }],
  );
  assert.deepEqual(plan(model({ operators: [bang] }), model({})).procedures, [
    { _tag: "DropOperator", operator: bang },
  ]);
  assert.deepEqual(plan(model({}), model({ casts: [toText] })).procedures, [
    { _tag: "CreateCast", cast: toText },
  ]);
  assert.deepEqual(plan(model({ casts: [toText] }), model({ casts: [changedCast] })).procedures, [
    { _tag: "AlterCast", after: changedCast, before: toText },
  ]);
  assert.deepEqual(plan(model({ casts: [toText] }), model({})).procedures, [
    { _tag: "DropCast", cast: toText },
  ]);

  const down = (before: DatabaseSchema, after: DatabaseSchema) => {
    const reverted = planDownMigration(plan(before, after));
    assert.ok(typeof reverted !== "string");
    return reverted.procedures;
  };
  assert.deepEqual(down(model({}), model({ operators: [plus] })), [
    { _tag: "DropOperator", operator: plus },
  ]);
  assert.deepEqual(down(model({ operators: [plus] }), model({ operators: [changedPlus] })), [
    { _tag: "AlterOperator", after: plus, before: changedPlus },
  ]);
  assert.deepEqual(down(model({ operators: [bang] }), model({})), [
    { _tag: "CreateOperator", operator: bang },
  ]);
  assert.deepEqual(down(model({}), model({ casts: [toText] })), [
    { _tag: "DropCast", cast: toText },
  ]);
  assert.deepEqual(down(model({ casts: [toText] }), model({ casts: [changedCast] })), [
    { _tag: "AlterCast", after: toText, before: changedCast },
  ]);
  assert.deepEqual(down(model({ casts: [toText] }), model({})), [
    { _tag: "CreateCast", cast: toText },
  ]);
});

test("the object helpers list each operator and cast once by its key", () => {
  assert.deepEqual(
    operatorObjects(model({ operators: [plus, bang] }), model({ operators: [plus] })),
    [plus, bang],
  );
  assert.deepEqual(castObjects(model({ casts: [toText] }), model({ casts: [toText] })), [toText]);
  assert.deepEqual(operatorObjects(model({})), []);
});
