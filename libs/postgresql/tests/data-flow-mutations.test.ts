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
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast)));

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
  const lower = (edited: string) => {
    const flows = Effect.runSync(
      Effect.flatMap(dialect.parse(`${before};\n${edited}`), (ast) => dialect.toDataFlow!(ast)),
    ).slice(prefix);
    const classes = classifyFlows({
      after: pending.after,
      before: pending.before,
      decisions,
      flows,
      typeChange: dialect.typeChange,
    });
    return { classes, flows };
  };
  return { lower, prefix, sql };
};

/** Edits `sql` outside its strings, quoted names and comments. */
const unquoted = (sql: string, edit: (text: string) => string) =>
  sql
    .split(/('(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*\n)/)
    .map((part, index) => (index % 2 ? part : edit(part)))
    .join("");

/** The keywords of the generated statements, built-in type names included. */
const keywords =
  /\b(?:ACCESS|ALTER|AND|BEGIN|CHECK|COLUMN|COMMIT|CREATE|DROP|EXCLUSIVE|FROM|HAVING|IN|INSERT|INTEGER|INTO|IS|LOCK|MODE|NOT|NULL|ON|RENAME|SELECT|TABLE|TEMPORARY|TEXT|TO|TYPE|USING|WHERE)\b/gi;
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

const conversion = {
  name: "a USING conversion",
  ...generate("CREATE TABLE t (c bigint, d bigint)", "CREATE TABLE t (c integer, d bigint)"),
};
const rename = {
  name: "a column rename",
  ...generate("CREATE TABLE t (c bigint, d bigint)", "CREATE TABLE t (e bigint, d bigint)", {
    action: "rename",
    target: "e",
  }),
};

for (const { lower, name, sql } of [conversion, rename]) {
  test(`superficial mutations of ${name} stay plumbing`, () => {
    const original = lower(sql);
    assert.ok(
      original.classes.every((item) => item.class === "plumbing"),
      sql,
    );
    for (const [mutation, layout] of Object.entries(layouts)) {
      const mutated = layout(sql);
      assert.notEqual(mutated, sql, mutation);
      assert.deepEqual(lower(mutated), original, mutation);
    }
  });
}

// Cast mutations wait for the expected `Convert` kind (roadmap DMG-13).
test("a USING conversion reading another column is authored", () => {
  const { lower, prefix, sql } = conversion;
  const using = "USING c::INTEGER";
  assert.ok(sql.includes(using), sql);
  const altered = Effect.runSync(dialect.parse(sql)).findIndex(
    (statement) => statement._tag === "AlterTable",
  );
  assert.deepEqual(
    lower(sql.replace(using, "USING d::INTEGER")).classes.filter(
      (item) => item.class === "authored",
    ),
    [{ class: "authored", statement: prefix + altered }],
  );
});
