import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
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
  DatabaseMigration,
  DatabaseSchema,
  DatabaseTable,
  DownDecision,
  MigrationDecision,
  TypeChangeSupport,
} from "../src/index.ts";

const identity = (name: string) => ({ catalog: "db", name, schema: "app" });
const table = (name: string, columns: Record<string, string>): DatabaseTable => ({
  columns: Object.entries(columns).map(([key, dataType]) => ({
    constraints: [],
    dataType,
    key,
    name: key,
  })),
  constraints: [],
  identity: identity(name),
  name,
  options: {},
});
const schema = (...tables: DatabaseTable[]): DatabaseSchema => ({ tables });

// `int` to `text` is lossless; the reverse can both fail and lose.
const support: TypeChangeSupport = {
  classify: ({ after, before }) =>
    before.column.dataType === after.column.dataType
      ? undefined
      : after.column.dataType === "int"
        ? "both"
        : "lossless",
  conversionKind: () => "explicit",
  displayTypes: ({ after, before }) => ({
    source: String(before.column.dataType),
    target: String(after.column.dataType),
  }),
  validateFallback: (_, literal) => (typeof literal === "number" ? undefined : "not a number"),
};

type Resolution = MigrationDecision["resolution"];
/** Up's reviewed document, answering each question with `answer`. */
const reviewed = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  answer: (question: MigrationDecision) => Resolution,
) => {
  const document = Effect.runSync(prepareMigrationDecisions(before, after, support));
  return {
    ...document,
    decisions: document.decisions.map((item) => ({ ...item, resolution: answer(item) })),
  };
};
const migrate = () => ({ action: "migrate" }) as const;
const prepare = (before: DatabaseSchema, after: DatabaseSchema, up: unknown) =>
  Effect.runSync(prepareDownDecisions(before, after, up, support));
const down = (before: DatabaseSchema, after: DatabaseSchema, up: unknown) => {
  const { diff } = Effect.runSync(resolveMigrationDecisions(before, after, up, support));
  return planDownMigration(planDatabaseMigration(diff), {
    after,
    before,
    typeChange: support,
  }) as DatabaseMigration;
};
const check = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  up: unknown,
  decisions: readonly unknown[],
) =>
  Effect.runSync(
    Effect.result(
      resolveDownDecisions(before, after, up, { decisions, statements: [], version: 1 }, support),
    ),
  );
const accepted = (...args: Parameters<typeof check>) => {
  const result = check(...args);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
  return result.success;
};
const refused = (...args: Parameters<typeof check>) => {
  const result = check(...args);
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof MigrationDecisionError);
  return result.failure.message;
};

const splitBefore = schema(table("users", { full_name: "text", id: "int" }));
const splitAfter = schema(table("users", { first: "text", id: "int", last: "text" }));
const splitUp = reviewed(splitBefore, splitAfter, migrate);
const dropEntry = (column: string): DownDecision => ({
  column,
  id: JSON.stringify([tableKey(identity("users")), column]),
  resolution: { action: "drop_if_empty" },
  table: identity("users"),
});

test("a column split asks about the added columns and mirrors the removed one", () => {
  assert.deepEqual(prepare(splitBefore, splitAfter, splitUp), [
    dropEntry("first"),
    dropEntry("last"),
  ]);
  const plan = down(splitBefore, splitAfter, splitUp);
  assert.deepEqual(plan.down, {
    recreated: [{ column: "full_name", table: identity("users") }],
  });
  assert.deepEqual(plan.dropGuards, [
    { column: "first", table: identity("users") },
    { column: "last", table: identity("users") },
  ]);
  const [step] = plan.procedures;
  assert.ok(step?._tag === "AlterTable");
  assert.deepEqual(step.changes.map((change) => change._tag).toSorted(), [
    "ColumnAdded",
    "ColumnRemoved",
    "ColumnRemoved",
  ]);
});

test("a migrated table is re-created and the added table is asked about", () => {
  const before = schema(table("orders", { id: "int" }));
  const after = schema(table("purchases", { total: "text" }));
  const up = reviewed(before, after, migrate);
  assert.deepEqual(prepare(before, after, up), [
    {
      id: JSON.stringify([tableKey(identity("purchases")), null]),
      resolution: { action: "drop_if_empty" },
      table: identity("purchases"),
    },
  ]);
  const plan = down(before, after, up);
  assert.deepEqual(plan.down, { recreated: [{ table: identity("orders") }] });
  assert.deepEqual(plan.procedures.map((step) => step._tag).toSorted(), [
    "CreateTable",
    "DropTable",
  ]);
  // The candidates of down's removal are what down creates.
  assert.equal(
    accepted(before, after, up, [
      {
        id: JSON.stringify([tableKey(identity("purchases")), null]),
        resolution: { action: "rename", target: "orders" },
        table: identity("purchases"),
      },
    ]).length,
    1,
  );
});

const retypeBefore = schema(table("users", { age: "int" }));
const retypeAfter = schema(table("users", { age: "text" }));

test("a migrated retype is mirrored with migrate, whatever the inverted classification", () => {
  // `text` to `int` in up, so down's `int` to `text` is lossless and asks nothing.
  const up = reviewed(retypeAfter, retypeBefore, migrate);
  assert.deepEqual(prepare(retypeAfter, retypeBefore, up), []);
  assert.deepEqual(down(retypeAfter, retypeBefore, up).typeChanges, [
    { classification: "lossless", column: "age", migrate: true, table: identity("users") },
  ]);
});

// `int` stays in the parent: up is lossless and asks nothing, so answer through a hook that asks.
const bothWays: TypeChangeSupport = { ...support, classify: () => "both" };
const bothUp = (() => {
  const document = Effect.runSync(prepareMigrationDecisions(retypeBefore, retypeAfter, bothWays));
  return {
    ...document,
    decisions: document.decisions.map((item) => ({ ...item, resolution: migrate() })),
  };
})();

test("both questions of a migrated retype are pre-filled with migrate", () => {
  const entries = Effect.runSync(prepareDownDecisions(retypeBefore, retypeAfter, bothUp, bothWays));
  assert.deepEqual(
    entries.map((entry) => [entry.kind, entry.resolution.action]),
    [
      ["type_change_failure", "migrate"],
      ["type_change_loss", "migrate"],
    ],
  );
  assert.equal(JSON.parse(entries[0]!.id)[5], "text");
  assert.equal(JSON.parse(entries[0]!.id)[6], "int");
  const validate = (decisions: readonly unknown[]) =>
    Effect.runSync(
      Effect.result(
        resolveDownDecisions(
          retypeBefore,
          retypeAfter,
          bothUp,
          { decisions, version: 1 },
          bothWays,
        ),
      ),
    );
  // One `migrate` answers both.
  const one = validate([entries[1]]);
  assert.ok(Result.isSuccess(one));
  assert.equal(one.success.length, 2);
  const conflict = validate([
    { ...entries[0], resolution: { action: "accept_failure" } },
    entries[1],
  ]);
  assert.ok(Result.isFailure(conflict));
  assert.equal(
    conflict.failure.message,
    `Conflicting type-change decisions: ${entries[1]!.id} is migrate, which also answers ${entries[0]!.id}.`,
  );
});

const renamedBefore = schema(table("users", { id: "int", name: "text" }));
const renamedAfter = schema(table("people", { id: "int", nick: "text" }));
const renamedUp = (() => {
  const tables = reviewed(renamedBefore, renamedAfter, () => ({
    action: "rename",
    target: "people",
  }));
  return {
    ...tables,
    decisions: [
      ...tables.decisions,
      {
        column: "name",
        id: JSON.stringify([tableKey(identity("users")), tableKey(identity("people")), "name"]),
        resolution: { action: "migrate" },
        table: identity("users"),
      },
    ],
  };
})();
const nick: DownDecision = {
  column: "nick",
  id: JSON.stringify([tableKey(identity("people")), tableKey(identity("users")), "nick"]),
  resolution: { action: "drop_if_empty" },
  table: identity("people"),
};

test("a renamed table swaps the identities in down's ids", () => {
  assert.deepEqual(prepare(renamedBefore, renamedAfter, renamedUp), [nick]);
  assert.deepEqual(down(renamedBefore, renamedAfter, renamedUp).down, {
    recreated: [{ column: "name", table: identity("users") }],
  });
});

test("down's line accepts an edited answer and absent entries", () => {
  const edited = { ...nick, resolution: { action: "drop" } };
  assert.deepEqual(accepted(renamedBefore, renamedAfter, renamedUp, [edited]), [edited]);
  assert.deepEqual(accepted(renamedBefore, renamedAfter, renamedUp, []), []);
});

test("down's line refuses ids, identities and answers that are not its own", () => {
  const refusal = (...decisions: unknown[]) =>
    refused(renamedBefore, renamedAfter, renamedUp, decisions);
  const listed = `Down's decision ids are: ${nick.id} (column db.app.people.nick).`;
  const renames = "Down's ids follow up's renames: table db.app.users to people.";
  assert.equal(
    refusal({ ...nick, id: undefined }),
    `Each down decision needs an id. ${listed} ${renames}`,
  );
  assert.equal(
    refusal({ ...nick, id: "typo" }),
    `Unknown down decision: typo. ${listed} ${renames}`,
  );
  assert.equal(refusal(nick, nick), `Duplicate down decision: ${nick.id}`);
  for (const changed of [
    { table: identity("users") },
    { column: "id" },
    { kind: "type_change_loss" },
  ]) {
    assert.equal(refusal({ ...nick, ...changed }), `Decision identity changed: ${nick.id}`);
  }
  for (const resolution of [
    { action: "accept_loss" },
    { action: "pending" },
    { action: "rename", target: "missing" },
  ]) {
    assert.ok(refusal({ ...nick, resolution }).startsWith(`${nick.id}: `));
  }
  // Without a rename in up, nothing is said about renames.
  assert.doesNotMatch(
    refused(splitBefore, splitAfter, splitUp, [{ id: "typo" }]),
    /follow up's renames/,
  );
});

test("a label up added is asked about without a default and keeps its swapped enum", () => {
  const mood = (...values: string[]): DatabaseSchema => ({
    enums: [{ identity: identity("mood"), name: "mood", values }],
    tables: [],
  });
  const before = mood("sad", "ok");
  const after = mood("sad", "happy", "glad");
  const up = reviewed(before, after, () => ({ action: "rename", target: "glad" }));
  assert.deepEqual(prepare(before, after, up), []);
  const id = JSON.stringify([
    "enum",
    tableKey(identity("mood")),
    tableKey(identity("mood")),
    "happy",
  ]);
  const entry = { enum: identity("mood"), id, resolution: { action: "migrate" }, value: "happy" };
  assert.deepEqual(accepted(before, after, up, [entry]), [entry]);
  assert.match(
    refused(before, after, up, [{ ...entry, resolution: { action: "drop_if_empty" } }]),
    /Invalid resolution/,
  );
  // The renamed label is neither a question nor a candidate.
  assert.match(
    refused(before, after, up, [{ ...entry, resolution: { action: "rename", target: "ok" } }]),
    /Invalid resolution/,
  );
  assert.deepEqual(down(before, after, up).down, { recreated: [] });
});

test("a label removed with migrate is listed as re-created", () => {
  const mood = (...values: string[]): DatabaseSchema => ({
    enums: [{ identity: identity("mood"), name: "mood", values }],
    tables: [],
  });
  const before = mood("sad", "ok");
  const after = mood("sad");
  const plan = down(before, after, reviewed(before, after, migrate));
  assert.deepEqual(plan.down, { recreated: [{ enum: identity("mood"), value: "ok" }] });
  assert.equal(plan.procedures[0]?._tag, "AlterEnum");
});

test("removals and type changes answered otherwise keep down unavailable", () => {
  const dropped = reviewed(splitBefore, splitAfter, () => ({ action: "drop" }));
  assert.equal(
    down(splitBefore, splitAfter, dropped) as unknown,
    "The up migration removed column users.full_name.",
  );
  const lossy = reviewed(retypeAfter, retypeBefore, (question) =>
    "kind" in question && question.kind === "type_change_loss"
      ? { action: "guard" }
      : { action: "accept_failure" },
  );
  assert.equal(
    down(retypeAfter, retypeBefore, lossy) as unknown,
    "The up migration changed the type of users.age.",
  );
});
