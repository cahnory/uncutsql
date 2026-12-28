// ADR 0073 Decision 17: external publications, wrappers and servers, and publication members.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffPublicationMembers } from "../src/diff.ts";
import {
  changedExternals,
  decodeDatabaseSchema,
  describeChange,
  diffDatabases,
  externalObjects,
  planDatabaseMigration,
  planDownMigration,
  publicationMemberObjects,
  SchemaModelError,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseMigration, DatabasePublicationMember, DatabaseSchema } from "../src/index.ts";

const member = (
  name: string,
  definition: DatabasePublicationMember["definition"] = {},
  publication = "supabase_realtime",
): DatabasePublicationMember => ({
  definition,
  publication,
  table: { name, schema: "public" },
});
const model = (fields: Partial<DatabaseSchema>): DatabaseSchema => ({ tables: [], ...fields });
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;
const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
  planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
const decode = (value: unknown) => Effect.runSync(Effect.result(decodeDatabaseSchema(value)));
const failurePath = (value: unknown) => {
  const result = decode(value);
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof SchemaModelError);
  return result.failure.path;
};

test("decode reads the new externals and publicationMembers strictly", () => {
  const good = {
    externals: {
      foreignData: [
        { definition: {}, kind: "foreignDataWrapper", name: "w" },
        { definition: {}, kind: "server", name: "s" },
      ],
      publications: [{ definition: {}, name: "p" }],
    },
    publicationMembers: [member("t", { "postgresql:columns": ["id"] })],
    tables: [],
  };
  assert.ok(Result.isSuccess(decode(good)));
  const bad = (externals: unknown) => failurePath({ externals, tables: [] });
  assert.equal(
    bad({ publications: [{ definition: { x: 1 }, name: "p" }] }),
    "$database.externals.publications[0].definition",
  );
  assert.equal(
    bad({ publications: [{ comment: "c", definition: {}, name: "p" }] }),
    "$database.externals.publications[0].comment",
  );
  assert.equal(
    bad({ foreignData: [{ definition: {}, kind: "userMapping", role: "r", server: "s" }] }),
    "$database.externals.foreignData[0].kind",
  );
  assert.equal(
    bad({
      foreignData: [{ definition: {}, kind: "server", name: "s", options: [] }],
    }),
    "$database.externals.foreignData[0].options",
  );
  assert.equal(
    bad({ foreignData: [{ comment: "c", definition: {}, kind: "server", name: "s" }] }),
    "$database.externals.foreignData[0].comment",
  );
  assert.equal(
    failurePath({ publicationMembers: [{ definition: {}, table: { name: "t" } }], tables: [] }),
    "$database.publicationMembers[0].publication",
  );
  assert.equal(
    failurePath({ publicationMembers: [{ ...member("t"), extra: 1 }], tables: [] }),
    "$database.publicationMembers[0].extra",
  );
});

test("validateDatabase reports duplicate externals and members", () => {
  const codes = (database: DatabaseSchema) =>
    validateDatabase(database, "after").map(({ code, message }) => [code, message]);
  assert.deepEqual(
    codes(
      model({
        externals: {
          foreignData: [
            { definition: {}, kind: "server", name: "s" },
            { definition: {}, kind: "server", name: "s" },
            { definition: {}, kind: "foreignDataWrapper", name: "s" },
          ],
          publications: [
            { definition: {}, name: "p" },
            { definition: {}, name: "p" },
          ],
        },
      }),
    ),
    [
      ["DuplicateExternal", "Duplicate publication p"],
      ["DuplicateExternal", "Duplicate server s"],
    ],
  );
  assert.deepEqual(
    codes(
      model({
        externals: {
          foreignData: [
            { definition: {}, kind: "server", name: "s" },
            { definition: {}, kind: "foreignDataWrapper", name: "w" },
          ],
          publications: [{ definition: {}, name: "p" }],
        },
        foreignData: [
          { definition: {}, kind: "server", name: "s" },
          { definition: {}, kind: "foreignDataWrapper", name: "w" },
        ],
        publications: [{ definition: {}, name: "p" }],
      }),
    ),
    [
      ["DuplicatePublication", "Publication p is both managed and external"],
      ["DuplicateServer", "Server s is both managed and external"],
      ["DuplicateForeignDataWrapper", "Foreign data wrapper w is both managed and external"],
    ],
  );
  assert.deepEqual(codes(model({ publicationMembers: [member("t"), member("t")] })), [
    ["DuplicatePublication", "Duplicate member public.t of publication supabase_realtime"],
  ]);
  // The same table in two publications is two members.
  assert.deepEqual(
    codes(model({ publicationMembers: [member("t"), member("t", {}, "other")] })),
    [],
  );
});

test("diff pairs members by publication and table", () => {
  const messages = member("messages");
  assert.deepEqual(diff(model({}), model({ publicationMembers: [messages] })), [
    { _tag: "PublicationMemberAdded", member: messages },
  ]);
  assert.deepEqual(diff(model({ publicationMembers: [messages] }), model({})), [
    { _tag: "PublicationMemberRemoved", member: messages },
  ]);
  const filtered = member("messages", { "postgresql:where": "id > 0" });
  assert.deepEqual(
    diff(model({ publicationMembers: [messages] }), model({ publicationMembers: [filtered] })),
    [{ _tag: "PublicationMemberChanged", after: filtered, before: messages }],
  );
  assert.deepEqual(
    diff(model({ publicationMembers: [messages] }), model({ publicationMembers: [messages] })),
    [],
  );
  // The same table in another publication is another member.
  const other = member("messages", {}, "other");
  assert.deepEqual(
    diff(model({ publicationMembers: [messages] }), model({ publicationMembers: [other] })).map(
      (change) => change._tag,
    ),
    ["PublicationMemberRemoved", "PublicationMemberAdded"],
  );
  assert.equal(
    describeChange({ _tag: "PublicationMemberChanged", after: filtered, before: messages }),
    'PublicationMemberChanged {"publication":"supabase_realtime","table":{"name":"messages","schema":"public"}}',
  );
});

test("externals are ignored by diff", () => {
  const externals = {
    foreignData: [{ definition: {}, kind: "server" as const, name: "s" }],
    publications: [{ definition: {}, name: "p" }],
  };
  assert.deepEqual(diff(model({}), model({ externals })), []);
});

test("diff keeps a member across a table rename", () => {
  const oldTable = { columns: [], identity: { name: "t", schema: "public" } } as never;
  const newTable = { columns: [], identity: { name: "t2", schema: "public" } } as never;
  const renamed = { _tag: "TableRenamed", after: newTable, before: oldTable, changes: [] } as never;
  const before = model({ publicationMembers: [member("t")] });
  assert.deepEqual(
    diffPublicationMembers(before, model({ publicationMembers: [member("t2")] }), [renamed]),
    [],
  );
  const filtered = member("t2", { "postgresql:where": "id > 0" });
  assert.deepEqual(
    diffPublicationMembers(before, model({ publicationMembers: [filtered] }), [renamed]),
    [{ _tag: "PublicationMemberChanged", after: filtered, before: member("t2") }],
  );
  assert.deepEqual(diffPublicationMembers(before, model({}), [renamed]), [
    { _tag: "PublicationMemberRemoved", member: member("t2") },
  ]);
});

test("members become procedures, and down reverses them before the renames", () => {
  const messages = member("messages");
  const filtered = member("messages", { "postgresql:where": "id > 0" });
  assert.deepEqual(plan(model({}), model({ publicationMembers: [messages] })).procedures, [
    { _tag: "CreatePublicationMember", member: messages },
  ]);
  assert.deepEqual(plan(model({ publicationMembers: [messages] }), model({})).procedures, [
    { _tag: "DropPublicationMember", member: messages },
  ]);
  const altered = plan(
    model({ publicationMembers: [messages] }),
    model({ publicationMembers: [filtered] }),
  );
  assert.deepEqual(altered.procedures, [
    { _tag: "AlterPublicationMember", after: filtered, before: messages },
  ]);
  const reverse = (migration: DatabaseMigration) => {
    const reverted = planDownMigration(migration);
    assert.ok(typeof reverted !== "string");
    return reverted.procedures;
  };
  assert.deepEqual(reverse(altered), [
    { _tag: "AlterPublicationMember", after: messages, before: filtered },
  ]);
  assert.deepEqual(reverse(plan(model({}), model({ publicationMembers: [messages] }))), [
    { _tag: "DropPublicationMember", member: messages },
  ]);
  assert.deepEqual(reverse(plan(model({ publicationMembers: [messages] }), model({}))), [
    { _tag: "CreatePublicationMember", member: messages },
  ]);
  // A member added in the same migration as its table's rename is dropped from the old name.
  const oldTable = { columns: [], identity: { name: "t", schema: "public" } } as never;
  const newTable = { columns: [], identity: { name: "t2", schema: "public" } } as never;
  const up = {
    procedures: [
      { _tag: "RenameTable", after: newTable, before: oldTable, changes: [] },
      { _tag: "CreatePublicationMember", member: member("t2") },
    ],
  } as never;
  assert.deepEqual(
    reverse(up).filter((step) => step._tag.endsWith("PublicationMember")),
    [{ _tag: "DropPublicationMember", member: member("t") }],
  );
});

test("the lists name the new externals and the members", () => {
  const externals = {
    foreignData: [
      { definition: {}, kind: "foreignDataWrapper" as const, name: "w" },
      { definition: {}, kind: "server" as const, name: "s" },
    ],
    publications: [{ definition: {}, name: "p" }],
  };
  assert.deepEqual(
    externalObjects(model({ externals })).map(({ identity, label }) => [label, identity]),
    [
      ["External foreign data wrapper w", { name: "w" }],
      ["External server s", { name: "s" }],
      ["External publication p", { name: "p" }],
    ],
  );
  assert.deepEqual(
    publicationMemberObjects(
      [
        model({ publicationMembers: [member("a")] }),
        model({ publicationMembers: [member("a"), member("b")] }),
      ],
      [member("c")],
    ).map((item) => item.table.name),
    ["a", "b", "c"],
  );
});

test("changedExternals lists publications, wrappers and servers after the other kinds", () => {
  const publication = (name: string) => ({ definition: {}, name });
  const wrapper = (name: string) => ({ definition: {}, kind: "foreignDataWrapper" as const, name });
  const server = (name: string) => ({ definition: {}, kind: "server" as const, name });
  const before = {
    foreignData: [wrapper("old"), server("kept")],
    publications: [publication("p")],
  };
  const after = {
    foreignData: [server("kept"), server("s"), wrapper("w"), wrapper("old")],
    publications: [publication("p"), publication("q")],
  };
  assert.deepEqual(
    changedExternals(before, after).map((item) => [item.kind, item.change, item.key]),
    [
      ["publication", "new", "q"],
      ["foreignDataWrapper", "new", "w"],
      ["server", "new", "s"],
    ],
  );
  // A wrapper and a server of one name are two externals.
  assert.deepEqual(
    changedExternals(
      { foreignData: [wrapper("x")] },
      { foreignData: [wrapper("x"), server("x")] },
    ).map((item) => item.kind),
    ["server"],
  );
});
