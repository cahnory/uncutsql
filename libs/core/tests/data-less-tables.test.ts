// A table that holds data and becomes one that holds none is a removed table for the migration
// decisions (ADR 0073 Decision 9.6), and the down of the reverse guards the local table's drop.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  planDatabaseMigration,
  planDownMigration,
  prepareDownDecisions,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  tableKey,
} from "../src/index.ts";
import type {
  DatabaseSchema,
  DatabaseTable,
  MigrationDecision,
  TypeChangeSupport,
} from "../src/index.ts";

const identity = (name: string) => ({ catalog: "db", name, schema: "app" });
const table = (name: string, remote = false): DatabaseTable => ({
  columns: [{ constraints: [], dataType: "int", key: "a", name: "a" }],
  constraints: [],
  identity: identity(name),
  name,
  options: remote ? { remote: true } : {},
});
const schema = (...tables: DatabaseTable[]): DatabaseSchema => ({ tables });

// A table with the `remote` option stands for a foreign table.
const support: TypeChangeSupport = {
  classify: () => undefined,
  conversionKind: () => "explicit",
  displayTypes: () => ({ source: "", target: "" }),
  holdsNoData: (item) => item.options["remote"] === true,
  validateFallback: () => undefined,
};

const local = schema(table("t"));
const remote = schema(table("t", true));
const id = JSON.stringify([tableKey(identity("t")), undefined]);
const questions = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(prepareMigrationDecisions(before, after, support));
const answered = (before: DatabaseSchema, after: DatabaseSchema, action: string) => {
  const document = questions(before, after);
  return {
    ...document,
    decisions: document.decisions.map((item) => ({ ...item, resolution: { action } })),
  };
};
const resolve = (before: DatabaseSchema, after: DatabaseSchema, action: string) =>
  Effect.runSync(resolveMigrationDecisions(before, after, answered(before, after, action), support))
    .diff;

test("a table that becomes data-less asks to drop its data, with no candidate", () => {
  const [question, ...rest] = questions(local, remote).decisions;
  assert.equal(rest.length, 0);
  assert.ok(question && "table" in question);
  assert.equal(question.question, `Drop table ${tableKey(identity("t"))} and its data?`);
  assert.deepEqual(question.candidates, []);
  assert.deepEqual(question.resolution, { action: "pending" });
  assert.deepEqual(questions(remote, local).decisions, []);
});

test("drop_if_empty guards the local table and the diff drops and adds it", () => {
  const diff = resolve(local, remote, "drop_if_empty");
  assert.deepEqual(diff.dropGuards, [{ table: identity("t") }]);
  assert.deepEqual(
    diff.changes.map((change) => change._tag),
    ["TableRemoved", "TableAdded"],
  );
  const migrated = resolve(local, remote, "migrate");
  assert.deepEqual(migrated.migrations, [{ table: identity("t") }]);
  assert.equal(resolve(local, remote, "drop").dropGuards, undefined);
});

test("a removed local table and an added data-less table are no rename, nor the reverse", () => {
  const ask = (before: DatabaseSchema, after: DatabaseSchema): readonly MigrationDecision[] =>
    questions(before, after).decisions;
  const [drop] = ask(schema(table("old")), schema(table("nu", true)));
  assert.ok(drop && "candidates" in drop);
  assert.deepEqual(drop.candidates, []);
  assert.deepEqual(ask(schema(table("old", true)), schema(table("nu"))), []);
  const [rename] = ask(schema(table("old")), schema(table("nu")));
  assert.ok(rename && "candidates" in rename);
  assert.deepEqual(rename.candidates, ["nu"]);
});

test("the down of a data-less to local change guards the local table and pre-fills drop_if_empty", () => {
  const up = answered(remote, local, "drop");
  assert.deepEqual(up.decisions, []);
  const diff = Effect.runSync(resolveMigrationDecisions(remote, local, up, support)).diff;
  const plan = planDownMigration(planDatabaseMigration(diff), {
    after: local,
    before: remote,
    typeChange: support,
  });
  assert.ok(typeof plan !== "string");
  assert.deepEqual(plan.dropGuards, [{ table: identity("t") }]);
  assert.deepEqual(prepareDownDecisions(remote, local, up, support).pipe(Effect.runSync), [
    {
      id,
      resolution: { action: "drop_if_empty" },
      table: identity("t"),
    },
  ]);
});

test("the down of a local to data-less change answered drop is unavailable", () => {
  const diff = resolve(local, remote, "drop");
  assert.equal(
    planDownMigration(planDatabaseMigration(diff), {
      after: remote,
      before: local,
      typeChange: support,
    }),
    "The up migration removed table t.",
  );
});
