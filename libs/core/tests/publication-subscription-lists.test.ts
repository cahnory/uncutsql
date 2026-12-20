// ADR 0073 Decision 2.1: publications and subscriptions, in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  commentObjects,
  decodeDatabaseSchema,
  describeChange,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  publicationObjects,
  subscriptionObjects,
  validateDatabase,
} from "../src/index.ts";
import type { DatabasePublication, DatabaseSchema, DatabaseSubscription } from "../src/index.ts";

const publication: DatabasePublication = {
  definition: { forAllTables: true, owner: "postgres" },
  name: "all_tables",
};
const otherPublication: DatabasePublication = {
  definition: { forAllTables: false, owner: "postgres", tables: ["public.t"] },
  name: "some_tables",
};
const subscription: DatabaseSubscription = {
  definition: { connection: "host=origin", enabled: true, publications: ["all_tables"] },
  name: "replica",
};

const model = (fields: Partial<DatabaseSchema>): DatabaseSchema => ({ tables: [], ...fields });
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;
const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
  planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
const down = (before: DatabaseSchema, after: DatabaseSchema) => {
  const reverted = planDownMigration(plan(before, after));
  assert.ok(typeof reverted !== "string");
  return reverted.procedures;
};

test("publications and subscriptions decode with strict fields, and absent equals empty", () => {
  const value = model({
    publications: [publication, otherPublication],
    subscriptions: [subscription],
  });
  assert.deepEqual(Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))), value);
  for (const bad of [
    { publications: [{ definition: {} }], tables: [] },
    { publications: [{ definition: {}, name: "p", owner: "x" }], tables: [] },
    { subscriptions: [{ definition: {}, name: 1 }], tables: [] },
    { subscriptions: [{ connection: "x", definition: {}, name: "s" }], tables: [] },
  ]) {
    assert.throws(() => Effect.runSync(decodeDatabaseSchema(bad)));
  }
  assert.deepEqual(
    Effect.runSync(decodeDatabaseSchema({ publications: [], subscriptions: [], tables: [] })),
    { publications: [], subscriptions: [], tables: [] },
  );
});

test("validateDatabase reports repeated publications and subscriptions", () => {
  const codes = (fields: Partial<DatabaseSchema>) =>
    validateDatabase(model(fields), "after").map((item) => [item.code, item.message]);
  assert.deepEqual(codes({ publications: [publication, { ...publication, definition: {} }] }), [
    ["DuplicatePublication", 'publication "all_tables" already exists'],
  ]);
  assert.deepEqual(codes({ subscriptions: [subscription, { ...subscription, definition: {} }] }), [
    ["DuplicateSubscription", 'subscription "replica" already exists'],
  ]);
  assert.deepEqual(codes({ publications: [publication], subscriptions: [subscription] }), []);
});

test("publications and subscriptions are listed once by name", () => {
  const other = model({ publications: [publication], subscriptions: [subscription] });
  assert.deepEqual(publicationObjects(other, other), [publication]);
  assert.deepEqual(subscriptionObjects(other, model({})), [subscription]);
  assert.deepEqual(publicationObjects(model({})), []);
});

test("diffDatabases adds, removes and changes publications and subscriptions", () => {
  assert.deepEqual(diff(model({}), model({ publications: [publication] })), [
    { _tag: "PublicationAdded", publication },
  ]);
  assert.deepEqual(diff(model({ publications: [publication] }), model({})), [
    { _tag: "PublicationRemoved", publication },
  ]);
  const changed = { ...publication, definition: { forAllTables: false, owner: "postgres" } };
  assert.deepEqual(
    diff(model({ publications: [publication] }), model({ publications: [changed] })),
    [{ _tag: "PublicationChanged", after: changed, before: publication }],
  );
  assert.deepEqual(diff(model({}), model({ subscriptions: [subscription] })), [
    { _tag: "SubscriptionAdded", subscription },
  ]);
  assert.deepEqual(diff(model({ subscriptions: [subscription] }), model({})), [
    { _tag: "SubscriptionRemoved", subscription },
  ]);
  const changedSubscription = { ...subscription, definition: { enabled: false } };
  assert.deepEqual(
    diff(model({ subscriptions: [subscription] }), model({ subscriptions: [changedSubscription] })),
    [{ _tag: "SubscriptionChanged", after: changedSubscription, before: subscription }],
  );
  assert.deepEqual(
    diff(model({ publications: [publication] }), model({ publications: [publication] })),
    [],
  );
});

test("publications and subscriptions plan create, alter and drop procedures, swapped down", () => {
  assert.deepEqual(plan(model({}), model({ publications: [publication] })).procedures, [
    { _tag: "CreatePublication", publication },
  ]);
  assert.deepEqual(plan(model({ publications: [publication] }), model({})).procedures, [
    { _tag: "DropPublication", publication },
  ]);
  const changed = { ...publication, definition: {} };
  assert.deepEqual(
    plan(model({ publications: [publication] }), model({ publications: [changed] })).procedures,
    [{ _tag: "AlterPublication", after: changed, before: publication }],
  );
  assert.deepEqual(plan(model({}), model({ subscriptions: [subscription] })).procedures, [
    { _tag: "CreateSubscription", subscription },
  ]);
  assert.deepEqual(plan(model({ subscriptions: [subscription] }), model({})).procedures, [
    { _tag: "DropSubscription", subscription },
  ]);
  const changedSubscription = { ...subscription, definition: {} };
  assert.deepEqual(
    plan(model({ subscriptions: [subscription] }), model({ subscriptions: [changedSubscription] }))
      .procedures,
    [{ _tag: "AlterSubscription", after: changedSubscription, before: subscription }],
  );

  assert.deepEqual(down(model({}), model({ publications: [publication] })), [
    { _tag: "DropPublication", publication },
  ]);
  assert.deepEqual(down(model({ publications: [publication] }), model({})), [
    { _tag: "CreatePublication", publication },
  ]);
  assert.deepEqual(
    down(model({ publications: [publication] }), model({ publications: [changed] })),
    [{ _tag: "AlterPublication", after: publication, before: changed }],
  );
  assert.deepEqual(down(model({}), model({ subscriptions: [subscription] })), [
    { _tag: "DropSubscription", subscription },
  ]);
  assert.deepEqual(down(model({ subscriptions: [subscription] }), model({})), [
    { _tag: "CreateSubscription", subscription },
  ]);
  assert.deepEqual(
    down(model({ subscriptions: [subscription] }), model({ subscriptions: [changedSubscription] })),
    [{ _tag: "AlterSubscription", after: subscription, before: changedSubscription }],
  );
});

test("publications and subscriptions describe their names and carry comments", () => {
  assert.equal(
    describeChange(diff(model({}), model({ publications: [publication] }))[0]!),
    'PublicationAdded {"name":"all_tables"}',
  );
  assert.equal(
    describeChange(diff(model({ subscriptions: [subscription] }), model({}))[0]!),
    'SubscriptionRemoved {"name":"replica"}',
  );
  const commented = { ...subscription, comment: "replicates" };
  const commentedPublication = { ...publication, comment: "all" };
  const commentedModel = model({
    publications: [commentedPublication],
    subscriptions: [commented],
  });
  assert.deepEqual(
    commentObjects([commentedModel]).map((item) => item.label),
    ["Comment on publication all_tables", "Comment on subscription replica"],
  );
  assert.deepEqual(
    diff(
      model({ publications: [publication], subscriptions: [subscription] }),
      model({ publications: [commentedPublication], subscriptions: [commented] }),
    )
      .filter((change) => change._tag === "CommentChanged")
      .map((change) => change._tag),
    ["CommentChanged", "CommentChanged"],
  );
});
