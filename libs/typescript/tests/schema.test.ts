import assert from "node:assert/strict";
import { test } from "node:test";

import { createTypeScriptBrandIdentity, typeScriptApplicationContract } from "@uncutsql/typescript";

import { mappedSchema } from "./mapped-schema.fixture.ts";

test("brand identity encodes each qualified component and keeps explicit keys separate", () => {
  const column = { key: "c", table: { catalog: "a.b", name: "accounts" } };
  const identity = createTypeScriptBrandIdentity({ column, kind: "column" });
  assert.equal(identity, '["column",null,"a.b",null,"accounts","c"]');

  const differentIdentities = [
    createTypeScriptBrandIdentity({
      column: { ...column, table: { catalog: "a", name: "accounts", schema: "b" } },
      kind: "column",
    }),
    createTypeScriptBrandIdentity({
      column: { ...column, table: { ...column.table, schema: "" } },
      kind: "column",
    }),
    createTypeScriptBrandIdentity({
      column,
      kind: "column",
      namespace: "",
    }),
    createTypeScriptBrandIdentity({
      column: { key: 'c","d', table: { ...column.table, name: "accounts.d" } },
      kind: "column",
    }),
    createTypeScriptBrandIdentity({ key: identity, kind: "explicit" }),
  ];
  assert.equal(new Set([identity, ...differentIdentities]).size, 1 + differentIdentities.length);
});

test("a standalone mapped schema identifies named values, SQL properties and omitted relations", () => {
  const [table, view] = mappedSchema.relations;
  const [accountId] = mappedSchema.namedTypes;
  assert.deepEqual(mappedSchema.contract, typeScriptApplicationContract);
  assert.equal(table.propertyName, "Accounts");
  assert.equal(table.columns[1].propertyName, "Parent.ID");
  assert.equal(table.columns[0].select.id, accountId.id);
  assert.equal(accountId.value.identity, '["column",null,"app.data","billing","accounts","id"]');
  assert.deepEqual(mappedSchema.diagnostics[0].subjects, [
    { identity: view.identity, kind: "relation" },
  ]);
  assert.equal(view.status, "unsupported");
});
