// ADR 0057 Decisions 6.2 and 6.3: a removed type or attribute is a question when something was
// added to rename it to; the answers pair the types and attributes the migration writes as renames,
// and a dropped attribute of a type a column holds raises the loss question.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  mergeMigrationDecisions,
  MigrationDecisionError,
  planDatabaseMigration,
  planDownMigration,
  prepareDownDecisions,
  prepareMigrationDecisions,
  resolveDownDecisions,
  resolveMigrationDecisions,
  tableKey,
} from "../src/index.ts";
import type {
  DatabaseSchema,
  DatabaseType,
  MigrationDecision,
  MigrationDecisions,
  TypeChange,
  TypeChangeSupport,
} from "../src/index.ts";

const namespaces = [{ identity: { name: "public" }, name: "public", options: {} }];
const type = (name: string, ...attributes: string[]): DatabaseType => ({
  definition: { attributes },
  identity: { name, schema: "public" },
  kind: "composite",
  name,
});
const holder = (typeName: string) => ({
  columns: [{ constraints: [], dataType: typeName, key: "at", name: "at" }],
  constraints: [],
  identity: { name: "shape", schema: "public" },
  name: "shape",
  options: {},
});
const model = (types: DatabaseType[], held?: string): DatabaseSchema => ({
  namespaces,
  tables: held === undefined ? [] : [holder(held)],
  types,
});
const attributesOf = (item: DatabaseType) => item.definition["attributes"] as readonly string[];

/** A dialect that knows composite attributes and classifies a dropped attribute as a loss. */
const support: TypeChangeSupport = {
  classify: (change: TypeChange) => {
    const kept = new Set(
      attributesOf(
        change.after.schema.types!.find(
          (item) => item.name === (change.typeRenames?.get(tableKey(item.identity))?.name ?? "pt"),
        ) ?? change.after.schema.types![0]!,
      ),
    );
    const was = change.before.schema.types!.find((item) => item.name === "pt");
    const renames = change.attributeRenames?.get(tableKey({ name: "pt", schema: "public" }));
    return was !== undefined &&
      attributesOf(was).some((name) => !kept.has(renames?.get(name) ?? name))
      ? "may_lose"
      : undefined;
  },
  conversionKind: () => "implicit",
  displayTypes: ({ before }) => ({ source: String(before.column.dataType), target: "t" }),
  typeAttributes: attributesOf,
  usesType: (column, item) => column.dataType === item.name,
  validateFallback: () => undefined,
};

const prepare = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(prepareMigrationDecisions(before, after, support));
const answer = (
  document: MigrationDecisions,
  choose: (decision: MigrationDecision) => MigrationDecision["resolution"],
): MigrationDecisions => ({
  ...document,
  decisions: document.decisions.map(
    (item) => ({ ...item, resolution: choose(item) }) as MigrationDecision,
  ),
});
const resolve = (before: DatabaseSchema, after: DatabaseSchema, document?: unknown) =>
  Effect.runSync(resolveMigrationDecisions(before, after, document, support));
const rename = (target: string) => ({ action: "rename" as const, target });

test("a removed attribute with an added one is a question with the added attributes as candidates", () => {
  const before = model([type("pt", "x", "label")]);
  const after = model([type("pt", "x", "name", "note")]);
  const { decisions } = prepare(before, after);
  assert.equal(decisions.length, 1);
  const [question] = decisions;
  assert.ok(question !== undefined && "type" in question);
  assert.equal(question.attribute, "label");
  assert.deepEqual(question.candidates, ["name", "note"]);
  assert.deepEqual(question.resolution, { action: "pending" });
  assert.deepEqual(question.type, { name: "pt", schema: "public" });
  assert.match(question.question, /Drop attribute "label" of type public\.pt, or rename it/);
  // Pending until answered; a drop and a rename both resolve.
  const refused = Effect.runSync(
    Effect.result(resolveMigrationDecisions(before, after, undefined, support)),
  );
  assert.ok(Result.isFailure(refused) && refused.failure instanceof MigrationDecisionError);
  const dropped = resolve(
    before,
    after,
    answer(prepare(before, after), () => ({ action: "drop" })),
  );
  const change = dropped.diff.changes.find((item) => item._tag === "TypeChanged");
  assert.ok(change && "attributeRenames" in change === false);
});

test("without an added attribute there is nothing to ask about the type", () => {
  assert.deepEqual(
    prepare(model([type("pt", "x", "label")]), model([type("pt", "x")])).decisions,
    [],
  );
});

test("a renamed attribute is carried into the type change", () => {
  const before = model([type("pt", "x", "label")]);
  const after = model([type("pt", "x", "name")]);
  const document = answer(prepare(before, after), () => rename("name"));
  const { diff } = resolve(before, after, document);
  const change = diff.changes.find((item) => item._tag === "TypeChanged");
  assert.ok(change?._tag === "TypeChanged");
  assert.deepEqual([...(change.attributeRenames ?? [])], [["label", "name"]]);
  const migration = planDatabaseMigration(diff);
  const step = migration.procedures.find((item) => item._tag === "AlterType");
  assert.ok(step?._tag === "AlterType");
  assert.deepEqual([...(step.attributeRenames ?? [])], [["label", "name"]]);
  // A target that is not a candidate, and two sources for one target, are refused.
  const bad = answer(prepare(before, after), () => rename("other"));
  assert.ok(
    Result.isFailure(
      Effect.runSync(Effect.result(resolveMigrationDecisions(before, after, bad, support))),
    ),
  );
});

test("a renamed attribute is not a loss for the column that holds the type", () => {
  const before = model([type("pt", "x", "label")], "pt");
  const after = model([type("pt", "x", "name")], "pt");
  const fresh = prepare(before, after);
  // Deferred until the attribute is answered, as enum renames defer their column questions.
  assert.deepEqual(
    fresh.decisions.map((item) => ("kind" in item ? item.kind : "type")),
    ["type"],
  );
  const merged = Effect.runSync(
    mergeMigrationDecisions(
      fresh,
      answer(fresh, () => rename("name")),
      support,
    ),
  );
  assert.equal(merged.decisions.length, 1);
  const { diff } = resolve(before, after, merged);
  assert.equal(diff.typeChanges, undefined);
});

test("dropping an attribute of a type a column uses raises the loss question", () => {
  const before = model([type("pt", "x", "label")], "pt");
  const after = model([type("pt", "x")], "pt");
  const fresh = prepare(before, after);
  assert.deepEqual(
    fresh.decisions.map((item) => ("kind" in item ? item.kind : "other")),
    ["type_change_loss"],
  );
  const [question] = fresh.decisions;
  assert.ok(question !== undefined && "kind" in question);
  assert.deepEqual(question.table, { name: "shape", schema: "public" });
  assert.equal(question.column, "at");
  // Generation is blocked until it is answered, then proceeds with the answer recorded.
  const blocked = Effect.runSync(
    Effect.result(resolveMigrationDecisions(before, after, undefined, support)),
  );
  assert.ok(Result.isFailure(blocked) && blocked.failure instanceof MigrationDecisionError);
  const { diff } = resolve(
    before,
    after,
    answer(fresh, () => ({ action: "accept_loss" })),
  );
  assert.deepEqual(
    diff.typeChanges?.map(({ classification, column, loss }) => ({ classification, column, loss })),
    [{ classification: "may_lose", column: "at", loss: "accept_loss" }],
  );
});

test("a type nothing holds converts nothing", () => {
  const before = model([type("pt", "x", "label")]);
  const after = model([type("pt", "x")]);
  assert.deepEqual(prepare(before, after).decisions, []);
});

test("a removed type with an added type of its kind is a question; its answer pairs the types", () => {
  const before = model([type("pt", "x", "y")]);
  const after = model([type("vec", "x", "y")]);
  const fresh = prepare(before, after);
  assert.equal(fresh.decisions.length, 1);
  const [question] = fresh.decisions;
  assert.ok(question !== undefined && "type" in question && question.attribute === undefined);
  assert.deepEqual(question.candidates, ["vec"]);
  assert.equal(question.question, "Drop type public.pt, or rename it to an added type?");
  assert.equal(question.id, JSON.stringify(["type", tableKey({ name: "pt", schema: "public" })]));
  const dropped = resolve(
    before,
    after,
    answer(fresh, () => ({ action: "drop" })),
  );
  assert.deepEqual(
    dropped.diff.changes.map((item) => item._tag),
    ["TypeRemoved", "TypeAdded"],
  );
  const renamed = resolve(
    before,
    after,
    answer(fresh, () => rename("vec")),
  );
  assert.deepEqual(
    renamed.diff.changes.map((item) => item._tag),
    ["TypeRenamed"],
  );
  assert.deepEqual(
    planDatabaseMigration(renamed.diff).procedures.map((item) => item._tag),
    ["RenameType"],
  );
});

test("a renamed type asks its attributes, and a column of it is not a conversion", () => {
  const before = model([type("pt", "x", "label")], "pt");
  const after = model([type("vec", "x", "name")], "vec");
  const root = prepare(before, after);
  assert.equal(root.decisions.length, 1);
  const named = answer(root, () => rename("vec"));
  const merged = Effect.runSync(mergeMigrationDecisions(root, named, support));
  const nested = merged.decisions.filter((item) => "type" in item && item.attribute !== undefined);
  assert.equal(nested.length, 1);
  const { diff } = resolve(
    before,
    after,
    answer(merged, (item) => ("attribute" in item ? rename("name") : rename("vec"))),
  );
  const change = diff.changes.find((item) => item._tag === "TypeRenamed");
  assert.ok(change?._tag === "TypeRenamed");
  assert.deepEqual([...(change.attributeRenames ?? [])], [["label", "name"]]);
});

test("down inverts the type and attribute renames", () => {
  const before = model([type("pt", "x", "label")]);
  const after = model([type("pt", "x", "name")]);
  const { diff } = resolve(
    before,
    after,
    answer(prepare(before, after), () => rename("name")),
  );
  const up = planDatabaseMigration(diff);
  const down = planDownMigration(up);
  assert.ok(typeof down !== "string");
  const step = down.procedures.find((item) => item._tag === "AlterType");
  assert.ok(step?._tag === "AlterType");
  assert.deepEqual([...(step.attributeRenames ?? [])], [["name", "label"]]);
  // Down asks nothing about an attribute that up renamed.
  assert.deepEqual(
    Effect.runSync(
      prepareDownDecisions(
        before,
        after,
        answer(prepare(before, after), () => rename("name")),
        support,
      ),
    ),
    [],
  );
  const supplied = { decisions: [], statements: [], version: 1 };
  assert.deepEqual(
    Effect.runSync(
      resolveDownDecisions(
        before,
        after,
        answer(prepare(before, after), () => rename("name")),
        supplied,
        support,
      ),
    ),
    [],
  );
});
