// D1's diagnostics (ADR 0016 Decision 3), and the plan's diagnostics passing through.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { MigrationPlanError } from "@uncutsql/sqlite";

import { D1PlanError, dialect } from "../src/index.ts";
import type { D1MigrationDiagnostic } from "../src/index.ts";
import { splitStatements } from "../src/statements.ts";
import { migrate } from "./workflow.ts";

const failure = (before: string, after: string) => {
  const result = Effect.runSync(Effect.result(migrate(dialect, before, after)));
  assert.ok(Result.isFailure(result), "the migration is refused");
  return result.failure;
};
const diagnostics = (before: string, after: string): readonly D1MigrationDiagnostic[] => {
  const error = failure(before, after);
  assert.ok(error instanceof D1PlanError, String(error));
  return error.diagnostics;
};
const script = (before: string, after: string) => Effect.runSync(migrate(dialect, before, after));

const columns = (count: number) =>
  Array.from({ length: count }, (_, index) => `c${index} INTEGER`).join(", ");

test("ReservedName: a _cf_ table, index, view or trigger of the after model, in any case", () => {
  const after = [
    "CREATE TABLE _CF_t (id INTEGER PRIMARY KEY)",
    "CREATE TABLE t (id INTEGER PRIMARY KEY)",
    "CREATE INDEX _cf_i ON t (id)",
    "CREATE VIEW _Cf_v AS SELECT id FROM t",
    "CREATE TRIGGER _cf_tr AFTER INSERT ON t BEGIN SELECT 1; END",
    "CREATE TABLE cf_kept (id INTEGER)",
  ].join(";\n");
  const found = diagnostics("", after);
  assert.deepEqual(
    found.map((item) => [item.code, item.table.name, item.remedy]),
    [
      ["ReservedName", "_cf_t", "Rename the table."],
      ["ReservedName", "t", "Rename the index."],
      ["ReservedName", "_cf_v", "Rename the view."],
      ["ReservedName", "_cf_tr", "Rename the trigger."],
    ],
  );
  for (const item of found) {
    assert.match(item.message, /starts with _cf_, a prefix D1 reserves/);
    assert.ok(item.message.endsWith(item.remedy));
  }
  assert.match(
    String(failure("", after)),
    /^D1PlanError: main\._cf_t: The table "_CF_t" starts with _cf_/,
  );
  // An existing reserved name is refused too: it belongs to the after model.
  assert.equal(diagnostics(after, `${after}; CREATE TABLE u (id INTEGER)`).length, 4);
});

test("ColumnLimit: more than 100 columns", () => {
  assert.match(script("", `CREATE TABLE t (${columns(100)})`), /^CREATE TABLE "main"\."t"/);
  const [item, ...rest] = diagnostics("", `CREATE TABLE wide (${columns(101)})`);
  assert.equal(rest.length, 0);
  assert.equal(item?.code, "ColumnLimit");
  assert.deepEqual(item?.table, { catalog: "main", name: "wide" });
  assert.equal(item?.message, "The table has 101 columns; D1 allows at most 100. Split the table.");
});

test("StatementTooLong: an encoded statement over 100,000 UTF-8 bytes", () => {
  const check = (text: string) => `CREATE TABLE t (a TEXT CHECK (a <> '${text}'))`;
  // The encoded statement around the literal, its ";" included.
  const fixed = script("", check("")).length;
  // Exactly the limit passes; one more byte, written as a two-byte character, is refused.
  assert.equal(script("", check("x".repeat(100_000 - fixed))).length, 100_000);
  const after = check(`${"x".repeat(100_000 - fixed - 1)}é`);
  const [item, ...rest] = diagnostics("", after);
  assert.equal(rest.length, 0);
  assert.equal(item?.code, "StatementTooLong");
  assert.deepEqual(item?.table, { catalog: "main", name: "t" });
  assert.equal(item?.remedy, "Shorten the definition (view, trigger or CHECK).");
  assert.match(item?.message ?? "", /100001 bytes long in UTF-8; D1 allows at most 100000/);
  // A rebuild writes the long definition under a temporary name; it is attributed to the table.
  const rebuilt = diagnostics("CREATE TABLE t (a TEXT, b TEXT)", after.replace("))", "), b INT)"));
  assert.deepEqual(
    rebuilt.map((entry) => [entry.code, entry.table.name]),
    [["StatementTooLong", "t"]],
  );
  // A long view among short statements.
  const view = `CREATE TABLE p (id INTEGER); CREATE VIEW v AS SELECT id FROM p WHERE '${"v".repeat(100_000)}' <> ''`;
  assert.deepEqual(
    diagnostics("", view).map((entry) => [entry.code, entry.table.name]),
    [["StatementTooLong", "v"]],
  );
});

test("statements are split outside strings, identifiers, comments and trigger bodies", () => {
  const triggerSql = `CREATE TRIGGER "t;r" AFTER INSERT ON t WHEN CASE WHEN 1 THEN 1 END BEGIN UPDATE t SET a = CASE WHEN a THEN ';' END; SELECT [x;y], \`z;\`; END;`;
  assert.deepEqual(
    splitStatements(
      `-- WARNING: a;b\nCREATE TABLE t (a TEXT DEFAULT 'it''s;');\n/* c; */ ${triggerSql}\nDROP TABLE "x"";";`,
    ),
    ["CREATE TABLE t (a TEXT DEFAULT 'it''s;');", triggerSql, 'DROP TABLE "x"";";'],
  );
});

test("the plan's ForeignKeyCycle passes through unchanged", () => {
  const before =
    "CREATE TABLE a (id INTEGER PRIMARY KEY, b_id INTEGER REFERENCES b(id)); CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id))";
  const error = failure(before, before.replace("b_id INTEGER", "b_id TEXT"));
  assert.ok(error instanceof MigrationPlanError, String(error));
  assert.ok(error.diagnostics.some((item) => item.code === "ForeignKeyCycle"));
});

test("a rebuild writes the closure without envelope, with main scratch tables and plain INSERT", () => {
  const before =
    "CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id) ON DELETE CASCADE)";
  const sql = script(before, before.replace("name TEXT", "name TEXT NOT NULL DEFAULT ''"));
  assert.doesNotMatch(sql, /^(BEGIN|COMMIT|PRAGMA)/m);
  assert.doesNotMatch(sql, /CREATE TABLE "?temp"?\.|INSERT OR ROLLBACK/);
  assert.match(sql, /-- WARNING: .*child/);
  assert.match(sql, /^CREATE TABLE "main"\."__uncutsql_migration_guard"/m);
  assert.match(sql, /^INSERT INTO "main"\."__uncutsql_rebuild_1"/m);
});
