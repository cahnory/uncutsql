// Lowering and encoding of ADR 0004 (Decisions 1 to 3), slice DIA-05-3: one `unsupported/<case>`
// fixture per diagnostic, the order of each phase, the empty plan and warnings. Native execution
// of the same code lives in `tests/native/migrations.ts`.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseMigration, DatabaseSchema } from "@uncutsql/core";

import {
  columnDefinition,
  encodeMigration,
  grammar,
  lowerMigration,
  MigrationPlanError,
  tableConstraint,
  typeName,
} from "../src/index.ts";
import type { MigrationDiagnosticCode, MigrationPlan } from "../src/index.ts";
import { caseModel, caseResolutions, modelOf, upMigration } from "./workflow.ts";

const unsupported = new URL("./fixtures/migrations/unsupported/", import.meta.url);

const lower = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(Effect.result(lowerMigration(migration, before, after)));

const planOf = (beforeSql: string, afterSql: string): MigrationPlan => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const result = lower(upMigration(before, after), before, after);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
  return result.success;
};

const sqlOf = (beforeSql: string, afterSql: string): string =>
  Effect.runSync(encodeMigration(planOf(beforeSql, afterSql)));

/** The statements of a script, without the envelope and warnings. */
const statements = (text: string): readonly string[] =>
  text
    .split(/(?<=;)\n/)
    .filter((item) => item !== "BEGIN;" && item !== "COMMIT;" && !item.startsWith("--"));

const position = (lines: readonly string[], prefix: string): number => {
  const index = lines.findIndex((line) => line.startsWith(prefix));
  assert.ok(index >= 0, `${prefix} in\n${lines.join("\n")}`);
  return index;
};

/** Asserts that the statements starting with each prefix appear in this order. */
const assertOrder = (text: string, prefixes: readonly string[]) => {
  const lines = statements(text);
  const positions = prefixes.map((prefix) => position(lines, prefix));
  assert.deepEqual(
    positions,
    positions.toSorted((left, right) => left - right),
    `${prefixes.join(" < ")} in\n${text}`,
  );
};

// ---------------------------------------------------------------------------
// Unsupported changes: one fixture per diagnostic code.

const cases = globSync("*/expected.json", { cwd: unsupported })
  .map((file) => file.slice(0, -"/expected.json".length))
  .toSorted();

const expectedOf = (name: string) =>
  JSON.parse(readFileSync(new URL(`${name}/expected.json`, unsupported), "utf8")) as readonly {
    readonly code: MigrationDiagnosticCode;
  }[];

test("every diagnostic of this slice has an unsupported fixture", () => {
  const codes = new Set(cases.flatMap((name) => expectedOf(name).map((item) => item.code)));
  assert.deepEqual([...codes].toSorted(), [
    "DerivedNameCollision",
    "PredefinedNamespace",
    "ReservedName",
    "RetainedForeignKey",
    "UnsupportedAlteration",
    "UnsupportedNamespace",
    "UnsupportedNamespaceChange",
    "UnsupportedTableOption",
    "UnsupportedTrigger",
    "ViewCycle",
    "ViewReferencesMissingRelation",
  ]);
});

for (const name of cases) {
  test(`unsupported/${name} fails with its diagnostics`, () => {
    const directory = new URL(`${name}/`, unsupported);
    const before = caseModel(directory, "before");
    const after = caseModel(directory, "after");
    const result = lower(upMigration(before, after, caseResolutions(directory)), before, after);
    assert.ok(Result.isFailure(result), `${name} lowers`);
    assert.ok(result.failure instanceof MigrationPlanError, result.failure.message);
    assert.deepEqual(
      result.failure.diagnostics.map(({ code, column, table }) => ({
        code,
        ...(column === undefined ? {} : { column }),
        table,
      })),
      expectedOf(name),
    );
    for (const item of result.failure.diagnostics) {
      // Every message names the object and the remedy.
      assert.match(item.message, /; [a-z]/, item.message);
    }
  });
}

test("values the subset cannot write fail as fromDatabaseSchema refuses them", () => {
  const before = modelOf("");
  const after = modelOf("CREATE TABLE t (a integer)");
  const broken: DatabaseSchema = {
    ...after,
    tables: [{ ...after.tables[0]!, columns: [{ ...after.tables[0]!.columns[0]!, key: "x" }] }],
  };
  const result = lower(upMigration(before, after), before, broken);
  assert.ok(Result.isFailure(result) && result.failure instanceof EncodeError);
});

// ---------------------------------------------------------------------------
// Ordering (Decision 2) for whole-object operations.

test("phase 2 creates namespaces first and phase 13 drops them last", () => {
  const created = sqlOf("", "CREATE SCHEMA app; CREATE TABLE app.t (a integer)");
  assertOrder(created, ["CREATE SCHEMA app", "CREATE TABLE app.t"]);
  const dropped = Effect.runSync(
    Effect.gen(function* () {
      const before = modelOf("CREATE SCHEMA app; CREATE TABLE app.t (a integer)");
      const after = modelOf("");
      const plan = yield* lowerMigration(
        upMigration(before, after, { "app.t": { action: "drop" } }),
        before,
        after,
      );
      return yield* encodeMigration(plan);
    }),
  );
  assertOrder(dropped, ["DROP TABLE app.t", "DROP SCHEMA app"]);
});

test("a predefined namespace is never created", () => {
  assert.equal(sqlOf("", "CREATE SCHEMA IF NOT EXISTS public"), "");
});

const dropCase = (beforeSql: string, afterSql: string, drops: readonly string[]) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const plan = Effect.runSync(
    lowerMigration(
      upMigration(
        before,
        after,
        Object.fromEntries(drops.map((key) => [key, { action: "drop" as const }])),
      ),
      before,
      after,
    ),
  );
  return { plan, sql: Effect.runSync(encodeMigration(plan)) };
};

test("phase 3 drops affected views, dependents first, before tables (phase 7)", () => {
  const { sql } = dropCase(
    `CREATE TABLE t (a integer); CREATE TABLE u (a integer);
     CREATE VIEW v AS SELECT a FROM t; CREATE VIEW w AS SELECT a FROM v;
     CREATE VIEW x AS SELECT a FROM u`,
    "CREATE TABLE u (a integer); CREATE VIEW x AS SELECT a FROM u",
    ["public.t"],
  );
  assertOrder(sql, ["DROP VIEW public.w", "DROP VIEW public.v", "DROP TABLE public.t"]);
  assert.doesNotMatch(sql, /VIEW public\.x/);
});

test("all dropped tables go in one DROP TABLE, cycles and self-references included", () => {
  const { plan, sql } = dropCase(
    `CREATE TABLE a (id integer PRIMARY KEY, b integer REFERENCES b, parent integer REFERENCES a);
     CREATE TABLE b (id integer PRIMARY KEY, a integer REFERENCES a)`,
    "",
    ["public.a", "public.b"],
  );
  assert.deepEqual(statements(sql), ["DROP TABLE public.a, public.b;"]);
  assert.deepEqual(
    plan.warnings.map((item) => item.code),
    ["TableDataLoss", "TableDataLoss"],
  );
});

test("phases 10 to 12: tables in model order, then foreign keys, indexes and views", () => {
  const sql = sqlOf(
    "",
    `CREATE TABLE child (id integer PRIMARY KEY, parent integer REFERENCES parent);
     CREATE TABLE parent (id integer PRIMARY KEY);
     CREATE INDEX child_parent ON child (parent);
     CREATE VIEW w AS SELECT id FROM public.v;
     CREATE VIEW v AS SELECT id FROM child`,
  );
  assertOrder(sql, [
    "CREATE TABLE public.child",
    "CREATE TABLE public.parent",
    "ALTER TABLE public.child ADD CONSTRAINT child_parent_fkey FOREIGN KEY",
    "CREATE INDEX child_parent",
    "CREATE VIEW public.v",
    "CREATE VIEW public.w",
  ]);
  assert.doesNotMatch(statements(sql)[0]!, /REFERENCES/);
});

test("a created table names every constraint, including implied NOT NULL", () => {
  assert.equal(
    sqlOf(
      "",
      `CREATE TABLE t (id integer PRIMARY KEY, n bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
        c text NOT NULL CHECK (c <> ''), CONSTRAINT own CHECK (id > 0), UNIQUE (c, n))`,
    ),
    [
      "BEGIN;",
      "CREATE TABLE public.t (",
      "  id INTEGER CONSTRAINT t_pkey PRIMARY KEY CONSTRAINT t_id_not_null NOT NULL,",
      "  n BIGINT GENERATED ALWAYS AS IDENTITY CONSTRAINT t_n_key UNIQUE CONSTRAINT t_n_not_null NOT NULL,",
      "  c TEXT CONSTRAINT t_c_not_null NOT NULL CONSTRAINT t_c_check CHECK (c <> ''),",
      "  CONSTRAINT own CHECK (id > 0),",
      "  CONSTRAINT t_c_n_key UNIQUE (c, n)",
      ");",
      "COMMIT;",
    ].join("\n"),
  );
});

test("phases 4 and 12: index changes of a surviving table drop before creating", () => {
  const sql = sqlOf(
    "CREATE TABLE t (a integer, b integer); CREATE INDEX i ON t (a); CREATE INDEX j ON t (b)",
    "CREATE TABLE t (a integer, b integer); CREATE INDEX i ON t (b); CREATE INDEX k ON t (a)",
  );
  assertOrder(sql, ["DROP INDEX public.i", "CREATE INDEX i", "CREATE INDEX k"]);
  assertOrder(sql, ["DROP INDEX public.j", "CREATE INDEX i"]);
});

test("a replaced view is dropped and created, with the views that read it", () => {
  const sql = sqlOf(
    `CREATE TABLE t (a integer, b integer); CREATE VIEW v AS SELECT a FROM t;
     CREATE VIEW w AS SELECT a FROM v; CREATE VIEW x AS SELECT b FROM t`,
    `CREATE TABLE t (a integer, b integer); CREATE VIEW v AS SELECT a, b FROM t;
     CREATE VIEW w AS SELECT a FROM v; CREATE VIEW x AS SELECT b FROM t`,
  );
  assert.deepEqual(statements(sql), [
    "DROP VIEW public.w;",
    "DROP VIEW public.v;",
    "CREATE VIEW public.v AS SELECT a, b FROM public.t;",
    "CREATE VIEW public.w AS SELECT a FROM public.v;",
  ]);
  assert.doesNotMatch(sql, /CREATE OR REPLACE/);
});

// ---------------------------------------------------------------------------
// Encoding (Decision 3).

test("an empty plan encodes to an empty string", () => {
  assert.equal(Effect.runSync(encodeMigration({ operations: [], warnings: [] })), "");
  assert.equal(sqlOf("CREATE TABLE t (a integer)", "CREATE TABLE t (a integer)"), "");
});

test("warnings are rendered before the transaction, one line each", () => {
  const { sql } = dropCase(
    `CREATE SCHEMA "Audit Log"; CREATE TABLE "Audit Log".entries (a integer)`,
    "",
    ["Audit Log.entries"],
  );
  assert.equal(
    sql,
    [
      "-- WARNING: Dropping table Audit Log.entries removes all its data.",
      "BEGIN;",
      'DROP TABLE "Audit Log".entries;',
      'DROP SCHEMA "Audit Log";',
      "COMMIT;",
    ].join("\n"),
  );
  const multiline = Effect.runSync(
    encodeMigration({
      operations: [{ _tag: "DropTables", tables: [{ name: "t", schema: "public" }] }],
      warnings: [{ code: "TableDataLoss", message: "line one\nline two", table: { name: "t" } }],
    }),
  );
  assert.equal(multiline.split("\n")[0], "-- WARNING: line one line two");
});

test("scripts never use CASCADE, IF NOT EXISTS, CONCURRENTLY, SET, DO or dollar quotes", () => {
  const sql = sqlOf(
    "",
    `CREATE SCHEMA IF NOT EXISTS app; CREATE TABLE IF NOT EXISTS app.t (id integer PRIMARY KEY, s text DEFAULT '$$');
     CREATE INDEX IF NOT EXISTS i ON app.t (s); CREATE VIEW app.v AS SELECT id FROM app.t`,
  );
  assert.doesNotMatch(sql, /CASCADE|IF NOT EXISTS|CONCURRENTLY|^(SET|RESET|DO)\b/m);
  assert.doesNotMatch(sql.replace(/'[^']*'/g, "''"), /\$/);
});

test("ALTER TABLE actions are written by the dialect's encoders", () => {
  const encode = (action: Parameters<typeof encodeMigration>[0]["operations"][number]) =>
    statements(Effect.runSync(encodeMigration({ operations: [action], warnings: [] })))[0];
  const table = { name: "T", schema: "app" };
  assert.equal(
    encode({ _tag: "AlterTable", action: { _tag: "DropColumn", column: "select" }, table }),
    'ALTER TABLE app."T" DROP COLUMN "select";',
  );
  assert.equal(
    encode({
      _tag: "AlterTable",
      action: { _tag: "RenameConstraint", name: "a", target: "b" },
      table,
    }),
    'ALTER TABLE app."T" RENAME CONSTRAINT a TO b;',
  );
  assert.equal(
    encode({
      _tag: "AlterTable",
      action: {
        _tag: "SetIdentity",
        column: "id",
        generation: "BY DEFAULT",
        options: [
          { _tag: "Start", value: "5" },
          { _tag: "NoMaxValue" },
          { _tag: "Cycle", cycle: false },
        ],
      },
      table,
    }),
    'ALTER TABLE app."T" ALTER COLUMN id SET GENERATED BY DEFAULT SET START WITH 5 SET NO MAXVALUE SET NO CYCLE;',
  );
  assert.equal(
    encode({
      _tag: "AlterTable",
      action: { _tag: "AddIdentity", column: "id", generation: "ALWAYS", options: [] },
      table,
    }),
    'ALTER TABLE app."T" ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY;',
  );
  assert.equal(
    encode({ _tag: "DropIndex", index: { name: "i", schema: "app" } }),
    "DROP INDEX app.i;",
  );
});

test("the published codecs are the grammar's own", () => {
  assert.equal(columnDefinition, grammar.columnDefinition);
  assert.equal(tableConstraint, grammar.tableConstraint);
  assert.equal(typeName, grammar.typeName);
});
