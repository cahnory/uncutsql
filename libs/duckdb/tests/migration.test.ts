// Lowering and encoding of ADR 0014 (Decisions 1 to 3) for whole objects: one
// `unsupported/<case>` fixture per diagnostic code, the order of each phase, the empty plan,
// warnings and the envelope. Native execution of the same code lives in
// `tests/native/migrations.ts`.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseMigration, DatabaseSchema } from "@uncutsql/core";

import { encodeMigration, lowerMigration, MigrationPlanError } from "../src/index.ts";
import type { MigrationDiagnosticCode, MigrationPlan } from "../src/index.ts";
import { scriptStatements } from "./native/migrations.ts";
import { caseModel, caseResolutions, modelOf, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const unsupported = new URL("./fixtures/migrations/unsupported/", import.meta.url);

const lower = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(Effect.result(lowerMigration(migration, before, after)));

const planOf = (beforeSql: string, afterSql: string, resolutions?: Resolutions): MigrationPlan => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const result = lower(upMigration(before, after, resolutions), before, after);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
  return result.success;
};

const sqlOf = (beforeSql: string, afterSql: string, resolutions?: Resolutions): string =>
  Effect.runSync(encodeMigration(planOf(beforeSql, afterSql, resolutions)));

/** The statements of a script, without the envelope and warnings. */
const statements = (text: string): readonly string[] =>
  scriptStatements(text).filter((item) => item !== "BEGIN" && item !== "COMMIT");

/** Asserts that the statements starting with each prefix appear in this order. */
const assertOrder = (text: string, prefixes: readonly string[]) => {
  const lines = statements(text);
  const positions = prefixes.map((prefix) => {
    const index = lines.findIndex((line) => line.startsWith(prefix));
    assert.ok(index >= 0, `${prefix} in\n${text}`);
    return index;
  });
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

/** Every code lowering reports; the record type fails to compile if one is missing. */
const diagnosticCodes: { readonly [Code in MigrationDiagnosticCode]: true } = {
  ForeignKeyCycle: true,
  PredefinedNamespace: true,
  ReservedName: true,
  RetainedForeignKey: true,
  UnsupportedAlteration: true,
  UnsupportedNamespace: true,
  UnsupportedNamespaceChange: true,
  UnsupportedTableOption: true,
  UnsupportedTrigger: true,
  ViewCycle: true,
  ViewReferencesMissingRelation: true,
};

test("every diagnostic code has an unsupported fixture", () => {
  const codes = new Set(cases.flatMap((name) => expectedOf(name).map((item) => item.code)));
  assert.deepEqual([...codes].toSorted(), Object.keys(diagnosticCodes).toSorted());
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

test("drop guards give the temporary UnsupportedAlteration", () => {
  const before = modelOf("CREATE TABLE audit (id INTEGER)");
  const after = modelOf("");
  const result = lower(
    upMigration(before, after, { "main.audit": { action: "drop_if_empty" } }),
    before,
    after,
  );
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map((item) => item.code),
    ["UnsupportedAlteration"],
  );
});

test("values the subset cannot write fail as fromDatabaseSchema refuses them", () => {
  const before = modelOf("");
  const after = modelOf("CREATE TABLE t (a INTEGER)");
  const broken: DatabaseSchema = {
    ...after,
    tables: [{ ...after.tables[0]!, columns: [{ ...after.tables[0]!.columns[0]!, key: "x" }] }],
  };
  const result = lower(upMigration(before, after), before, broken);
  assert.ok(Result.isFailure(result) && result.failure instanceof EncodeError);
});

// ---------------------------------------------------------------------------
// Ordering (Decision 2) for whole objects. Phases 1, 4, 5, 7, 8 and 10 have no statement until
// alterations, rebuilds and guards exist: lowering refuses them with UnsupportedAlteration.

test("phase 2 creates schemas before their tables (phase 9)", () => {
  assertOrder(sqlOf("", "CREATE SCHEMA app; CREATE TABLE app.t (a INTEGER)"), [
    "CREATE SCHEMA app",
    "CREATE TABLE app.t",
  ]);
});

test("phase 13 drops schemas after their tables and views", () => {
  assertOrder(
    sqlOf(
      "CREATE SCHEMA app; CREATE TABLE app.t (a INTEGER); CREATE VIEW app.v AS SELECT a FROM app.t",
      "",
      { "app.t": { action: "drop" } },
    ),
    ["DROP VIEW app.v", "DROP TABLE app.t", "DROP SCHEMA app"],
  );
});

test("the predefined main schema is never created", () => {
  assert.equal(sqlOf("", ""), "");
  assert.doesNotMatch(sqlOf("", "CREATE TABLE t (a INTEGER)"), /CREATE SCHEMA/);
});

test("phase 3 drops affected views, readers first, before tables (phase 6)", () => {
  const sql = sqlOf(
    `CREATE TABLE t (a INTEGER); CREATE TABLE u (a INTEGER);
     CREATE VIEW v AS SELECT a FROM t; CREATE VIEW w AS SELECT a FROM v;
     CREATE VIEW x AS SELECT a FROM u`,
    "CREATE TABLE u (a INTEGER); CREATE VIEW x AS SELECT a FROM u",
    { "main.t": { action: "drop" } },
  );
  assertOrder(sql, ["DROP VIEW main.w", "DROP VIEW main.v", "DROP TABLE main.t"]);
  assert.doesNotMatch(sql, /VIEW main\.x/);
});

test("phase 3 resolves an unqualified view reference in the view's schema, then in main", () => {
  const sql = sqlOf(
    `CREATE SCHEMA app; CREATE TABLE t (a INTEGER); CREATE TABLE app.t (a INTEGER);
     CREATE VIEW app.v AS SELECT a FROM t; CREATE VIEW app.w AS SELECT a FROM main.t`,
    `CREATE SCHEMA app; CREATE TABLE t (a INTEGER);
     CREATE VIEW app.w AS SELECT a FROM main.t`,
    { "app.t": { action: "drop" }, "app.v": { action: "drop" } },
  );
  assert.deepEqual(statements(sql), ["DROP VIEW app.v", "DROP TABLE app.t"]);
});

test("phases 3 and 12: a replaced view is dropped and created again with its readers", () => {
  const sql = sqlOf(
    `CREATE TABLE t (a INTEGER, b INTEGER); CREATE VIEW v AS SELECT a FROM t;
     CREATE VIEW w AS SELECT a FROM v; CREATE VIEW x AS SELECT b FROM t`,
    `CREATE TABLE t (a INTEGER, b INTEGER); CREATE VIEW v AS SELECT a, b FROM t;
     CREATE VIEW w AS SELECT a FROM v; CREATE VIEW x AS SELECT b FROM t`,
  );
  assert.deepEqual(statements(sql), [
    "DROP VIEW main.w",
    "DROP VIEW main.v",
    "CREATE VIEW main.v AS SELECT a, b FROM t",
    "CREATE VIEW main.w AS SELECT a FROM v",
  ]);
});

test("phase 6 drops one table per statement, children first, self-references included", () => {
  const plan = planOf(
    `CREATE TABLE a (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES a);
     CREATE TABLE b (id INTEGER PRIMARY KEY, a INTEGER REFERENCES a);
     CREATE TABLE c (b INTEGER REFERENCES b)`,
    "",
    {
      "main.a": { action: "drop" },
      "main.b": { action: "drop" },
      "main.c": { action: "drop" },
    },
  );
  const sql = Effect.runSync(encodeMigration(plan));
  assert.deepEqual(statements(sql), [
    "DROP TABLE main.c",
    "DROP TABLE main.b",
    "DROP TABLE main.a",
  ]);
  assert.deepEqual(
    plan.warnings.map((item) => [item.code, item.table.name]),
    [
      ["TableDataLoss", "c"],
      ["TableDataLoss", "b"],
      ["TableDataLoss", "a"],
    ],
  );
});

test("phases 9, 11 and 12: tables parents first with constraints inline, then indexes and views", () => {
  const sql = sqlOf(
    "",
    `CREATE TABLE p (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES p);
     CREATE TABLE c (id INTEGER UNIQUE, p INTEGER REFERENCES p CHECK (p > 0));
     CREATE INDEX c_p ON c (p); CREATE INDEX p_parent ON p (parent);
     CREATE VIEW v AS SELECT p FROM c; CREATE VIEW w AS SELECT p FROM v`,
  );
  assertOrder(sql, [
    "CREATE TABLE main.p",
    "CREATE TABLE main.c",
    "CREATE INDEX p_parent",
    "CREATE INDEX c_p",
    "CREATE VIEW main.v",
    "CREATE VIEW main.w",
  ]);
  const created = statements(sql).find((item) => item.startsWith("CREATE TABLE main.c"))!;
  assert.match(created, /UNIQUE \(id\)/);
  assert.match(created, /FOREIGN KEY \(p\) REFERENCES main\.p \(id\)/);
  assert.match(created, /CHECK \(p > 0\)/);
  assert.doesNotMatch(sql, /CONSTRAINT|IF NOT EXISTS/);
});

// ---------------------------------------------------------------------------
// The script (Decision 3).

test("an empty plan encodes to an empty script", () => {
  const text = "CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t";
  assert.deepEqual(planOf(text, text), { statements: [], warnings: [] });
  assert.equal(sqlOf(text, text), "");
});

test("warnings come first, then BEGIN, one statement per line and COMMIT", () => {
  const sql = sqlOf("CREATE TABLE audit (id INTEGER)", "CREATE TABLE kept (id INTEGER)", {
    "main.audit": { action: "drop" },
  });
  assert.equal(
    sql,
    [
      "-- WARNING: Dropping table main.audit removes all its data.",
      "BEGIN;",
      "DROP TABLE main.audit;",
      "CREATE TABLE main.kept (\n  id INTEGER\n);",
      "COMMIT;",
    ].join("\n"),
  );
});

test("the encoder writes every statement kind, qualified, with the name and string codecs", () => {
  const table = { name: "My Table", schema: "app" };
  const plan: MigrationPlan = {
    statements: [
      { _tag: "Guard", message: "drop_if_empty: app.My Table contains data", table },
      {
        _tag: "Guard",
        column: "note",
        message: "drop_if_empty: it's app.My Table.note",
        table,
      },
      {
        _tag: "CreateSchema",
        definition: { _tag: "CreateSchema", ifNotExists: true, name: "app" },
      },
      { _tag: "DropView", view: { name: "v", schema: "main" } },
      { _tag: "DropIndex", name: "select", schema: "app" },
      { _tag: "CopyOut", columns: ["id", "note"], copy: "__uncutsql_copy_1", table },
      { _tag: "DropTable", table },
      { _tag: "RenameTable", table: { name: "t" }, target: "u" },
      {
        _tag: "AlterTable",
        action: {
          _tag: "AddColumn",
          column: {
            _tag: "ColumnDefinition",
            attributes: [{ _tag: "NotNull" }],
            name: "n",
            type: { name: "integer" },
          },
        },
        table,
      },
      { _tag: "AlterTable", action: { _tag: "DropColumn", column: "n" }, table },
      {
        _tag: "AlterTable",
        action: { _tag: "RenameColumn", column: "a", target: "b" },
        table,
      },
      {
        _tag: "AlterTable",
        action: { _tag: "SetDataType", column: "b", type: { name: "bigint" } },
        table,
      },
      {
        _tag: "AlterTable",
        action: { _tag: "SetDefault", column: "b", value: { _tag: "StringLiteral", value: "x" } },
        table,
      },
      { _tag: "AlterTable", action: { _tag: "DropDefault", column: "b" }, table },
      { _tag: "AlterTable", action: { _tag: "SetNotNull", column: "b" }, table },
      { _tag: "AlterTable", action: { _tag: "DropNotNull", column: "b" }, table },
      { _tag: "AlterTable", action: { _tag: "AddPrimaryKey", columns: ["id"] }, table },
      { _tag: "AlterTable", action: { _tag: "AddUnique", columns: ["b", "id"] }, table },
      {
        _tag: "CopyIn",
        columns: ["id", "note"],
        copy: "__uncutsql_copy_1",
        table,
        values: [
          { _tag: "ColumnReference", path: ["id"] },
          {
            _tag: "CastExpression",
            expression: { _tag: "ColumnReference", path: ["note"] },
            syntax: "CAST",
            type: { name: "varchar" },
          },
        ],
      },
      { _tag: "DropCopy", copy: "__uncutsql_copy_1" },
    ],
    warnings: [{ code: "TableRebuilt", message: "Rebuilding\napp.My Table.", table }],
  };
  assert.equal(
    Effect.runSync(encodeMigration(plan)),
    [
      "-- WARNING: Rebuilding app.My Table.",
      "BEGIN;",
      `SELECT error('drop_if_empty: app.My Table contains data') FROM app."My Table" LIMIT 1;`,
      `SELECT error('drop_if_empty: it''s app.My Table.note') FROM app."My Table" WHERE note IS NOT NULL LIMIT 1;`,
      "CREATE SCHEMA app;",
      "DROP VIEW main.v;",
      `DROP INDEX app."select";`,
      `CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, note FROM app."My Table";`,
      `DROP TABLE app."My Table";`,
      "ALTER TABLE main.t RENAME TO u;",
      `ALTER TABLE app."My Table" ADD COLUMN n INTEGER NOT NULL;`,
      `ALTER TABLE app."My Table" DROP COLUMN n;`,
      `ALTER TABLE app."My Table" RENAME COLUMN a TO b;`,
      `ALTER TABLE app."My Table" ALTER COLUMN b SET DATA TYPE BIGINT;`,
      `ALTER TABLE app."My Table" ALTER COLUMN b SET DEFAULT 'x';`,
      `ALTER TABLE app."My Table" ALTER COLUMN b DROP DEFAULT;`,
      `ALTER TABLE app."My Table" ALTER COLUMN b SET NOT NULL;`,
      `ALTER TABLE app."My Table" ALTER COLUMN b DROP NOT NULL;`,
      `ALTER TABLE app."My Table" ADD PRIMARY KEY (id);`,
      `ALTER TABLE app."My Table" ADD UNIQUE (b, id);`,
      `INSERT INTO app."My Table" (id, note) SELECT id, CAST(note AS VARCHAR) FROM temp."__uncutsql_copy_1";`,
      `DROP TABLE temp."__uncutsql_copy_1";`,
      "COMMIT;",
    ].join("\n"),
  );
});

test("scripts of the valid fixtures contain no forbidden statement or quoting form", () => {
  const forbidden =
    /^(SET|RESET|PRAGMA|ATTACH|DETACH|USE|INSTALL|LOAD|COPY|EXPORT|IMPORT|CHECKPOINT|CALL)\b/i;
  const valid = new URL("./fixtures/schema/valid/", import.meta.url);
  const empty = modelOf("");
  for (const file of globSync("*.sql", { cwd: valid })) {
    const model = modelOf(readFileSync(new URL(file, valid), "utf8"));
    for (const [before, after] of [
      [empty, model],
      [model, empty],
    ] as const) {
      const sql = Effect.runSync(
        Effect.flatMap(lowerMigration(upMigration(before, after), before, after), encodeMigration),
      );
      for (const statement of statements(sql)) {
        assert.doesNotMatch(statement, forbidden, `${file}: ${statement}`);
        assert.doesNotMatch(statement, /\/\*|`|\$\$|\be'/i, `${file}: ${statement}`);
        assert.doesNotMatch(statement, /\bIF NOT EXISTS\b|\bCASCADE\b|\bCONSTRAINT\b/, file);
      }
    }
  }
});
