// ADR 0077, Decisions recorded at SQV-07 A, B, C and F: core's data question, with a fake hook.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  mergeMigrationDecisions,
  planDatabaseMigration,
  planDownMigration,
  prepareDownDecisions,
  prepareMigrationDecisions,
  resolveDownDecisions,
  resolveMigrationDecisions,
} from "../src/index.ts";
import type {
  DatabaseMigration,
  DatabaseSchema,
  DatabaseTable,
  DatabaseVirtualTable,
  MigrationDecision,
  TableMigrationDecision,
  TypeChangeSupport,
  VirtualTableAnswer,
} from "../src/index.ts";

const identity = (name: string) => ({ name, schema: "main" });
const virtual = (name: string, argument = "body", module = "fts5"): DatabaseVirtualTable => ({
  definition: { arguments: [argument] },
  identity: identity(name),
  module,
  name,
});
const table = (name: string, columns: readonly string[] = ["id"]): DatabaseTable => ({
  columns: columns.map((key) => ({ constraints: [], dataType: "int", key, name: key })),
  constraints: [],
  identity: identity(name),
  name,
  options: {},
});
const model = (
  virtualTables: readonly DatabaseVirtualTable[],
  tables: readonly DatabaseTable[] = [],
): DatabaseSchema => ({ tables, virtualTables });

const all: readonly VirtualTableAnswer[] = ["copy", "drop", "drop_if_empty", "migrate", "rebuild"];

interface Fake {
  readonly answers?: (
    before: DatabaseVirtualTable,
    after?: DatabaseVirtualTable,
  ) => readonly VirtualTableAnswer[];
  /** Names recreated when the tables of the two schemas differ. */
  readonly external?: readonly string[];
  readonly renames?: boolean;
}
const support = ({
  answers = () => all,
  external = [],
  renames = true,
}: Fake = {}): TypeChangeSupport => ({
  classify: () => undefined,
  conversionKind: () => "explicit",
  displayTypes: () => ({ source: "", target: "" }),
  validateFallback: () => undefined,
  virtualTables: {
    answers,
    recreated: (before, after) =>
      JSON.stringify(before.tables) === JSON.stringify(after.tables) ? [] : external.map(identity),
    renames: () => renames,
  },
});

type Resolution = MigrationDecision["resolution"];
const questions = (before: DatabaseSchema, after: DatabaseSchema, hook = support()) =>
  Effect.runSync(prepareMigrationDecisions(before, after, hook))
    .decisions as readonly TableMigrationDecision[];
const answered = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  resolution: Resolution,
  hook = support(),
) => {
  const document = Effect.runSync(prepareMigrationDecisions(before, after, hook));
  return { ...document, decisions: document.decisions.map((item) => ({ ...item, resolution })) };
};
const resolve = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  supplied: unknown,
  hook = support(),
) => Effect.runSync(Effect.result(resolveMigrationDecisions(before, after, supplied, hook)));
const resolved = (...args: Parameters<typeof resolve>) => {
  const result = resolve(...args);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
  return result.success.diff;
};
const down = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  up: unknown,
  hook = support(),
): DatabaseMigration | string =>
  planDownMigration(planDatabaseMigration(resolved(before, after, up, hook)), {
    after,
    before,
    typeChange: hook,
  });
const planned = (...args: Parameters<typeof down>) => {
  const plan = down(...args);
  assert.ok(typeof plan !== "string", String(plan));
  return plan;
};
const defaults = (before: DatabaseSchema, after: DatabaseSchema, up: unknown, hook = support()) =>
  Effect.runSync(prepareDownDecisions(before, after, up, hook)).map((entry) => entry.resolution);

const docs = model([virtual("docs")]);
const changed = model([virtual("docs", "title")]);
const empty = model([]);

test("each listed answer is accepted and gives its change, guard or migrated subject", () => {
  const [question] = questions(docs, changed);
  assert.deepEqual(question?.answers, all);
  assert.deepEqual(question.candidates, []);
  assert.match(question.question, /^Recreate virtual table .*docs/);
  for (const action of all) {
    const diff = resolved(docs, changed, answered(docs, changed, { action }));
    const [change] = diff.changes;
    assert.equal(change?._tag, "VirtualTableChanged");
    assert.equal(
      "rows" in change ? change.rows : undefined,
      action === "copy" || action === "rebuild" ? action : undefined,
    );
    const subject = [{ table: identity("docs") }];
    assert.deepEqual(diff.dropGuards, action === "drop_if_empty" ? subject : undefined);
    assert.deepEqual(diff.migrations, action === "migrate" ? subject : undefined);
  }
});

test("an answer that is not listed is refused", () => {
  const hook = support({ answers: () => ["drop"] });
  const supplied = answered(docs, changed, { action: "copy" }, hook);
  const result = resolve(docs, changed, supplied, hook);
  assert.ok(Result.isFailure(result));
  assert.match(result.failure.message, /Invalid resolution/);
});

test("an ordinary table question refuses copy and rebuild", () => {
  const before = model([], [table("t")]);
  const [question] = questions(before, empty);
  assert.equal(question?.answers, undefined);
  for (const action of ["copy", "rebuild"] as const) {
    const result = resolve(before, empty, answered(before, empty, { action }));
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, /Invalid resolution/);
  }
});

test("an empty list asks nothing, unless there is a rename to choose", () => {
  const hook = support({ answers: () => [] });
  assert.deepEqual(questions(docs, changed, hook), []);
  assert.deepEqual(questions(docs, empty, hook), []);
  const plan = planned(docs, empty, undefined, hook);
  assert.deepEqual(
    plan.procedures.map((step) => step._tag),
    ["CreateVirtualTable"],
  );
  assert.equal(plan.dropGuards, undefined);
  const [question] = questions(docs, model([virtual("notes")]), hook);
  assert.deepEqual(question?.answers, ["drop"]);
  assert.deepEqual(question.candidates, ["notes"]);
});

test("rename candidates need an equal module and definition, and a module that renames", () => {
  const after = model([virtual("same"), virtual("other", "title"), virtual("four", "body", "f4")]);
  assert.deepEqual(questions(docs, after)[0]?.candidates, ["same"]);
  assert.deepEqual(questions(docs, after, support({ renames: false }))[0]?.candidates, []);
  const notes = model([virtual("notes")]);
  const up = answered(docs, notes, { action: "rename", target: "notes" });
  assert.deepEqual(resolved(docs, notes, up).changes, [
    { _tag: "VirtualTableRenamed", after: virtual("notes"), before: virtual("docs") },
  ]);
  assert.deepEqual(planned(docs, notes, up).procedures, [
    { _tag: "RenameVirtualTable", after: virtual("docs"), before: virtual("notes") },
  ]);
  assert.deepEqual(defaults(docs, notes, up), []);
});

test("a recreated table gets a question without a change of its own", () => {
  const hook = support({ answers: () => ["drop", "rebuild"], external: ["docs"] });
  const before = model([virtual("docs")], [table("t", ["id", "old"])]);
  const after = model([virtual("docs")], [table("t")]);
  const asked = questions(before, after, hook);
  assert.deepEqual(
    asked.map((item) => [item.column, item.table.name]),
    [
      ["old", "t"],
      [undefined, "docs"],
    ],
  );
  const up = answered(before, after, { action: "drop" }, hook);
  assert.equal(resolved(before, after, up, hook).changes.at(-1)?._tag, "VirtualTableChanged");
  const fresh = Effect.runSync(prepareMigrationDecisions(before, after, hook));
  const merged = Effect.runSync(mergeMigrationDecisions(fresh, up, hook));
  assert.deepEqual(merged.decisions, up.decisions);
});

test("down guards an added table when drop_if_empty is offered", () => {
  const plan = planned(empty, docs, undefined);
  assert.deepEqual(plan.dropGuards, [{ table: identity("docs") }]);
  assert.deepEqual(defaults(empty, docs, undefined), [{ action: "drop_if_empty" }]);
  const external = support({ answers: () => ["drop"] });
  assert.equal(planned(empty, docs, undefined, external).dropGuards, undefined);
  assert.deepEqual(defaults(empty, docs, undefined, external), [{ action: "drop" }]);
});

test("down is unavailable after drop or drop_if_empty, and mirrors migrate", () => {
  for (const action of ["drop", "drop_if_empty"] as const) {
    assert.equal(
      down(docs, empty, answered(docs, empty, { action })),
      "The up migration removed virtual table docs.",
    );
    assert.equal(
      down(docs, changed, answered(docs, changed, { action })),
      "The up migration recreated virtual table docs without its data.",
    );
  }
  const up = answered(docs, changed, { action: "migrate" });
  const plan = planned(docs, changed, up);
  assert.deepEqual(plan.down, { recreated: [{ table: identity("docs") }] });
  assert.deepEqual(plan.dropGuards, [{ table: identity("docs") }]);
  assert.deepEqual(defaults(docs, changed, up), [{ action: "drop_if_empty" }]);
});

test("down reverses copy and rebuild only when offered the other way", () => {
  for (const action of ["copy", "rebuild"] as const) {
    const up = answered(docs, changed, { action });
    const plan = planned(docs, changed, up);
    assert.deepEqual(plan.procedures, [
      {
        _tag: "ReplaceVirtualTable",
        after: virtual("docs"),
        before: virtual("docs", "title"),
        rows: action,
      },
    ]);
    assert.equal(plan.dropGuards, undefined);
    assert.deepEqual(defaults(docs, changed, up), [{ action }]);
    const oneWay = support({
      answers: (before) => (before.definition["arguments"]?.toString() === "body" ? all : ["drop"]),
    });
    assert.match(
      String(down(docs, changed, answered(docs, changed, { action }, oneWay), oneWay)),
      /recreated virtual table docs, whose rows down cannot/,
    );
  }
});

test("down recreates a table that only its own direction requires", () => {
  // Up adds a column to the source: only dropping it again recreates the table.
  const before = model([virtual("docs")], [table("t")]);
  const after = model([virtual("docs")], [table("t", ["id", "new"])]);
  const hook: TypeChangeSupport = {
    ...support({ answers: () => ["drop", "rebuild"] }),
    virtualTables: {
      answers: () => ["drop", "rebuild"],
      recreated: (from, to) =>
        from.tables[0]!.columns.length > to.tables[0]!.columns.length ? [identity("docs")] : [],
      renames: () => false,
    },
  };
  assert.deepEqual(questions(before, after, hook), []);
  assert.deepEqual(planned(before, after, undefined, hook).procedures.at(-1), {
    _tag: "ReplaceVirtualTable",
    after: virtual("docs"),
    before: virtual("docs"),
    rows: "rebuild",
  });
  assert.deepEqual(defaults(before, after, undefined, hook).at(-1), { action: "rebuild" });
  const entry = {
    id: questions(after, before, hook).at(-1)!.id,
    resolution: { action: "rebuild" },
    table: identity("docs"),
  };
  const accepted = Effect.runSync(
    resolveDownDecisions(
      before,
      after,
      undefined,
      { decisions: [entry], statements: [], version: 1 },
      hook,
    ),
  );
  assert.deepEqual(accepted, [entry]);
});
