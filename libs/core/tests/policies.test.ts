// ADR 0061 Decision 2.1: row-level security policies in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  decodeDatabaseSchema,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  policyKey,
  policyObjects,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  validateDatabase,
} from "../src/index.ts";
import type { DatabasePolicy, DatabaseSchema, DatabaseTable } from "../src/index.ts";

const table = (name: string): DatabaseTable => ({
  columns: [],
  constraints: [],
  identity: { name, schema: "s" },
  name,
  options: {},
});
const tenant: DatabasePolicy = {
  definition: { command: "all", permissive: true, using: "tenant" },
  identity: { name: "tenant", schema: "s" },
  name: "tenant",
  target: { name: "t", schema: "s" },
};
const hidden: DatabasePolicy = { ...tenant, definition: { command: "select" }, name: "hidden" };
const model = (policies: DatabasePolicy[], tables = [table("t")]): DatabaseSchema => ({
  ...(policies.length ? { policies } : {}),
  tables,
});
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;

test("policies decode with strict fields, and absent equals empty", () => {
  for (const value of [model([tenant, hidden]), model([])]) {
    assert.deepEqual(
      Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))),
      value,
    );
  }
  for (const bad of [
    { policies: {}, tables: [] },
    { policies: [{ ...tenant, definition: "x" }], tables: [] },
    { policies: [{ ...tenant, roles: ["x"] }], tables: [] },
    { policies: [{ ...tenant, target: undefined }], tables: [] },
  ]) {
    assert.throws(() => Effect.runSync(decodeDatabaseSchema(bad)));
  }
});

test("policyKey and policyObjects key policies by target and name", () => {
  assert.notEqual(policyKey(tenant), policyKey({ ...tenant, target: { name: "u", schema: "s" } }));
  assert.deepEqual(policyObjects(model([tenant]), model([tenant, hidden])), [tenant, hidden]);
});

test("validateDatabase reports a repeated policy", () => {
  assert.deepEqual(validateDatabase(model([tenant, hidden]), "after"), []);
  const other = { ...tenant, target: { name: "u", schema: "s" } };
  assert.deepEqual(validateDatabase(model([tenant, other], [table("t"), table("u")]), "after"), []);
  const repeated = validateDatabase(model([tenant, { ...tenant, definition: {} }]), "after");
  assert.deepEqual(
    repeated.map((item) => [item.code, item.message]),
    [["DuplicatePolicy", 'policy "tenant" for table "s.t" already exists']],
  );
});

test("diff pairs policies by key and compares definitions", () => {
  assert.deepEqual(diff(model([]), model([tenant])), [{ _tag: "PolicyAdded", policy: tenant }]);
  assert.deepEqual(diff(model([tenant]), model([])), [{ _tag: "PolicyRemoved", policy: tenant }]);
  assert.deepEqual(diff(model([tenant, hidden]), model([hidden, tenant])), []);
  const changed = { ...tenant, definition: { command: "update" } };
  assert.deepEqual(diff(model([tenant]), model([changed])), [
    { _tag: "PolicyChanged", after: changed, before: tenant },
  ]);
});

test("procedures create, drop and alter policies, and down reverses them", () => {
  const changed = { ...tenant, definition: { command: "update" } };
  const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
    planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
  assert.deepEqual(plan(model([]), model([tenant])).procedures, [
    { _tag: "CreatePolicy", policy: tenant },
  ]);
  assert.deepEqual(plan(model([tenant]), model([changed])).procedures, [
    { _tag: "AlterPolicy", after: changed, before: tenant },
  ]);
  const created = planDown(plan(model([]), model([tenant])));
  assert.deepEqual(created, [{ _tag: "DropPolicy", policy: tenant }]);
  assert.deepEqual(planDown(plan(model([tenant]), model([]))), [
    { _tag: "CreatePolicy", policy: tenant },
  ]);
  assert.deepEqual(planDown(plan(model([tenant]), model([changed]))), [
    { _tag: "AlterPolicy", after: tenant, before: changed },
  ]);
});

const planDown = (up: ReturnType<typeof planDatabaseMigration>) => {
  const down = planDownMigration(up);
  assert.ok(typeof down !== "string");
  return down.procedures.filter((step) => step._tag.endsWith("Policy"));
};

test("policies follow a table rename decided in the migration", () => {
  const rename = (definition: DatabasePolicy["definition"], tables: DatabaseSchema) => {
    const before: DatabaseSchema = { ...model([tenant]), tables: [table("t")] };
    const after: DatabaseSchema = {
      ...tables,
      policies: [
        {
          ...tenant,
          definition,
          target: { name: "members", schema: "s" },
        },
      ],
    };
    const pending = Effect.runSync(prepareMigrationDecisions(before, after));
    const decisions = pending.decisions.map((item) => ({
      ...item,
      resolution: { action: "rename", target: "members" },
    }));
    return Effect.runSync(
      resolveMigrationDecisions(before, after, { ...pending, decisions }),
    ).diff.changes.map((item) => item._tag);
  };
  const renamed: DatabaseSchema = { tables: [table("members")] };
  assert.deepEqual(rename(tenant.definition, renamed), ["TableRenamed"]);
  assert.deepEqual(rename({ command: "update" }, renamed), ["TableRenamed", "PolicyChanged"]);
});
