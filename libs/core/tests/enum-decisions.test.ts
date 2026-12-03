import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  mergeMigrationDecisions,
  MigrationDecisionError,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "../src/index.ts";
import type {
  DatabaseEnum,
  DatabaseSchema,
  MigrationDecision,
  MigrationDecisions,
} from "../src/index.ts";

const type = (name: string, values: readonly string[], schema = "public"): DatabaseEnum => ({
  identity: { name, schema },
  name,
  values,
});
const namespaces = ["public", "other"].map((name) => ({ identity: { name }, name, options: {} }));
const model = (...enums: DatabaseEnum[]): DatabaseSchema => ({ enums, namespaces, tables: [] });
const prepare = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(prepareMigrationDecisions(before, after));
const resolve = (before: DatabaseSchema, after: DatabaseSchema, document?: unknown) =>
  Effect.runSync(resolveMigrationDecisions(before, after, document)).diff.changes;
const refusal = (before: DatabaseSchema, after: DatabaseSchema, document?: unknown) => {
  const result = Effect.runSync(Effect.result(resolveMigrationDecisions(before, after, document)));
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof MigrationDecisionError);
  return result.failure;
};
const drop = { action: "drop" } as const;
const rename = (target: string) => ({ action: "rename" as const, target });
const answer = (
  document: MigrationDecisions,
  choose: (decision: MigrationDecision) => MigrationDecision["resolution"],
) => ({
  ...document,
  decisions: document.decisions.map((item) => ({ ...item, resolution: choose(item) })),
});
const merge = (fresh: MigrationDecisions, previous: unknown) =>
  Effect.runSync(mergeMigrationDecisions(fresh, previous));

test("asks about a removed enum only when its namespace has added enums", () => {
  const before = model(type("status", ["a"]));
  const after = model(type("state", ["a"]), type("kind", ["a"]), type("far", ["a"], "other"));
  const [question, ...rest] = prepare(before, after).decisions;
  assert.deepEqual(rest, []);
  assert.deepEqual(question, {
    candidates: ["state", "kind"],
    enum: { name: "status", schema: "public" },
    id: question!.id,
    question: "Drop type public.status, or rename it to an added type?",
    resolution: { action: "pending" },
  });
  refusal(before, after);
  for (const target of [model(), model(type("far", ["a"], "other"))]) {
    assert.deepEqual(prepare(before, target).decisions, []);
    assert.ok(resolve(before, target).some((change) => change._tag === "EnumRemoved"));
  }
});

test("asks about a removed label only when its enum has added labels", () => {
  const before = model(type("status", ["a", "b"]));
  const after = model(type("status", ["c"]));
  assert.deepEqual(
    prepare(before, after).decisions.map(({ id: _, ...item }) => item),
    ["a", "b"].map((value) => ({
      candidates: ["c"],
      enum: { name: "status", schema: "public" },
      question: `Rename value '${value}' of public.status to an added value?`,
      resolution: { action: "pending" },
      value,
    })),
  );
  for (const values of [["a"], ["b", "a"], ["a", "b", "c"]]) {
    assert.deepEqual(prepare(before, model(type("status", values))).decisions, []);
  }
});

test("a value rename resolves to EnumChanged.values and a drop stays a removal", () => {
  const before = model(type("status", ["a", "b"]));
  const after = model(type("status", ["c"]));
  const pending = prepare(before, after);
  const renamed = answer(pending, (item) =>
    "enum" in item && item.value === "b" ? rename("c") : drop,
  );
  assert.deepEqual(resolve(before, after, renamed), [
    {
      _tag: "EnumChanged",
      after: after.enums![0],
      before: before.enums![0],
      values: [{ after: "c", before: "b" }],
    },
  ]);
  assert.deepEqual(
    resolve(
      before,
      after,
      answer(pending, () => drop),
    ),
    [{ _tag: "EnumChanged", after: after.enums![0], before: before.enums![0], values: [] }],
  );
  assert.match(
    refusal(
      before,
      after,
      answer(pending, () => rename("c")),
    ).message,
    /Multiple source values map to c/,
  );
  assert.match(
    refusal(
      before,
      after,
      answer(pending, () => ({ action: "drop_if_empty" })),
    ).message,
    /Invalid resolution/,
  );
});

test("a dropped type stays a removal and an addition", () => {
  const before = model(type("status", ["a"]));
  const after = model(type("state", ["a"]));
  const document = answer(prepare(before, after), () => drop);
  assert.deepEqual(
    resolve(before, after, document).map((change) => change._tag),
    ["EnumRemoved", "EnumAdded"],
  );
});

test("a type rename resolves to EnumRenamed after its nested value questions are merged", () => {
  const before = model(type("status", ["a", "b"]));
  const after = model(type("state", ["a", "c"]), type("kind", ["x"]));
  const fresh = prepare(before, after);
  const chosen = answer(fresh, () => rename("state"));
  const error = refusal(before, after, chosen);
  assert.equal(
    error.message,
    "Enum rename requires value decisions. Run --merge-decisions to review them.",
  );
  const expanded = merge(fresh, chosen);
  assert.equal(expanded.decisions.length, 2);
  const nested = expanded.decisions[1]!;
  assert.ok("enum" in nested);
  assert.deepEqual(
    [nested.enum.name, nested.value, nested.candidates, nested.resolution.action],
    ["status", "b", ["c"], "pending"],
  );
  const complete = {
    ...expanded,
    decisions: [expanded.decisions[0]!, { ...nested, resolution: rename("c") }],
  };
  assert.deepEqual(merge(fresh, complete), complete);
  const changes = resolve(before, after, complete);
  assert.deepEqual(changes, [
    {
      _tag: "EnumRenamed",
      after: after.enums![0],
      before: before.enums![0],
      values: [{ after: "c", before: "b" }],
    },
    { _tag: "EnumAdded", enum: after.enums![1] },
  ]);
  assert.equal(planDatabaseMigration({ changes }).procedures[0]!._tag, "RenameEnum");

  // Another pairing discards the value answers of the earlier one.
  const repaired = merge(fresh, {
    ...complete,
    decisions: [{ ...complete.decisions[0]!, resolution: rename("kind") }, complete.decisions[1]!],
  });
  assert.deepEqual(
    repaired.decisions.slice(1).map((item) => item.resolution.action),
    ["pending", "pending"],
  );
  assert.ok(repaired.decisions.every((item) => item.id !== nested.id));
});

test("a renamed enum without added labels needs no value decisions", () => {
  const before = model(type("status", ["a"]));
  const after = model(type("state", ["a"]));
  const changes = resolve(
    before,
    after,
    answer(prepare(before, after), () => rename("state")),
  );
  assert.deepEqual(changes, [
    { _tag: "EnumRenamed", after: after.enums![0], before: before.enums![0], values: [] },
  ]);
});

test("two removed enums cannot take one name", () => {
  const before = model(type("a", []), type("b", []));
  const after = model(type("c", []));
  const document = answer(prepare(before, after), () => rename("c"));
  assert.match(refusal(before, after, document).message, /Multiple source enums map to c/);
});

test("decision files without enum entries are unchanged", () => {
  const table = {
    columns: [],
    constraints: [],
    identity: { name: "t", schema: "public" },
    name: "t",
    options: {},
  };
  const before: DatabaseSchema = { namespaces, tables: [table] };
  const after: DatabaseSchema = { namespaces, tables: [] };
  const stored = {
    after,
    before,
    decisions: [
      {
        candidates: [],
        id: JSON.stringify([JSON.stringify([null, "public", "t"]), null]),
        question: 'Drop table [null,"public","t"] and its data?',
        resolution: drop,
        table: table.identity,
      },
    ],
    version: 1,
  };
  assert.deepEqual(
    Effect.runSync(resolveMigrationDecisions(before, after, stored)).decisions,
    stored,
  );
});

test("refuses unknown decision shapes", () => {
  const before = model(type("status", ["a"]));
  const after = model(type("state", ["a"]));
  const pending = prepare(before, after);
  const question = pending.decisions[0]!;
  assert.ok("enum" in question);
  const { enum: identity, ...rest } = question;
  for (const shape of [
    { ...rest, table: identity },
    { ...question, table: identity },
    { ...question, column: "a" },
    { ...question, value: "a" },
    { ...question, enum: { name: "other" } },
    rest,
  ]) {
    assert.match(
      refusal(before, after, { ...pending, decisions: [{ ...shape, resolution: drop }] }).message,
      /Decision identity changed/,
    );
  }
});
