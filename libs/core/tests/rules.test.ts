// ADR 0061 Decision 2.1: rules in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  decodeDatabaseSchema,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  ruleKey,
  ruleObjects,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseRule, DatabaseSchema, DatabaseTable } from "../src/index.ts";

const table = (name: string): DatabaseTable => ({
  columns: [],
  constraints: [],
  identity: { name, schema: "s" },
  name,
  options: {},
});
const audit: DatabaseRule = {
  definition: { event: "insert", instead: false },
  identity: { name: "audit", schema: "s" },
  name: "audit",
  target: { name: "t", schema: "s" },
};
const guard: DatabaseRule = { ...audit, definition: { event: "delete" }, name: "guard" };
const model = (rules: DatabaseRule[], tables = [table("t")]): DatabaseSchema => ({
  ...(rules.length ? { rules } : {}),
  tables,
});
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;

test("rules decode with strict fields, and absent equals empty", () => {
  for (const value of [model([audit, guard]), model([])]) {
    assert.deepEqual(
      Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))),
      value,
    );
  }
  for (const bad of [
    { rules: {}, tables: [] },
    { rules: [{ ...audit, definition: "x" }], tables: [] },
    { rules: [{ ...audit, owner: "x" }], tables: [] },
    { rules: [{ ...audit, target: undefined }], tables: [] },
  ]) {
    assert.throws(() => Effect.runSync(decodeDatabaseSchema(bad)));
  }
});

test("ruleKey and ruleObjects key rules by target and name", () => {
  assert.notEqual(ruleKey(audit), ruleKey({ ...audit, target: { name: "u", schema: "s" } }));
  assert.deepEqual(ruleObjects(model([audit]), model([audit, guard])), [audit, guard]);
});

test("validateDatabase reports a repeated rule", () => {
  assert.deepEqual(validateDatabase(model([audit, guard]), "after"), []);
  const other = { ...audit, target: { name: "u", schema: "s" } };
  assert.deepEqual(validateDatabase(model([audit, other], [table("t"), table("u")]), "after"), []);
  const repeated = validateDatabase(model([audit, { ...audit, definition: {} }]), "after");
  assert.deepEqual(
    repeated.map((item) => [item.code, item.message]),
    [["DuplicateRule", 'rule "audit" for relation "s.t" already exists']],
  );
});

test("diff pairs rules by key and compares definitions", () => {
  assert.deepEqual(diff(model([]), model([audit])), [{ _tag: "RuleAdded", rule: audit }]);
  assert.deepEqual(diff(model([audit]), model([])), [{ _tag: "RuleRemoved", rule: audit }]);
  assert.deepEqual(diff(model([audit, guard]), model([guard, audit])), []);
  const changed = { ...audit, definition: { event: "update" } };
  assert.deepEqual(diff(model([audit]), model([changed])), [
    { _tag: "RuleChanged", after: changed, before: audit },
  ]);
});

test("procedures create, drop and replace rules, and down reverses them", () => {
  const changed = { ...audit, definition: { event: "update" } };
  const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
    planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
  assert.deepEqual(plan(model([]), model([audit])).procedures, [
    { _tag: "CreateRule", rule: audit },
  ]);
  assert.deepEqual(plan(model([audit]), model([changed])).procedures, [
    { _tag: "ReplaceRule", after: changed, before: audit },
  ]);
  const created = planDown(plan(model([]), model([audit])));
  assert.deepEqual(created, [{ _tag: "DropRule", rule: audit }]);
  assert.deepEqual(planDown(plan(model([audit]), model([]))), [
    { _tag: "CreateRule", rule: audit },
  ]);
  assert.deepEqual(planDown(plan(model([audit]), model([changed]))), [
    { _tag: "ReplaceRule", after: audit, before: changed },
  ]);
});

const planDown = (up: ReturnType<typeof planDatabaseMigration>) => {
  const down = planDownMigration(up);
  assert.ok(typeof down !== "string");
  return down.procedures.filter((step) => step._tag.endsWith("Rule"));
};

test("rules follow a table rename decided in the migration", () => {
  const rename = (definition: DatabaseRule["definition"], tables: DatabaseSchema) => {
    const before: DatabaseSchema = { ...model([audit]), tables: [table("t")] };
    const after: DatabaseSchema = {
      ...tables,
      rules: [
        {
          ...audit,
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
  assert.deepEqual(rename(audit.definition, renamed), ["TableRenamed"]);
  assert.deepEqual(rename({ event: "update" }, renamed), ["TableRenamed", "RuleChanged"]);
});
