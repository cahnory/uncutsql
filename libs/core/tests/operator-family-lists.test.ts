// ADR 0073 Decision 2.1: operator families, and their classes, in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  commentObjects,
  decodeDatabaseSchema,
  describeChange,
  diffDatabases,
  operatorClassKey,
  operatorClassLabel,
  operatorFamilyKey,
  operatorFamilyLabel,
  operatorFamilyObjects,
  planDatabaseMigration,
  planDownMigration,
  validateDatabase,
} from "../src/index.ts";
import type {
  DatabaseOperatorClass,
  DatabaseOperatorFamily,
  DatabaseSchema,
} from "../src/index.ts";

const int = { name: "int" };
const intOps: DatabaseOperatorClass = {
  definition: { default: true, inputType: int, members: [1, 2] },
  identity: { name: "int4_ops", schema: "public" },
};
const family: DatabaseOperatorFamily = {
  classes: [intOps],
  definition: { owner: "postgres" },
  identity: { name: "integer_ops", schema: "public" },
  method: "btree",
};
const otherFamily: DatabaseOperatorFamily = {
  definition: { owner: "postgres" },
  identity: { name: "text_ops", schema: "public" },
  method: "btree",
};

const model = (fields: Partial<DatabaseSchema>): DatabaseSchema => ({ tables: [], ...fields });
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;
const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
  planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));

test("operator families and classes decode with strict fields, and absent equals empty", () => {
  const value = model({ operatorFamilies: [family, otherFamily] });
  assert.deepEqual(Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))), value);
  for (const bad of [
    { operatorFamilies: [{ definition: {}, identity: { name: "f" } }], tables: [] },
    {
      operatorFamilies: [{ definition: {}, identity: { name: "f" }, method: "btree", owner: "x" }],
      tables: [],
    },
    {
      operatorFamilies: [
        {
          classes: [{ definition: {}, identity: { name: "c" }, method: "btree" }],
          definition: {},
          identity: { name: "f" },
          method: "btree",
        },
      ],
      tables: [],
    },
  ]) {
    assert.throws(() => Effect.runSync(decodeDatabaseSchema(bad)));
  }
  assert.deepEqual(diff(model({ operatorFamilies: [] }), model({})), []);
  assert.deepEqual(
    diff(
      model({ operatorFamilies: [{ ...otherFamily, classes: [] }] }),
      model({ operatorFamilies: [otherFamily] }),
    ),
    [],
  );
});

test("validateDatabase reports repeated families and classes per access method", () => {
  const codes = (fields: Partial<DatabaseSchema>) =>
    validateDatabase(model(fields), "after").map((item) => [item.code, item.message]);
  assert.deepEqual(codes({ operatorFamilies: [family, { ...family, definition: {} }] }), [
    [
      "DuplicateOperatorFamily",
      'operator family "integer_ops" for access method "btree" already exists in schema "public"',
    ],
    [
      "DuplicateOperatorClass",
      'operator class "int4_ops" for access method "btree" already exists in schema "public"',
    ],
  ]);
  // A class name is unique across the families of its access method, not inside one family.
  assert.deepEqual(
    codes({
      operatorFamilies: [
        family,
        { ...otherFamily, classes: [{ ...intOps, identity: intOps.identity }] },
      ],
    }).map((item) => item[0]),
    ["DuplicateOperatorClass"],
  );
  assert.deepEqual(
    codes({
      operatorFamilies: [
        family,
        {
          ...family,
          classes: [{ ...intOps, identity: { name: "int4_other", schema: "public" } }],
          identity: { name: "other", schema: "public" },
        },
      ],
    }),
    [],
  );
  assert.deepEqual(
    codes({
      operatorFamilies: [
        family,
        { ...family, identity: { name: "integer_ops", schema: "public" }, method: "hash" },
      ],
    }),
    [],
  );
});

test("diff pairs families by identity and method, and classes by method and identity", () => {
  const changedFamily = { ...family, definition: { owner: "admin" } };
  assert.deepEqual(diff(model({}), model({ operatorFamilies: [family] })), [
    { _tag: "OperatorFamilyAdded", family },
  ]);
  assert.deepEqual(diff(model({ operatorFamilies: [family] }), model({})), [
    { _tag: "OperatorFamilyRemoved", family },
  ]);
  assert.deepEqual(
    diff(model({ operatorFamilies: [family] }), model({ operatorFamilies: [changedFamily] })),
    [{ _tag: "OperatorFamilyChanged", after: changedFamily, before: family }],
  );
  // A changed class is only a class change: the family keeps its own definition.
  const changedClass = { ...intOps, definition: { ...intOps.definition, default: false } };
  assert.deepEqual(
    diff(
      model({ operatorFamilies: [family] }),
      model({ operatorFamilies: [{ ...family, classes: [changedClass] }] }),
    ),
    [
      {
        _tag: "OperatorClassChanged",
        after: changedClass,
        before: intOps,
        family: { identity: family.identity, method: "btree" },
      },
    ],
  );
  // A class added to a family the models both hold.
  assert.deepEqual(
    diff(
      model({ operatorFamilies: [{ ...family, classes: [] }] }),
      model({ operatorFamilies: [family] }),
    ),
    [
      {
        _tag: "OperatorClassAdded",
        family: { identity: family.identity, method: "btree" },
        operatorClass: intOps,
      },
    ],
  );
});

test("a family added or removed carries its classes, with no class changes of its own", () => {
  assert.deepEqual(diff(model({}), model({ operatorFamilies: [family] })), [
    { _tag: "OperatorFamilyAdded", family },
  ]);
  assert.deepEqual(diff(model({ operatorFamilies: [family] }), model({})), [
    { _tag: "OperatorFamilyRemoved", family },
  ]);
});

test("a class that moves to another family is removed from one and added to the other", () => {
  const before = model({ operatorFamilies: [family, otherFamily] });
  const moved = model({
    operatorFamilies: [
      { ...family, classes: [] },
      { ...otherFamily, classes: [intOps] },
    ],
  });
  assert.deepEqual(diff(before, moved), [
    {
      _tag: "OperatorClassRemoved",
      family: { identity: family.identity, method: "btree" },
      operatorClass: intOps,
    },
    {
      _tag: "OperatorClassAdded",
      family: { identity: otherFamily.identity, method: "btree" },
      operatorClass: intOps,
    },
  ]);
  assert.deepEqual(
    diff(
      model({ operatorFamilies: [family] }),
      model({ operatorFamilies: [{ ...otherFamily, classes: [intOps] }] }),
    ).map((change) => change._tag),
    ["OperatorFamilyRemoved", "OperatorFamilyAdded"],
  );
});

test("comments of families and classes are diffed and labelled", () => {
  const commented = model({
    operatorFamilies: [
      { ...family, classes: [{ ...intOps, comment: "class" }], comment: "family" },
    ],
  });
  assert.deepEqual(
    diff(model({ operatorFamilies: [family] }), commented)
      .filter((change) => change._tag === "CommentChanged")
      .map((change) => change._tag),
    ["CommentChanged", "CommentChanged"],
  );
  assert.deepEqual(
    commentObjects([commented]).map((item) => item.label),
    [
      "Comment on operator family public.integer_ops USING btree",
      "Comment on operator class public.int4_ops USING btree",
    ],
  );
  assert.deepEqual(
    commentObjects([commented]).map((item) => item.identity),
    [family.identity, intOps.identity],
  );
});

test("migration procedures create, drop and alter families and classes, and down reverses them", () => {
  const changedFamily = { ...family, definition: { owner: "admin" } };
  const changedClass = { ...intOps, definition: { ...intOps.definition, default: false } };
  const classOf = { identity: family.identity, method: "btree" };
  assert.deepEqual(plan(model({}), model({ operatorFamilies: [family] })).procedures, [
    { _tag: "CreateOperatorFamily", family },
  ]);
  assert.deepEqual(
    plan(model({ operatorFamilies: [family] }), model({ operatorFamilies: [changedFamily] }))
      .procedures,
    [{ _tag: "AlterOperatorFamily", after: changedFamily, before: family }],
  );
  assert.deepEqual(plan(model({ operatorFamilies: [family] }), model({})).procedures, [
    { _tag: "DropOperatorFamily", family },
  ]);
  assert.deepEqual(
    plan(
      model({ operatorFamilies: [family] }),
      model({ operatorFamilies: [{ ...family, classes: [changedClass] }] }),
    ).procedures,
    [{ _tag: "AlterOperatorClass", after: changedClass, before: intOps, family: classOf }],
  );
  assert.deepEqual(
    plan(
      model({ operatorFamilies: [{ ...family, classes: [] }] }),
      model({ operatorFamilies: [family] }),
    ).procedures,
    [{ _tag: "CreateOperatorClass", family: classOf, operatorClass: intOps }],
  );
  assert.deepEqual(
    plan(
      model({ operatorFamilies: [family] }),
      model({ operatorFamilies: [{ ...family, classes: [] }] }),
    ).procedures,
    [{ _tag: "DropOperatorClass", family: classOf, operatorClass: intOps }],
  );

  const down = (before: DatabaseSchema, after: DatabaseSchema) => {
    const reverted = planDownMigration(plan(before, after));
    assert.ok(typeof reverted !== "string");
    return reverted.procedures;
  };
  assert.deepEqual(down(model({}), model({ operatorFamilies: [family] })), [
    { _tag: "DropOperatorFamily", family },
  ]);
  assert.deepEqual(
    down(model({ operatorFamilies: [family] }), model({ operatorFamilies: [changedFamily] })),
    [{ _tag: "AlterOperatorFamily", after: family, before: changedFamily }],
  );
  assert.deepEqual(down(model({ operatorFamilies: [family] }), model({})), [
    { _tag: "CreateOperatorFamily", family },
  ]);
  assert.deepEqual(
    down(
      model({ operatorFamilies: [family] }),
      model({ operatorFamilies: [{ ...family, classes: [changedClass] }] }),
    ),
    [{ _tag: "AlterOperatorClass", after: intOps, before: changedClass, family: classOf }],
  );
  assert.deepEqual(
    down(
      model({ operatorFamilies: [{ ...family, classes: [] }] }),
      model({ operatorFamilies: [family] }),
    ),
    [{ _tag: "DropOperatorClass", family: classOf, operatorClass: intOps }],
  );
  assert.deepEqual(
    down(
      model({ operatorFamilies: [family] }),
      model({ operatorFamilies: [{ ...family, classes: [] }] }),
    ),
    [{ _tag: "CreateOperatorClass", family: classOf, operatorClass: intOps }],
  );
});

test("the object helpers list each family once by key, and the keys and labels are stable", () => {
  assert.deepEqual(
    operatorFamilyObjects(
      model({ operatorFamilies: [family, otherFamily] }),
      model({ operatorFamilies: [family] }),
    ),
    [family, otherFamily],
  );
  assert.deepEqual(operatorFamilyObjects(model({})), []);
  assert.equal(operatorFamilyLabel(family), "public.integer_ops USING btree");
  assert.equal(
    operatorClassLabel({ identity: intOps.identity, method: "btree" }),
    "public.int4_ops USING btree",
  );
  assert.notEqual(operatorFamilyKey(family), operatorFamilyKey({ ...family, method: "hash" }));
  assert.equal(
    operatorClassKey("btree", intOps),
    operatorClassKey("btree", { identity: intOps.identity }),
  );
  assert.notEqual(operatorClassKey("btree", intOps), operatorClassKey("hash", intOps));
});

test("diff describes families and classes by identity and access method", () => {
  assert.equal(
    describeChange(diff(model({}), model({ operatorFamilies: [family] }))[0]!),
    'OperatorFamilyAdded {"identity":{"name":"integer_ops","schema":"public"},"method":"btree"}',
  );
  assert.equal(
    describeChange(
      diff(
        model({ operatorFamilies: [family] }),
        model({ operatorFamilies: [{ ...family, classes: [] }] }),
      )[0]!,
    ),
    'OperatorClassRemoved {"identity":{"name":"int4_ops","schema":"public"},"method":"btree"}',
  );
  assert.equal(
    describeChange(
      diff(
        model({ operatorFamilies: [family] }),
        model({ operatorFamilies: [{ ...family, definition: {} }] }),
      )[0]!,
    ),
    'OperatorFamilyChanged {"identity":{"name":"integer_ops","schema":"public"},"method":"btree"}',
  );
});
