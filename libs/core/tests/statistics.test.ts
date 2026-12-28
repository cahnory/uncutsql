// ADR 0061 Decisions 2.1 and 14: extended statistics in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  commentObjects,
  decodeDatabaseSchema,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  statisticsKey,
  statisticsObjects,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseSchema, DatabaseStatistics, DatabaseTable } from "../src/index.ts";

const table = (name: string): DatabaseTable => ({
  columns: [],
  constraints: [],
  identity: { name, schema: "s" },
  name,
  options: {},
});
const stats: DatabaseStatistics = {
  definition: { kinds: ["dependencies"] },
  identity: { name: "st", schema: "s" },
  name: "st",
  target: { name: "t", schema: "s" },
};
const other: DatabaseStatistics = { ...stats, identity: { name: "u", schema: "s" }, name: "u" };
const model = (statistics: DatabaseStatistics[], tables = [table("t")]): DatabaseSchema => ({
  ...(statistics.length ? { statistics } : {}),
  tables,
});
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;

test("statistics decode with strict fields, and absent equals empty", () => {
  const commented = { ...stats, comment: "note" };
  for (const value of [model([stats, other]), model([]), model([commented])]) {
    assert.deepEqual(
      Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))),
      value,
    );
  }
  for (const bad of [
    { statistics: {}, tables: [] },
    { statistics: [{ ...stats, definition: "x" }], tables: [] },
    { statistics: [{ ...stats, kinds: ["x"] }], tables: [] },
    { statistics: [{ ...stats, comment: 1 }], tables: [] },
  ]) {
    assert.throws(() => Effect.runSync(decodeDatabaseSchema(bad)));
  }
});

test("statisticsKey and statisticsObjects key statistics by identity", () => {
  assert.notEqual(statisticsKey(stats), statisticsKey(other));
  assert.deepEqual(statisticsObjects(model([stats]), model([stats, other])), [stats, other]);
});

test("validateDatabase reports repeated statistics", () => {
  assert.deepEqual(validateDatabase(model([stats, other]), "after"), []);
  const repeated = validateDatabase(model([stats, { ...stats, definition: {} }]), "after");
  assert.deepEqual(
    repeated.map((item) => [item.code, item.message]),
    [["DuplicateStatistics", 'statistics "st" for table "s.t" already exists']],
  );
});

test("diff pairs statistics by identity and compares definitions", () => {
  assert.deepEqual(diff(model([]), model([stats])), [
    { _tag: "StatisticsAdded", statistics: stats },
  ]);
  assert.deepEqual(diff(model([stats]), model([])), [
    { _tag: "StatisticsRemoved", statistics: stats },
  ]);
  assert.deepEqual(diff(model([stats, other]), model([other, stats])), []);
  const changed = { ...stats, definition: { kinds: ["mcv"] } };
  assert.deepEqual(diff(model([stats]), model([changed])), [
    { _tag: "StatisticsChanged", after: changed, before: stats },
  ]);
  const moved = { ...stats, target: { name: "u", schema: "s" } };
  assert.deepEqual(
    diff(model([stats], [table("t"), table("u")]), model([moved], [table("t"), table("u")])),
    [
      { _tag: "StatisticsRemoved", statistics: stats },
      { _tag: "StatisticsAdded", statistics: moved },
    ],
  );
});

test("procedures create, drop and alter statistics, and down reverses them", () => {
  const changed = { ...stats, definition: { kinds: ["mcv"] } };
  const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
    planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
  const down = (up: ReturnType<typeof planDatabaseMigration>) => {
    const result = planDownMigration(up);
    assert.ok(typeof result !== "string");
    return result.procedures.filter((step) => step._tag.endsWith("Statistics"));
  };
  assert.deepEqual(plan(model([]), model([stats])).procedures, [
    { _tag: "CreateStatistics", statistics: stats },
  ]);
  assert.deepEqual(plan(model([stats]), model([changed])).procedures, [
    { _tag: "AlterStatistics", after: changed, before: stats },
  ]);
  assert.deepEqual(down(plan(model([]), model([stats]))), [
    { _tag: "DropStatistics", statistics: stats },
  ]);
  assert.deepEqual(down(plan(model([stats]), model([]))), [
    { _tag: "CreateStatistics", statistics: stats },
  ]);
  assert.deepEqual(down(plan(model([stats]), model([changed]))), [
    { _tag: "AlterStatistics", after: stats, before: changed },
  ]);
});

test("statistics follow a table rename decided in the migration", () => {
  const rename = (definition: DatabaseStatistics["definition"]) => {
    const before = model([stats]);
    const after: DatabaseSchema = {
      statistics: [{ ...stats, definition, target: { name: "members", schema: "s" } }],
      tables: [table("members")],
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
  assert.deepEqual(rename(stats.definition), ["TableRenamed"]);
  assert.deepEqual(rename({ kinds: ["mcv"] }), ["TableRenamed", "StatisticsChanged"]);
});

const named = (comment?: string): DatabaseSchema => {
  const note = comment === undefined ? {} : { comment };
  return {
    eventTriggers: [{ definition: {}, name: "e", ...note }],
    policies: [
      {
        definition: {},
        identity: { name: "p", schema: "s" },
        name: "p",
        target: { name: "t", schema: "s" },
        ...note,
      },
    ],
    rules: [
      {
        definition: {},
        identity: { name: "r", schema: "s" },
        name: "r",
        target: { name: "t", schema: "s" },
        ...note,
      },
    ],
    statistics: [{ ...stats, ...note }],
    tables: [table("t")],
  };
};

test("comments on event triggers, rules, policies and statistics have labels", () => {
  assert.deepEqual(
    commentObjects([named("x")]).map((item) => item.label),
    [
      "Comment on event trigger e",
      "Comment on rule r on s.t",
      "Comment on policy p on s.t",
      "Comment on statistics s.st",
    ],
  );
  assert.deepEqual(commentObjects([named()]), []);
});

test("a comment-only difference is exactly one CommentChanged per kind", () => {
  const before = named("old");
  const after = named("new");
  assert.deepEqual(
    diff(before, after).map((item) => item._tag === "CommentChanged" && item.target),
    [
      { kind: "eventTrigger", name: "e" },
      { kind: "rule", name: "r", target: { name: "t", schema: "s" } },
      { kind: "policy", name: "p", target: { name: "t", schema: "s" } },
      { identity: stats.identity, kind: "statistics" },
    ],
  );
  const added = Effect.runSync(diffDatabases(named(), named("new"))).changes;
  assert.equal(added.length, 4);
  assert.ok(added.every((item) => item._tag === "CommentChanged"));
  assert.deepEqual(diff(named("same"), named("same")), []);
});

test("rule, policy and statistics comments follow a table rename", () => {
  const renamed = (comment: string): DatabaseSchema => {
    const target = { name: "members", schema: "s" };
    const base = named(comment);
    return {
      ...base,
      policies: base.policies!.map((item) => ({ ...item, target })),
      rules: base.rules!.map((item) => ({ ...item, target })),
      statistics: base.statistics!.map((item) => ({ ...item, target })),
      tables: [table("members")],
    };
  };
  const before = named("old");
  const after = renamed("new");
  const pending = Effect.runSync(prepareMigrationDecisions(before, after));
  const decisions = pending.decisions.map((item) => ({
    ...item,
    resolution: { action: "rename", target: "members" },
  }));
  const { diff: resolved } = Effect.runSync(
    resolveMigrationDecisions(before, after, { ...pending, decisions }),
  );
  assert.deepEqual(
    resolved.changes.filter((item) => item._tag === "CommentChanged").map((item) => item.target),
    [
      { kind: "eventTrigger", name: "e" },
      { kind: "rule", name: "r", target: { name: "members", schema: "s" } },
      { kind: "policy", name: "p", target: { name: "members", schema: "s" } },
      { identity: stats.identity, kind: "statistics" },
    ],
  );
});
