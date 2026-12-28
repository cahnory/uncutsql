// ADR 0061 Decision 2.1: event triggers in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  decodeDatabaseSchema,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseEventTrigger, DatabaseSchema } from "../src/index.ts";

const audit: DatabaseEventTrigger = {
  definition: { event: "ddl_command_end", function: "audit" },
  name: "audit",
};
const guard: DatabaseEventTrigger = { definition: { event: "sql_drop" }, name: "guard" };
const model = (...eventTriggers: DatabaseEventTrigger[]): DatabaseSchema => ({
  ...(eventTriggers.length ? { eventTriggers } : {}),
  tables: [],
});
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;

test("event triggers decode with strict fields, and absent equals empty", () => {
  for (const value of [model(audit, guard), model()]) {
    assert.deepEqual(
      Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))),
      value,
    );
  }
  for (const bad of [
    { eventTriggers: {}, tables: [] },
    { eventTriggers: [{ definition: {} }], tables: [] },
    { eventTriggers: [{ definition: {}, name: "a", owner: "x" }], tables: [] },
  ]) {
    assert.throws(() => Effect.runSync(decodeDatabaseSchema(bad)));
  }
});

test("diff pairs event triggers by name and compares definitions", () => {
  assert.deepEqual(diff(model(), model(audit)), [
    { _tag: "EventTriggerAdded", eventTrigger: audit },
  ]);
  assert.deepEqual(diff(model(audit), model()), [
    { _tag: "EventTriggerRemoved", eventTrigger: audit },
  ]);
  assert.deepEqual(diff(model(audit, guard), model(guard, audit)), []);
  const changed = { ...audit, definition: { event: "ddl_command_start" } };
  assert.deepEqual(diff(model(audit), model(changed)), [
    { _tag: "EventTriggerChanged", after: changed, before: audit },
  ]);
});

test("validateDatabase reports a repeated event trigger name", () => {
  assert.deepEqual(validateDatabase(model(audit, guard), "after"), []);
  assert.deepEqual(
    validateDatabase(model(audit, { ...guard, name: "audit" }), "after").map((item) => item.code),
    ["DuplicateEventTrigger"],
  );
});

test("migration procedures create, drop and alter event triggers, and down reverses them", () => {
  const changed = { ...audit, definition: { event: "ddl_command_start" } };
  const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
    planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
  assert.deepEqual(plan(model(), model(audit)).procedures, [
    { _tag: "CreateEventTrigger", eventTrigger: audit },
  ]);
  assert.deepEqual(plan(model(audit), model(changed)).procedures, [
    { _tag: "AlterEventTrigger", after: changed, before: audit },
  ]);
  const down = planDownMigration(plan(model(), model(audit)));
  assert.ok(typeof down !== "string");
  assert.deepEqual(down.procedures, [{ _tag: "DropEventTrigger", eventTrigger: audit }]);
});
