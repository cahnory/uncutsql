// ADR 0073 Decision 2.1: foreign data wrappers, servers and user mappings, in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  commentObjects,
  decodeDatabaseSchema,
  describeChange,
  diffDatabases,
  foreignDataKey,
  foreignDataLabel,
  foreignDataObjects,
  planDatabaseMigration,
  planDownMigration,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseForeignData, DatabaseSchema } from "../src/index.ts";

const wrapper: DatabaseForeignData = {
  comment: "remote tables",
  definition: { handler: { name: "postgres_fdw" }, owner: "postgres", validator: "none" },
  kind: "foreignDataWrapper",
  name: "remote",
  options: [{ name: "debug", value: "false" }],
};
const server: DatabaseForeignData = {
  definition: { owner: "postgres", wrapper: "remote" },
  kind: "server",
  name: "origin",
  options: [
    { name: "host", value: "db.example" },
    { name: "port", value: "5432" },
  ],
};
const mapping: DatabaseForeignData = {
  definition: {},
  kind: "userMapping",
  options: [{ name: "user", value: "reader" }],
  role: "reader",
  server: "origin",
};

const model = (fields: Partial<DatabaseSchema>): DatabaseSchema => ({ tables: [], ...fields });
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;
const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
  planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));

test("foreign data decodes with strict fields, and absent options equal empty ones", () => {
  const value = model({ foreignData: [wrapper, server, mapping] });
  assert.deepEqual(Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))), value);
  for (const bad of [
    { foreignData: [{ definition: {}, kind: "server", name: "s", role: "r" }], tables: [] },
    { foreignData: [{ definition: {}, kind: "unknown", name: "s" }], tables: [] },
    // A user mapping has no comment.
    {
      foreignData: [{ comment: "x", definition: {}, kind: "userMapping", role: "r", server: "s" }],
      tables: [],
    },
    {
      foreignData: [{ definition: {}, kind: "server", name: "s", options: [{ name: "a" }] }],
      tables: [],
    },
    {
      foreignData: [
        { definition: {}, kind: "server", name: "s", options: [{ name: "a", value: 1 }] },
      ],
      tables: [],
    },
    { foreignData: [{ comment: "", definition: {}, kind: "server", name: "s" }], tables: [] },
  ]) {
    assert.throws(() => Effect.runSync(decodeDatabaseSchema(bad)));
  }
  assert.deepEqual(diff(model({ foreignData: [] }), model({})), []);
  // Absent options and empty options are the same value.
  const withoutOptions = { definition: server.definition, kind: "server" as const, name: "origin" };
  assert.deepEqual(
    diff(
      model({ foreignData: [{ ...server, options: [] }] }),
      model({ foreignData: [withoutOptions] }),
    ),
    [],
  );
});

test("foreign data keys are the kind and name, or the role and server of a user mapping", () => {
  assert.equal(foreignDataKey(wrapper), JSON.stringify(["foreignDataWrapper", "remote"]));
  assert.equal(foreignDataKey(server), JSON.stringify(["server", "origin"]));
  assert.equal(foreignDataKey(mapping), JSON.stringify(["userMapping", "reader", "origin"]));
  assert.notEqual(
    foreignDataKey(wrapper),
    foreignDataKey({ definition: {}, kind: "server", name: "remote" }),
  );
  assert.equal(foreignDataLabel(wrapper), "foreign-data wrapper remote");
  assert.equal(foreignDataLabel(server), "server origin");
  assert.equal(foreignDataLabel(mapping), "user mapping for reader server origin");
});

test("validateDatabase reports repeated wrappers, servers and user mappings, with PostgreSQL's wording", () => {
  const codes = (fields: Partial<DatabaseSchema>) =>
    validateDatabase(model(fields), "after").map((item) => [item.code, item.message]);
  assert.deepEqual(codes({ foreignData: [wrapper, { ...wrapper, definition: {} }] }), [
    ["DuplicateForeignDataWrapper", 'foreign-data wrapper "remote" already exists'],
  ]);
  assert.deepEqual(codes({ foreignData: [server, { ...server, definition: {} }] }), [
    ["DuplicateServer", 'server "origin" already exists'],
  ]);
  assert.deepEqual(codes({ foreignData: [mapping, { ...mapping, definition: {} }] }), [
    ["DuplicateUserMapping", 'user mapping for "reader" already exists for server "origin"'],
  ]);
  // Names are unique per kind: a wrapper and a server may share a name.
  assert.deepEqual(codes({ foreignData: [wrapper, { ...server, name: "remote" }] }), []);
  // A user mapping is unique by role and server, not by role alone.
  assert.deepEqual(codes({ foreignData: [mapping, { ...mapping, server: "other" }] }), []);
});

test("diff pairs foreign data by key, and compares definition and options by name", () => {
  const changedDefinition = { ...server, definition: { owner: "admin", wrapper: "remote" } };
  assert.deepEqual(diff(model({}), model({ foreignData: [server] })), [
    { _tag: "ForeignDataAdded", foreignData: server },
  ]);
  assert.deepEqual(diff(model({ foreignData: [server] }), model({})), [
    { _tag: "ForeignDataRemoved", foreignData: server },
  ]);
  assert.deepEqual(
    diff(model({ foreignData: [server] }), model({ foreignData: [changedDefinition] })),
    [{ _tag: "ForeignDataChanged", after: changedDefinition, before: server }],
  );
  // Option order is not semantic: the same pairs in another order are no change.
  const reordered = { ...server, options: [...(server.options ?? [])].reverse() };
  assert.deepEqual(diff(model({ foreignData: [server] }), model({ foreignData: [reordered] })), []);
  // A changed option value is a change.
  const changedOption = {
    ...server,
    options: [
      { name: "host", value: "db.example" },
      { name: "port", value: "5433" },
    ],
  };
  assert.deepEqual(
    diff(model({ foreignData: [server] }), model({ foreignData: [changedOption] })),
    [{ _tag: "ForeignDataChanged", after: changedOption, before: server }],
  );
  // An option added or removed is a change.
  const dropped = { ...server, options: [{ name: "host", value: "db.example" }] };
  assert.deepEqual(diff(model({ foreignData: [server] }), model({ foreignData: [dropped] })), [
    { _tag: "ForeignDataChanged", after: dropped, before: server },
  ]);
  const changedMapping = { ...mapping, options: [{ name: "user", value: "writer" }] };
  assert.deepEqual(
    diff(model({ foreignData: [mapping] }), model({ foreignData: [changedMapping] })),
    [{ _tag: "ForeignDataChanged", after: changedMapping, before: mapping }],
  );
});

test("procedures create, drop and alter foreign data, and the down migration swaps them", () => {
  const changed = { ...server, definition: { owner: "admin", wrapper: "remote" } };
  assert.deepEqual(plan(model({}), model({ foreignData: [server] })).procedures, [
    { _tag: "CreateForeignData", foreignData: server },
  ]);
  assert.deepEqual(plan(model({ foreignData: [server] }), model({})).procedures, [
    { _tag: "DropForeignData", foreignData: server },
  ]);
  assert.deepEqual(
    plan(model({ foreignData: [server] }), model({ foreignData: [changed] })).procedures,
    [{ _tag: "AlterForeignData", after: changed, before: server }],
  );
  const down = (before: DatabaseSchema, after: DatabaseSchema) => {
    const reverted = planDownMigration(plan(before, after));
    assert.ok(typeof reverted !== "string");
    return reverted.procedures;
  };
  assert.deepEqual(down(model({}), model({ foreignData: [server] })), [
    { _tag: "DropForeignData", foreignData: server },
  ]);
  assert.deepEqual(down(model({ foreignData: [server] }), model({})), [
    { _tag: "CreateForeignData", foreignData: server },
  ]);
  assert.deepEqual(down(model({ foreignData: [server] }), model({ foreignData: [changed] })), [
    { _tag: "AlterForeignData", after: server, before: changed },
  ]);
});

test("foreign data objects list each object once by its key", () => {
  assert.deepEqual(
    foreignDataObjects(
      model({ foreignData: [wrapper, server] }),
      model({ foreignData: [server, mapping] }),
    ),
    [wrapper, server, mapping],
  );
});

test("comments take wrappers and servers; user mappings have none", () => {
  const commented = model({ foreignData: [wrapper, server, mapping] });
  assert.deepEqual(
    commentObjects([commented]).map((item) => item.label),
    ["Comment on foreign-data wrapper remote"],
  );
  assert.deepEqual(
    commentObjects([model({ foreignData: [{ ...server, comment: "origin server" }] })]).map(
      (item) => item.label,
    ),
    ["Comment on server origin"],
  );
  assert.deepEqual(
    commentObjects([commented]).map((item) => item.identity),
    [{ name: "remote" }],
  );
});

test("describeChange names foreign data by kind, name, and role and server for a mapping", () => {
  assert.equal(
    describeChange(diff(model({}), model({ foreignData: [server] }))[0]!),
    'ForeignDataAdded {"kind":"server","name":"origin"}',
  );
  assert.equal(
    describeChange(diff(model({ foreignData: [mapping] }), model({}))[0]!),
    'ForeignDataRemoved {"kind":"userMapping","role":"reader","server":"origin"}',
  );
});
