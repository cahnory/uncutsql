import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  mergeMigrationDecisions,
  MigrationDecisionError,
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  tableKey,
  validateTypeChangeFallback,
} from "../src/index.ts";
import type {
  DatabaseSchema,
  MigrationDecisions,
  TypeChangeDecision,
  TypeChangeSupport,
} from "../src/index.ts";

const model = (type: string, keys = ["value"], name = "items", max = 10): DatabaseSchema => ({
  tables: [
    {
      columns: keys.map((key) => ({
        constraints: [],
        dataType: type,
        key,
        name: key.toUpperCase(),
      })),
      constraints: [],
      identity: { catalog: "db", name, schema: "app" },
      name,
      options: { max },
    },
  ],
});

const hook: TypeChangeSupport = {
  classify: ({ after }) => {
    switch (after.column.dataType) {
      case "lossless":
      case "may_lose":
      case "may_fail":
      case "both":
        return after.column.dataType;
      default:
        return undefined;
    }
  },
  conversionKind: () => "explicit",
  displayTypes: ({ after, before }) => ({
    source: `[${String(before.column.dataType)}]`,
    target: `[${String(after.column.dataType)}]`,
  }),
  validateFallback: ({ after }, literal) =>
    typeof literal === "number" && literal <= Number(after.table.options.max)
      ? undefined
      : "The literal exceeds the target limit or is not a number.",
};
const before = model("source");
const identity = before.tables[0]!.identity;
const prepare = (after: DatabaseSchema) =>
  Effect.runSync(prepareMigrationDecisions(before, after, hook));
const merge = (fresh: MigrationDecisions, previous: unknown) =>
  Effect.runSync(mergeMigrationDecisions(fresh, previous, hook));
const resolve = (after: DatabaseSchema, document: unknown) =>
  Effect.runSync(resolveMigrationDecisions(before, after, document, hook));
const failure = (after: DatabaseSchema, document?: unknown) => {
  const result = Effect.runSync(
    Effect.result(resolveMigrationDecisions(before, after, document, hook)),
  );
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof MigrationDecisionError);
  return result.failure;
};
const isTypeChange = (item: MigrationDecisions["decisions"][number]): item is TypeChangeDecision =>
  "kind" in item;
const failureQuestion = (column: string, target: string) =>
  `How should the migration handle values that cannot convert when changing ${column} from [source] to [${target}]?`;
const lossQuestion = (column: string, target: string) =>
  `How should the migration handle values that would lose information when converting ${column} from [source] to [${target}]?`;

test("classifications issue only their required questions in failure then loss order", () => {
  const cases = [
    ["lossless", []],
    ["unclassified", []],
    ["may_lose", ["type_change_loss"]],
    ["may_fail", ["type_change_failure"]],
    ["both", ["type_change_failure", "type_change_loss"]],
  ] as const;
  for (const [type, kinds] of cases) {
    const table = tableKey(identity);
    assert.deepEqual(
      prepare(model(type)).decisions,
      kinds.map((kind) => ({
        column: "value",
        id: JSON.stringify([kind, table, table, "value", "value", "[source]", `[${type}]`]),
        kind,
        question:
          kind === "type_change_failure"
            ? failureQuestion("db.app.items.VALUE", type)
            : lossQuestion("db.app.items.VALUE", type),
        resolution: { action: "pending" },
        table: identity,
      })),
    );
  }
});

test("all four answers survive decision file and migration comment JSON round trips", () => {
  const after = model("both");
  const pending = prepare(after);
  const choices = [
    { failure: { action: "accept_failure" }, loss: "accept_loss" },
    { failure: { fallback: { literal: 7 } }, loss: "guard" },
  ] as const;
  for (const { failure, loss } of choices) {
    const document = {
      ...pending,
      decisions: pending.decisions.filter(isTypeChange).map((question) => ({
        ...question,
        resolution: question.kind === "type_change_loss" ? { action: loss } : failure,
      })),
    };
    const resolved = resolve(after, document);
    assert.deepEqual(resolved.decisions, document);
    assert.deepEqual(resolved.diff.typeChanges, [
      { classification: "both", column: "VALUE", failure, loss, table: identity },
    ]);
    const migration = planDatabaseMigration(resolved.diff);
    assert.deepEqual(migration.typeChanges, resolved.diff.typeChanges);
    assert.match(String(planDownMigration(migration)), /changed the type/);
    const decisionFile = JSON.stringify({
      $schema: "./decisions.schema.json",
      ...resolved.decisions,
    });
    const prefix = "-- uncutsql-decisions: ";
    const migrationLine = prefix + JSON.stringify(resolved.decisions);
    for (const json of [decisionFile, migrationLine.slice(prefix.length)]) {
      assert.deepEqual(resolve(after, JSON.parse(json)), resolved);
    }
  }
});

test("fallbacks go through the dialect and merge resets a carried fallback that no longer fits", () => {
  const after = model("may_fail");
  const pending = prepare(after);
  const [question] = pending.decisions.filter(isTypeChange);
  assert.ok(question);
  const reason = "The literal exceeds the target limit or is not a number.";
  assert.equal(validateTypeChangeFallback(pending, question, 7, hook), undefined);
  assert.equal(validateTypeChangeFallback(pending, question, "7", hook), reason);
  const document = (literal: number) => ({
    ...pending,
    decisions: [{ ...question, resolution: { fallback: { literal } } }],
  });
  assert.ok(failure(after, document(11)).message.includes(`'${reason}'`));
  assert.deepEqual(merge(pending, document(7)), document(7));
  const fresh = prepare(model("may_fail", ["value"], "items", 5));
  assert.deepEqual(merge(fresh, document(7)), fresh);
});

test("merge carries an answer only to the same conversion", () => {
  const answer = (document: MigrationDecisions) => ({
    ...document,
    decisions: document.decisions
      .filter(isTypeChange)
      .map((question) => ({ ...question, resolution: { action: "accept_loss" as const } })),
  });
  const previous = answer(prepare(model("may_lose")));
  assert.deepEqual(merge(prepare(model("may_lose")), previous), previous);
  // Another target type is another conversion: accepting one loss does not accept the other.
  const retargeted = model("may_lose");
  const fresh = prepare({
    tables: [
      {
        ...retargeted.tables[0]!,
        columns: [{ ...retargeted.tables[0]!.columns[0]!, dataType: "both" }],
      },
    ],
  });
  const merged = merge(fresh, previous);
  assert.deepEqual(merged, fresh);
  assert.ok(merged.decisions.every(({ resolution }) => resolution.action === "pending"));
});

test("crossed answers, extra keys and non-JSON literals are refused", () => {
  for (const [type, resolutions] of [
    [
      "may_lose",
      [
        { action: "accept_failure" },
        { fallback: { literal: 7 } },
        { action: "guard", extra: true },
      ],
    ],
    [
      "may_fail",
      [
        { action: "guard" },
        { action: "accept_loss" },
        { action: "accept_failure", extra: true },
        { fallback: { extra: true, literal: 7 } },
        { extra: true, fallback: { literal: 7 } },
        { fallback: { literal: Infinity } },
        { fallback: {} },
      ],
    ],
  ] as const) {
    const after = model(type);
    const pending = prepare(after);
    for (const resolution of resolutions) {
      const error = failure(after, {
        ...pending,
        decisions: [{ ...pending.decisions[0], resolution }],
      });
      assert.match(error.message, /Invalid resolution/);
      assert.deepEqual(error.pending, pending);
    }
  }
});

test("missing and pending answers return the pending document", () => {
  const after = model("may_lose");
  const pending = prepare(after);
  for (const document of [undefined, pending, { ...pending, decisions: [] }]) {
    assert.deepEqual(failure(after, document).pending, pending);
  }
});

test("column rename adds questions on merge and changing its target withdraws them", () => {
  const after = model("both", ["next", "other"]);
  const fresh = prepare(after);
  assert.equal(fresh.decisions.length, 1);
  const choose = (target: string) => ({
    ...fresh.decisions[0],
    resolution: { action: "rename", target },
  });
  const document = { ...fresh, decisions: [choose("next")] };
  const error = failure(after, document);
  assert.match(error.message, /--merge-decisions/);
  const merged = merge(fresh, document);
  assert.deepEqual(merged, error.pending);
  const [first, second] = merged.decisions.filter(isTypeChange);
  assert.ok(first && second);
  const table = tableKey(identity);
  assert.equal(
    first.id,
    JSON.stringify(["type_change_failure", table, table, "value", "next", "[source]", "[both]"]),
  );
  assert.equal(first.question, failureQuestion("db.app.items.NEXT", "both"));
  const answered = [
    { ...first, resolution: { fallback: { literal: 7 } } },
    { ...second, resolution: { action: "guard" } },
  ];
  assert.deepEqual(
    resolve(after, { ...merged, decisions: [choose("next"), ...answered] }).diff.typeChanges,
    [
      {
        classification: "both",
        column: "VALUE",
        failure: { fallback: { literal: 7 } },
        loss: "guard",
        table: identity,
      },
    ],
  );
  const changed = merge(fresh, { ...merged, decisions: [choose("other"), ...answered] });
  const [newFailure, newLoss] = changed.decisions.filter(isTypeChange);
  assert.ok(newFailure && newLoss);
  assert.equal(newFailure.question, failureQuestion("db.app.items.OTHER", "both"));
  assert.deepEqual(newFailure.resolution, { action: "pending" });
  assert.deepEqual(newLoss.resolution, { action: "pending" });
  assert.ok(changed.decisions.every((item) => item.id !== first.id && item.id !== second.id));
});

test("table rename adds questions for retyped columns and changing the answer withdraws them", () => {
  const after = model("may_fail", ["value"], "renamed");
  const fresh = prepare(after);
  assert.equal(fresh.decisions.length, 1);
  const root = fresh.decisions[0];
  const rename = { ...root, resolution: { action: "rename", target: "renamed" } };
  const document = { ...fresh, decisions: [rename] };
  assert.match(failure(after, document).message, /--merge-decisions/);
  const merged = merge(fresh, document);
  const [question] = merged.decisions.filter(isTypeChange);
  assert.ok(question);
  assert.equal(question.question, failureQuestion("db.app.renamed.VALUE", "may_fail"));
  assert.deepEqual(question.table, identity);
  const answered = { ...question, resolution: { fallback: { literal: 7 } } };
  const resolved = resolve(after, { ...merged, decisions: [rename, answered] });
  assert.deepEqual(resolved.diff.typeChanges, [
    {
      classification: "may_fail",
      column: "VALUE",
      failure: { fallback: { literal: 7 } },
      table: identity,
    },
  ]);
  const drop = { ...root, resolution: { action: "drop" } };
  assert.deepEqual(merge(fresh, { ...merged, decisions: [drop, answered] }).decisions, [drop]);
});

test("the column rename inside a table rename has its own follow-up question", () => {
  const after = model("may_lose", ["next"], "renamed");
  const fresh = prepare(after);
  const table = { ...fresh.decisions[0], resolution: { action: "rename", target: "renamed" } };
  const columns = merge(fresh, { ...fresh, decisions: [table] });
  assert.equal(columns.decisions.length, 2);
  const column = { ...columns.decisions[1], resolution: { action: "rename", target: "next" } };
  const document = { ...columns, decisions: [table, column] };
  assert.match(failure(after, document).message, /--merge-decisions/);
  const merged = merge(fresh, document);
  const [question] = merged.decisions.filter(isTypeChange);
  assert.ok(question);
  assert.equal(question.question, lossQuestion("db.app.renamed.NEXT", "may_lose"));
  const answered = { ...question, resolution: { action: "accept_loss" } };
  const resolved = resolve(after, { ...merged, decisions: [table, column, answered] });
  assert.deepEqual(resolved.diff.typeChanges, [
    { classification: "may_lose", column: "VALUE", loss: "accept_loss", table: identity },
  ]);
});

test("hook-free conversions, drops and same-type renames carry no type changes", () => {
  const after = model("both");
  assert.deepEqual(Effect.runSync(prepareMigrationDecisions(before, after)).decisions, []);
  assert.equal(
    Effect.runSync(resolveMigrationDecisions(before, after)).diff.typeChanges,
    undefined,
  );
  for (const [target, resolution] of [
    [model("both", ["next"]), { action: "drop" }],
    [model("source", ["next"]), { action: "rename", target: "next" }],
  ] as const) {
    const pending = prepare(target);
    const document = { ...pending, decisions: [{ ...pending.decisions[0], resolution }] };
    assert.equal(resolve(target, document).diff.typeChanges, undefined);
  }
});

const migrate = { action: "migrate" } as const;
const migratedAnswer = {
  classification: "both",
  column: "VALUE",
  migrate: true,
  table: identity,
};

test("one migrate answers both type-change questions of a column", () => {
  const after = model("both");
  const pending = prepare(after);
  const [first, second] = pending.decisions.filter(isTypeChange);
  assert.ok(first && second);
  const complete = {
    ...pending,
    decisions: [first, second].map((item) => ({ ...item, resolution: migrate })),
  };
  for (const [answered, other] of [
    [first, second],
    [second, first],
  ] as const) {
    const chosen = { ...answered, resolution: migrate };
    for (const decisions of [[chosen], [chosen, other], [other, chosen], complete.decisions]) {
      const document = { ...pending, decisions };
      const resolved = resolve(after, document);
      assert.equal(resolved.decisions.decisions.length, 2);
      assert.ok(resolved.decisions.decisions.every((item) => item.resolution.action === "migrate"));
      assert.deepEqual(resolved.diff.typeChanges, [migratedAnswer]);
      assert.deepEqual(planDatabaseMigration(resolved.diff).typeChanges, [migratedAnswer]);
      assert.deepEqual(merge(pending, document), complete);
    }
    const conflict = {
      ...other,
      resolution:
        other.kind === "type_change_loss" ? { action: "guard" } : { action: "accept_failure" },
    };
    for (const decisions of [
      [chosen, conflict],
      [conflict, chosen],
    ]) {
      const document = { ...pending, decisions };
      const { message } = failure(after, document);
      assert.ok(message.includes(first.id) && message.includes(second.id), message);
      assert.throws(() => merge(pending, document), /Conflicting type-change decisions/);
    }
  }
});

test("one migrate answers both questions added by a column rename", () => {
  const after = model("both", ["next"]);
  const fresh = prepare(after);
  const rename = { ...fresh.decisions[0], resolution: { action: "rename", target: "next" } };
  const merged = merge(fresh, { ...fresh, decisions: [rename] });
  const [first] = merged.decisions.filter(isTypeChange);
  assert.ok(first);
  const document = { ...merged, decisions: [rename, { ...first, resolution: migrate }] };
  const resolved = resolve(after, document);
  assert.deepEqual(resolved.diff.typeChanges, [migratedAnswer]);
  assert.deepEqual(merge(fresh, document), resolved.decisions);
});
