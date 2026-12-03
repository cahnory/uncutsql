import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DiffDiagnostic, SchemaDiffError } from "@uncutsql/core";

import { dialect, languageService, toDatabaseSchema } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const format = (sql: string) => Effect.runSync(dialect.format(parse(sql)));
const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));

const diagnosticsOf = (...documents: string[]): readonly DiffDiagnostic[] => {
  const ast = dialect.combineSchemas!(documents.map(parse));
  const error = Effect.runSync(Effect.flip(toDatabaseSchema(ast)));
  return (error as SchemaDiffError).diagnostics;
};
const located = (sql: string) => diagnosticsOf(sql).map(({ code, statement }) => [code, statement]);

const objects = `CREATE TABLE t (a);
  CREATE INDEX i ON t (a);
  CREATE VIEW v AS SELECT 1;
  CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END;`;

test("the four DROP statements parse, format and parse again", () => {
  for (const [source, formatted] of [
    ['DROP TABLE "main"."t";', 'DROP TABLE "main"."t";'],
    ["drop table if exists t", 'DROP TABLE IF EXISTS "t";'],
    ["DROP INDEX temp.i;", 'DROP INDEX "temp"."i";'],
    ["DROP INDEX IF EXISTS 'i';", 'DROP INDEX IF EXISTS "i";'],
    ["DROP VIEW main . v;", 'DROP VIEW "main"."v";'],
    ["DROP TRIGGER IF EXISTS main.g;", 'DROP TRIGGER IF EXISTS "main"."g";'],
  ] as const) {
    assert.equal(format(source), formatted, source);
    assert.deepEqual(parse(formatted), parse(source), source);
  }
  assert.deepEqual(parse("DROP VIEW IF EXISTS main.v"), [
    { _tag: "DropView", ifExists: true, name: "v", schema: "main" },
  ]);
  const analysis = languageService.analyze("CREATE TABLE t (a); DROP TABLE t;");
  assert.deepEqual(analysis.diagnostics, []);
  assert.equal(analysis.symbols.length, 1);
});

test("a drop removes the object and frees its name", () => {
  assert.deepEqual(
    model(`${objects} DROP TRIGGER G; DROP INDEX main.I; DROP VIEW v; DROP TABLE t;`),
    { tables: [] },
  );
  const table = "CREATE TABLE t (a);";
  assert.deepEqual(model(`${table} CREATE INDEX i ON t (a); DROP INDEX i;`), model(table));
  assert.deepEqual(model(`${table} DROP TABLE t; ${table}`), model(table));
});

test("DROP TABLE removes its indexes and triggers, and DROP VIEW its triggers", () => {
  const database = model(`${objects}
    CREATE TEMP TRIGGER tg AFTER DELETE ON main.t BEGIN SELECT 1; END;
    CREATE TRIGGER vg INSTEAD OF INSERT ON v BEGIN SELECT 1; END;
    DROP TABLE t; DROP VIEW v;
    CREATE TABLE i (a);`);
  assert.deepEqual(
    database.tables.map((table) => table.name),
    ["i"],
  );
  assert.equal(database.triggers, undefined);
  assert.deepEqual(located(`${objects} DROP TABLE t; DROP INDEX i; DROP TRIGGER g;`), [
    ["UndeclaredIndex", 5],
    ["UndeclaredTrigger", 6],
  ]);
});

test("dropping a missing object fails at the statement with the code of its kind", () => {
  for (const [statement, code, message] of [
    ["DROP TABLE x", "UndeclaredTable", "DROP TABLE x: table x is not declared"],
    ["DROP INDEX main.x", "UndeclaredIndex", "DROP INDEX main.x: index main.x is not declared"],
    ["DROP VIEW x", "UndeclaredView", "DROP VIEW x: view x is not declared"],
    ["DROP TRIGGER x", "UndeclaredTrigger", "DROP TRIGGER x: trigger x is not declared"],
    ["DROP TABLE temp.t", "UndeclaredTable", "DROP TABLE temp.t: table temp.t is not declared"],
  ] as const) {
    const diagnostics = diagnosticsOf(`${objects} ${statement};`);
    assert.deepEqual(
      diagnostics.map((item) => [item.code, item.statement, item.message]),
      [[code, 4, message]],
    );
  }
});

test("dropping an object of another kind fails with WrongObjectKind", () => {
  for (const statement of [
    "DROP TABLE v",
    "DROP TABLE i",
    "DROP TABLE g",
    "DROP VIEW t",
    "DROP INDEX t",
    "DROP TRIGGER t",
    "DROP TABLE IF EXISTS v",
    "DROP VIEW IF EXISTS t",
  ]) {
    assert.deepEqual(located(`${objects} ${statement};`), [["WrongObjectKind", 4]], statement);
  }
  assert.equal(
    diagnosticsOf(`${objects} DROP TABLE v;`)[0]!.message,
    "DROP TABLE v: v is a view, not a table",
  );
});

test("IF EXISTS accepts a name that SQLite does not find", () => {
  const without = model(objects);
  for (const statement of [
    "DROP TABLE IF EXISTS x",
    "DROP TABLE IF EXISTS i",
    "DROP INDEX IF EXISTS t",
    "DROP TRIGGER IF EXISTS t",
    "DROP VIEW IF EXISTS other.v",
  ]) {
    assert.deepEqual(model(`${objects} ${statement};`), without, statement);
  }
});

test("an unqualified name is searched in temp first", () => {
  const database = model("CREATE TABLE x (a); CREATE TEMP TABLE x (b); DROP TABLE x;");
  assert.deepEqual(
    database.tables.map((table) => table.identity.catalog),
    ["main"],
  );
  assert.deepEqual(located("CREATE TABLE x (a); CREATE TEMP VIEW x AS SELECT 1; DROP TABLE x;"), [
    ["WrongObjectKind", 2],
  ]);
  assert.deepEqual(located("CREATE TABLE a.x (a); CREATE TABLE b.x (a); DROP TABLE x;"), [
    ["IncompatibleChange", 2],
  ]);
});

test("references to a dropped object resolve against the final structure", () => {
  const parent = "CREATE TABLE p (id INTEGER PRIMARY KEY);";
  const holders = `CREATE TABLE c (p REFERENCES p (id));
    CREATE VIEW v AS SELECT id FROM p;
    CREATE TRIGGER g AFTER INSERT ON c BEGIN DELETE FROM p; END;`;
  assert.equal(model(`${parent} ${holders} DROP TABLE p; ${parent}`).triggers!.length, 1);
  const diagnostics = diagnosticsOf(`${parent} ${holders}`, "DROP TABLE p;");
  assert.deepEqual(
    diagnostics.map((item) => [item.code, item.document, item.statement, item.message]),
    [
      [
        "UndeclaredTable",
        0,
        1,
        "CREATE TABLE c: foreign-key parent p is not declared at the end of the script",
      ],
      ["UndeclaredTable", 0, 2, "CREATE VIEW v: table p is not declared at the end of the script"],
      [
        "UndeclaredTable",
        0,
        3,
        "CREATE TRIGGER g: table p is not declared at the end of the script",
      ],
    ],
  );
  // A holder that is itself dropped is not checked.
  model(`${parent} ${holders} DROP TABLE p; DROP VIEW v; DROP TABLE c;`);
  // A view stands for a table in a query, not as a foreign-key parent.
  assert.deepEqual(located(`${parent} ${holders} DROP TABLE p; CREATE VIEW p AS SELECT 1 AS id;`), [
    ["WrongObjectKind", 1],
  ]);
});

test("end resolution follows queries, schemas, WITH names and INDEXED BY", () => {
  const table = "CREATE TABLE p (a); CREATE TABLE q (a); CREATE INDEX i ON q (a);";
  for (const [view, drop, code] of [
    ["SELECT 1 WHERE 1 IN p", "DROP TABLE p", "UndeclaredTable"],
    ["SELECT 1 WHERE EXISTS (SELECT 1 FROM main.p)", "DROP TABLE p", "UndeclaredTable"],
    ["SELECT a FROM q JOIN (SELECT a FROM p) USING (a)", "DROP TABLE p", "UndeclaredTable"],
    ["SELECT a FROM q INDEXED BY i", "DROP INDEX i", "UndeclaredIndex"],
  ] as const) {
    assert.deepEqual(located(`${table} CREATE VIEW v AS ${view}; ${drop};`), [[code, 3]], view);
  }
  assert.deepEqual(
    located(`${table} CREATE VIEW w AS SELECT a FROM p; CREATE VIEW v AS SELECT * FROM w;
      DROP VIEW w;`),
    [["UndeclaredView", 4]],
  );
  model(`${table} CREATE VIEW v AS WITH p AS (SELECT 1) SELECT * FROM p; DROP TABLE p;`);
  // The main view reads main.p, whatever another schema holds.
  model(`${table} CREATE TEMP TABLE p (a); CREATE VIEW v AS SELECT a FROM p; DROP TABLE temp.p;`);
  model(`${table} CREATE TEMP TABLE p (a); CREATE TEMP VIEW v AS SELECT a FROM p; DROP TABLE p;`);
});

test("a failed drop silences later errors on its name", () => {
  assert.deepEqual(located("DROP TABLE x; DROP TABLE x; CREATE VIEW v AS SELECT * FROM x;"), [
    ["UndeclaredTable", 0],
  ]);
});

test("a scratch table in temp is ordinary structure", () => {
  const table = "CREATE TABLE main.t (a);";
  assert.deepEqual(
    model(`${table} CREATE TABLE temp.guard (violations INTEGER CHECK (violations = 0));
      DROP TABLE temp.guard;`),
    model(table),
  );
});
