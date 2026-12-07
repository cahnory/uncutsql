import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  classifyFlows,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { MigrationDecision } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

// ADR 0048 Decision 9: mutations of generated migrations.

const model = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

/** What `generate` writes from `before` to `after`, and how to classify an edit of it. */
const generate = (before: string, after: string, column: object = {}) => {
  const pending = Effect.runSync(
    prepareMigrationDecisions(model(before), model(after), dialect.typeChange),
  );
  const answers: Record<string, object> = {
    column,
    type_change_failure: { action: "accept_failure" },
    type_change_loss: { action: "guard" },
  };
  const decisions = pending.decisions.map((decision) => ({
    ...decision,
    resolution: answers["kind" in decision ? decision.kind! : "column"],
  })) as MigrationDecision[];
  const { diff } = Effect.runSync(
    resolveMigrationDecisions(
      pending.before,
      pending.after,
      { ...pending, decisions },
      dialect.typeChange,
    ),
  );
  const sql = Effect.runSync(
    Effect.flatMap(
      dialect.lowerMigration(planDatabaseMigration(diff), pending.before, pending.after),
      dialect.encodeMigration,
    ),
  );
  const prefix = Effect.runSync(dialect.parse(before)).length;
  const classify = (edited: string) => {
    const flows = Effect.runSync(
      Effect.flatMap(dialect.parse(`${before};\n${edited}`), (ast) => dialect.toDataFlow!(ast)),
    ).slice(prefix);
    return classifyFlows({
      after: pending.after,
      before: pending.before,
      decisions,
      flows,
      typeChange: dialect.typeChange,
    });
  };
  return { classify, sql };
};

/** Edits `sql` outside its strings, quoted names and comments. */
const unquoted = (sql: string, edit: (text: string) => string) =>
  sql
    .split(/('(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*\n)/)
    .map((part, index) => (index % 2 ? part : edit(part)))
    .join("");

/** The keywords of the generated statements; names (functions, collations, types) keep their case. */
const keywords =
  /\b(?:ALL|ALTER|AND|AS|BEGIN|CASE|CAST|CHECK|COLLATE|COMMIT|CONSTRAINT|CREATE|DROP|ELSE|END|EXISTS|FROM|IN|INSERT|INTO|IS|KEY|NOT|NULL|OR|PRAGMA|PRIMARY|RECURSIVE|RENAME|ROLLBACK|SELECT|TABLE|THEN|TO|UNION|UNIQUE|WHEN|WHERE|WITH)\b/gi;
const recased = (sql: string, recase: (word: string) => string) =>
  unquoted(sql, (text) => text.replace(keywords, recase));

const layouts: Record<string, (sql: string) => string> = {
  "block comments": (sql) => unquoted(sql, (text) => text.replaceAll(" ", " /* note */ ")),
  "line comments": (sql) => unquoted(sql, (text) => text.replaceAll(" ", " -- note\n")),
  "lower case keywords": (sql) => recased(sql, (word) => word.toLowerCase()),
  "mixed case keywords": (sql) =>
    recased(sql, (word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase()),
  whitespace: (sql) => unquoted(sql, (text) => text.replaceAll(" ", "\n\t  ")),
};

const rebuilds = [
  {
    after: "CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER, c INTEGER)",
    before: "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b INTEGER, c INTEGER)",
    copy: '("id", "a", "b", "c") SELECT "id", CAST("a" AS INTEGER), "b", "c" FROM "main"."t"',
    name: "a rebuild with a type change",
    reordered: '("c", "a", "id", "b") SELECT "c", CAST("a" AS INTEGER), "id", "b" FROM "main"."t"',
    semantic: {
      "a CAST added on an unchanged column":
        '("id", "a", "b", "c") SELECT "id", CAST("a" AS INTEGER), CAST("b" AS INTEGER), "c" FROM "main"."t"',
      "a filter":
        '("id", "a", "b", "c") SELECT "id", CAST("a" AS INTEGER), "b", "c" FROM "main"."t" WHERE "b" > 0',
      "swapped columns":
        '("id", "a", "b", "c") SELECT "id", CAST("a" AS INTEGER), "c", "b" FROM "main"."t"',
      "the CAST removed": '("id", "a", "b", "c") SELECT "id", "a", "b", "c" FROM "main"."t"',
    },
  },
  {
    after: "CREATE TABLE t (id INTEGER PRIMARY KEY, z TEXT, b INTEGER UNIQUE)",
    before: "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b INTEGER)",
    column: { action: "rename", target: "z" },
    copy: '("id", "z", "b") SELECT "id", "a", "b" FROM "main"."t"',
    name: "a rebuild with a column rename",
    reordered: '("b", "z", "id") SELECT "b", "a", "id" FROM "main"."t"',
    semantic: {
      "a CAST added on an unchanged column":
        '("id", "z", "b") SELECT "id", "a", CAST("b" AS INTEGER) FROM "main"."t"',
      "a CAST added on the renamed column":
        '("id", "z", "b") SELECT "id", CAST("a" AS TEXT), "b" FROM "main"."t"',
      "a filter": '("id", "z", "b") SELECT "id", "a", "b" FROM "main"."t" WHERE "b" > 0',
      "swapped columns": '("id", "z", "b") SELECT "id", "b", "a" FROM "main"."t"',
    },
  },
];

for (const rebuild of rebuilds) {
  const { classify, sql } = generate(rebuild.before, rebuild.after, rebuild.column);
  const original = classify(sql);
  const edit = (from: string, to: string) => {
    assert.ok(from.includes(rebuild.copy), from);
    return from.replace(rebuild.copy, to);
  };

  test(`superficial mutations of ${rebuild.name} stay plumbing`, () => {
    assert.ok(original.length > 0);
    assert.ok(
      original.every((item) => item.class === "plumbing"),
      sql,
    );
    for (const [name, mutated] of [
      ...Object.entries(layouts).map(([name, layout]) => [name, layout(sql)] as const),
      ["reordered columns", edit(sql, rebuild.reordered)] as const,
    ]) {
      assert.notEqual(mutated, sql, name);
      assert.deepEqual(classify(mutated), original, name);
    }
  });

  test(`semantic mutations of ${rebuild.name} are authored`, () => {
    // The copy is the one INSERT into the rebuilt table.
    const copy = Effect.runSync(dialect.parse(sql)).findIndex(
      (statement) => statement._tag === "Insert" && statement.name === "__uncutsql_rebuild",
    );
    const prefix = Effect.runSync(dialect.parse(rebuild.before)).length;
    for (const [name, mutated] of Object.entries(rebuild.semantic)) {
      assert.deepEqual(
        classify(edit(sql, mutated)).filter((item) => item.class === "authored"),
        [{ class: "authored", statement: prefix + copy }],
        name,
      );
    }
  });
}
