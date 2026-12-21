// ADR 0073 Decision 13.6: security labels, in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { diffSecurityLabels } from "../src/diff.ts";
import {
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  securityLabelObjects,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseSchema, DatabaseSecurityLabel } from "../src/index.ts";

const table: DatabaseSecurityLabel = {
  label: "classified",
  provider: "sepgsql",
  target: { identity: { name: "t", schema: "public" }, kind: "table" },
};
const otherProvider: DatabaseSecurityLabel = { ...table, label: "public", provider: "other" };
const domain: DatabaseSecurityLabel = {
  label: "domain-label",
  target: { identity: { name: "d", schema: "public" }, kind: "domain" },
};
const type: DatabaseSecurityLabel = {
  label: "type-label",
  provider: "sepgsql",
  target: { identity: { name: "ty", schema: "public" }, kind: "type" },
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

test("diff pairs security labels by target and provider", () => {
  assert.deepEqual(diff(model({}), model({ securityLabels: [table] })), [
    { _tag: "SecurityLabelAdded", securityLabel: table },
  ]);
  assert.deepEqual(diff(model({ securityLabels: [table] }), model({})), [
    { _tag: "SecurityLabelRemoved", securityLabel: table },
  ]);
  // Two providers on one target are two labels.
  assert.deepEqual(
    diff(model({ securityLabels: [table, otherProvider] }), model({ securityLabels: [table] })),
    [{ _tag: "SecurityLabelRemoved", securityLabel: otherProvider }],
  );
  // A change of provider is a removal and an addition, removals first.
  const withoutProvider = { label: "classified", target: table.target };
  assert.deepEqual(
    diff(model({ securityLabels: [table] }), model({ securityLabels: [withoutProvider] })),
    [
      { _tag: "SecurityLabelRemoved", securityLabel: table },
      { _tag: "SecurityLabelAdded", securityLabel: withoutProvider },
    ],
  );
  const changed = { ...table, label: "secret" };
  assert.deepEqual(diff(model({ securityLabels: [table] }), model({ securityLabels: [changed] })), [
    { _tag: "SecurityLabelChanged", after: changed, before: table },
  ]);
  assert.deepEqual(
    diff(model({ securityLabels: [table] }), model({ securityLabels: [table] })),
    [],
  );
});

test("diff pairs labels of domain and type targets like any other target", () => {
  assert.deepEqual(diff(model({}), model({ securityLabels: [domain, type] })), [
    { _tag: "SecurityLabelAdded", securityLabel: domain },
    { _tag: "SecurityLabelAdded", securityLabel: type },
  ]);
  const changed = { ...type, label: "other" };
  assert.deepEqual(diff(model({ securityLabels: [type] }), model({ securityLabels: [changed] })), [
    { _tag: "SecurityLabelChanged", after: changed, before: type },
  ]);
});

test("security labels plan SetSecurityLabel procedures, and down writes the before label", () => {
  assert.deepEqual(plan(model({}), model({ securityLabels: [table] })).procedures, [
    { _tag: "SetSecurityLabel", after: "classified", provider: "sepgsql", target: table.target },
  ]);
  assert.deepEqual(plan(model({ securityLabels: [table] }), model({})).procedures, [
    { _tag: "SetSecurityLabel", before: "classified", provider: "sepgsql", target: table.target },
  ]);
  const changed = { ...table, label: "secret" };
  assert.deepEqual(
    plan(model({ securityLabels: [table] }), model({ securityLabels: [changed] })).procedures,
    [
      {
        _tag: "SetSecurityLabel",
        after: "secret",
        before: "classified",
        provider: "sepgsql",
        target: table.target,
      },
    ],
  );

  // A label without a provider has no `provider` field.
  const bare = { label: "classified", target: table.target };
  assert.deepEqual(plan(model({}), model({ securityLabels: [bare] })).procedures, [
    { _tag: "SetSecurityLabel", after: "classified", target: table.target },
  ]);

  assert.deepEqual(down(model({}), model({ securityLabels: [table] })), [
    { _tag: "SetSecurityLabel", before: "classified", provider: "sepgsql", target: table.target },
  ]);
  assert.deepEqual(down(model({ securityLabels: [table] }), model({})), [
    { _tag: "SetSecurityLabel", after: "classified", provider: "sepgsql", target: table.target },
  ]);
  assert.deepEqual(down(model({ securityLabels: [table] }), model({ securityLabels: [changed] })), [
    {
      _tag: "SetSecurityLabel",
      after: "classified",
      before: "secret",
      provider: "sepgsql",
      target: table.target,
    },
  ]);
});

test("security labels are validated and listed without duplicate checks", () => {
  // No duplicate code exists for labels: `diff` pairs them by key, and validation reports nothing.
  assert.deepEqual(validateDatabase(model({ securityLabels: [table, domain, type] }), "after"), []);
  assert.deepEqual(
    securityLabelObjects([model({ securityLabels: [domain, type, table] })]).map(
      ({ description, provider }) => [description, provider ?? null],
    ),
    [
      ["domain public.d", null],
      ["type public.ty", "sepgsql"],
      ["table public.t", "sepgsql"],
    ],
  );
  assert.deepEqual(
    securityLabelObjects(
      [model({ securityLabels: [table] })],
      [{ provider: "sepgsql", target: table.target }],
    ),
    securityLabelObjects([model({ securityLabels: [table] })]),
  );
});

test("diff pairs labels across the renames of the changes", () => {
  const oldTable = { columns: [], identity: { name: "t", schema: "public" } } as never;
  const newTable = { columns: [], identity: { name: "t2", schema: "public" } } as never;
  const renamed = { _tag: "TableRenamed", after: newTable, before: oldTable, changes: [] } as never;
  const moved: DatabaseSecurityLabel = {
    ...table,
    target: { identity: { name: "t2", schema: "public" }, kind: "table" },
  };
  const empty = model({});
  const before = model({ securityLabels: [table] });
  // (a) A removed label of a renamed table carries the after table.
  assert.deepEqual(diffSecurityLabels(before, empty, [renamed]), [
    { _tag: "SecurityLabelRemoved", securityLabel: moved },
  ]);
  // (c) A changed label of a renamed table is one change with the after target.
  const changed = { ...moved, label: "secret" };
  assert.deepEqual(diffSecurityLabels(before, model({ securityLabels: [changed] }), [renamed]), [
    { _tag: "SecurityLabelChanged", after: changed, before: moved },
  ]);
  // An unchanged label across the rename is no change.
  assert.deepEqual(diffSecurityLabels(before, model({ securityLabels: [moved] }), [renamed]), []);
});

test("diff pairs column labels across a column rename", () => {
  const column = (name: string): DatabaseSecurityLabel => ({
    label: "l",
    target: { column: name, kind: "column", table: { name: "t", schema: "public" } },
  });
  const withIdentity = {
    _tag: "TableChanged",
    after: { identity: { name: "t", schema: "public" } },
    before: { identity: { name: "t", schema: "public" } },
    changes: [{ _tag: "ColumnRenamed", after: { key: "b" }, before: { key: "a" } }],
  } as never;
  assert.deepEqual(
    diffSecurityLabels(
      model({ securityLabels: [column("a")] }),
      model({ securityLabels: [column("b")] }),
      [withIdentity],
    ),
    [],
  );
});
