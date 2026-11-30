// The progress rule of ADR 0010 Decision 3 ("Resumption") over synthetic states.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Constraint, DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { differsMessage, resumption } from "../src/progress.ts";
import type { ProgressState, StatementTargets } from "../src/progress.ts";
import { statementTargets } from "../src/script.ts";

const table = (
  name: string,
  columns: readonly string[],
  constraints: readonly Constraint[] = [],
  schema?: string,
): DatabaseTable => ({
  columns: columns.map((column) => ({
    constraints: [],
    dataType: "int",
    key: column,
    name: column,
  })),
  constraints,
  identity: schema === undefined ? { name } : { name, schema },
  name,
  options: {},
});

const foreignKey = (referenced: string): Constraint => ({
  kind: "ForeignKey",
  properties: { columns: ["a"], referencedColumns: ["a"], table: referenced },
});

const state = (
  snapshot: DatabaseSchema,
  fingerprint: Record<string, string> = {},
): ProgressState => ({ fingerprint, snapshot });

const recorded = state(
  {
    namespaces: [{ identity: { name: "app" }, name: "app", options: { charset: "utf8mb4" } }],
    tables: [
      table("t", ["a"]),
      table("u", ["a"], [foreignKey("t")]),
      table("z", ["a"]),
      table("x", ["a"], [], "app"),
    ],
    views: [{ identity: { name: "v" }, name: "v", query: "select 1" }],
  },
  { "check <default>.t.t_chk_1": "(a > 0)", "view <default>.v": "select 1" },
);

const targets = (relations: string[], databases: string[] = []): StatementTargets => ({
  databases,
  relations,
});

const change = (
  edit: (snapshot: DatabaseSchema) => DatabaseSchema,
  fingerprint: Record<string, string> = recorded.fingerprint,
) => state(edit(recorded.snapshot), fingerprint);

const replaceTable = (name: string, replacement: DatabaseTable | undefined) =>
  change((snapshot) => ({
    ...snapshot,
    tables: snapshot.tables.flatMap((item) =>
      item.name === name ? (replacement === undefined ? [] : [replacement]) : [item],
    ),
  }));

test("case 1: an equal state resumes at the next statement", () => {
  // A state restored from JSON, with other key order, is equal.
  const restored = state(
    JSON.parse(JSON.stringify(recorded.snapshot)) as DatabaseSchema,
    Object.fromEntries(Object.entries(recorded.fingerprint).toReversed()),
  );
  assert.deepEqual(resumption(recorded, restored, targets(["<default>.t"])), { kind: "equal" });
  assert.deepEqual(resumption(recorded, restored, undefined), { kind: "equal" });
});

test("case 2: differences only in the statement's relations record it", () => {
  // ALTER TABLE t, with a model and a fingerprint change.
  const altered = state(replaceTable("t", table("t", ["a", "b"])).snapshot, {
    ...recorded.fingerprint,
    "check <default>.t.t_chk_1": "(a > 1)",
  });
  assert.deepEqual(resumption(recorded, altered, targets(["<default>.t"])), {
    kind: "statement",
  });
  // RENAME TABLE t TO s rewrites u's foreign key, which references a renamed relation.
  const renamed = change((snapshot) => ({
    ...snapshot,
    tables: snapshot.tables.map((item) =>
      item.name === "t"
        ? table("s", ["a"])
        : item.name === "u"
          ? table("u", ["a"], [foreignKey("s")])
          : item,
    ),
  }));
  assert.deepEqual(resumption(recorded, renamed, targets(["<default>.t", "<default>.s"])), {
    kind: "statement",
  });
  // DROP VIEW v.
  const dropped = change(({ views: _views, ...snapshot }) => snapshot, {
    "check <default>.t.t_chk_1": "(a > 0)",
  });
  assert.deepEqual(resumption(recorded, dropped, targets(["<default>.v"])), {
    kind: "statement",
  });
  // ALTER DATABASE app, and a relation of a dropped database.
  const database = change((snapshot) => ({
    ...snapshot,
    namespaces: [{ identity: { name: "app" }, name: "app", options: { charset: "latin1" } }],
    tables: snapshot.tables.filter((item) => item.name !== "x"),
  }));
  assert.deepEqual(resumption(recorded, database, targets([], ["app"])), { kind: "statement" });
});

test("case 3: other differences are refused and listed", () => {
  const drift = replaceTable("z", table("z", ["a", "extra"]));
  assert.deepEqual(resumption(recorded, drift, targets(["<default>.t"])), {
    entries: ["table <default>.z"],
    kind: "differs",
  });
  // A foreign key change on a table that references no target is drift.
  const foreign = replaceTable("u", table("u", ["a"], [foreignKey("z")]));
  assert.deepEqual(resumption(recorded, foreign, targets(["<default>.t"])), {
    entries: ["table <default>.u"],
    kind: "differs",
  });
  // A fingerprint-only change outside the targets.
  const expression = state(recorded.snapshot, {
    ...recorded.fingerprint,
    "default <default>.z.a": '["1",""]',
  });
  assert.deepEqual(resumption(recorded, expression, targets(["<default>.t"])), {
    entries: ["default <default>.z.a"],
    kind: "differs",
  });
  // After the last statement, any difference is refused.
  const altered = replaceTable("t", table("t", ["a", "b"]));
  assert.deepEqual(resumption(recorded, altered, undefined), {
    entries: ["table <default>.t"],
    kind: "differs",
  });
  assert.equal(
    differsMessage(3, 4, 9, ["table <default>.z"]),
    "Migration 3 stopped after statement 4 of 9, and the database differs from the recorded state beyond statement 5: table <default>.z. Restore those objects, then run apply again.",
  );
});

test("statementTargets names the relations of each allowed statement", () => {
  const cases: readonly (readonly [string, StatementTargets])[] = [
    ["ALTER TABLE t ADD COLUMN b INT", targets(["<default>.t"])],
    ["ALTER TABLE `T x` RENAME TO app.y", targets(["<default>.T x", "app.y"])],
    ["ALTER TABLE t RENAME COLUMN a TO b", targets(["<default>.t"])],
    ["ALTER TABLE own.t ADD CHECK (a > 0)", targets(["<default>.t"])],
    ["CREATE TABLE IF NOT EXISTS app.u (a INT)", targets(["app.u"])],
    [
      "RENAME TABLE a TO b, app.c TO d",
      targets(["<default>.a", "<default>.b", "app.c", "<default>.d"]),
    ],
    ["DROP TABLE IF EXISTS a, app.b", targets(["<default>.a", "app.b"])],
    ["CREATE VIEW v AS SELECT 1 AS one", targets(["<default>.v"])],
    ["DROP VIEW app.v", targets(["app.v"])],
    ["CREATE DATABASE app CHARACTER SET utf8mb4", targets([], ["app"])],
    ["DROP DATABASE IF EXISTS app", targets([], ["app"])],
  ];
  for (const [sql, expected] of cases) {
    assert.deepEqual(statementTargets(sql, "own"), expected, sql);
  }
});
