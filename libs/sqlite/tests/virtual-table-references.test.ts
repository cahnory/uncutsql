// The tables that module arguments name (ADR 0077 Decision 7.2), compared with node:sqlite.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DataFlow, SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const diagnostics = (sql: string) => {
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql))));
  return Result.isFailure(result) ? (result.failure as SchemaDiffError).diagnostics : [];
};
const flow = (setup: string, sql: string) =>
  Effect.runSync(dialect.toDataFlow!(parse(setup + sql))).at(-1) as DataFlow;

/** Runs the script on the engine, then returns the run of the last statement. */
const engine = (setup: string, sql: string) => {
  const database = new DatabaseSync(":memory:");
  database.exec(setup);
  return () => database.prepare(sql).all();
};

const found = (sql: string) => diagnostics(sql).map(({ code, message }) => `${code}: ${message}`);

/** The engine and replay refuse the last statement with the same message. */
const mirrored = (setup: string, sql: string, code: string, message: string) => {
  assert.throws(engine(setup, sql), { message }, sql);
  const list = diagnostics(setup + sql);
  assert.deepEqual(
    list.map((item) => [item.code, item.message.endsWith(`: ${message}`)]),
    [[code, true]],
    `${sql}: ${found(setup + sql).join("; ")}`,
  );
};

const accepted = (setup: string, sql: string) => {
  assert.doesNotThrow(engine(setup, sql), sql);
  assert.deepEqual(diagnostics(setup + sql), [], sql);
};

const source = (table: string) => `CREATE TABLE ${table}(id INTEGER PRIMARY KEY, a, b);
INSERT INTO ${table} VALUES (1, 'word', 'x');
`;
const fts5 = "CREATE VIRTUAL TABLE f USING fts5(a, content=src, content_rowid=id);\n";
const fts4 = "CREATE VIRTUAL TABLE f USING fts4(a, content=src);\n";

test("fts5vocab and fts4aux look their table up at each read", () => {
  for (const [other, message] of [
    ["", "main.nope"],
    ["CREATE TABLE nope(a);\n", "main.nope"],
    ["CREATE VIRTUAL TABLE nope USING fts4(a);\n", "main.nope"],
    ["CREATE VIRTUAL TABLE temp.nope USING fts5(a);\n", "main.nope"],
  ] as const) {
    const setup = `${other}CREATE VIRTUAL TABLE v USING fts5vocab(nope, row);\n`;
    accepted(setup, "SELECT 1;");
    mirrored(setup, "SELECT * FROM v;", "UndeclaredTable", `no such fts5 table: ${message}`);
  }
  mirrored(
    "CREATE VIRTUAL TABLE nope USING fts5(a); CREATE VIRTUAL TABLE temp.v USING fts5vocab(nope, row);\n",
    "SELECT * FROM v;",
    "UndeclaredTable",
    "no such fts5 table: temp.nope",
  );
  accepted(
    "CREATE VIRTUAL TABLE nope USING fts5(a); CREATE VIRTUAL TABLE temp.v USING fts5vocab(main, nope, row);\n",
    "SELECT * FROM v;",
  );
  accepted(
    "CREATE VIRTUAL TABLE v USING fts5vocab(nope, row); CREATE VIRTUAL TABLE nope USING fts5(a);\n",
    "SELECT * FROM v;",
  );
  for (const other of ["", "CREATE VIRTUAL TABLE nope USING fts5(a);\n"]) {
    const setup = `${other}CREATE VIRTUAL TABLE v USING fts4aux(nope);\n`;
    accepted(setup, "SELECT 1;");
    mirrored(setup, "SELECT * FROM v;", "UndeclaredTable", "SQL logic error");
  }
  accepted(
    "CREATE VIRTUAL TABLE nope USING fts3(a); CREATE VIRTUAL TABLE v USING fts4aux(nope);\n",
    "SELECT * FROM v;",
  );
  // A view over the missing table is created, and refused where it is read.
  const view =
    "CREATE VIRTUAL TABLE v USING fts5vocab(nope, row); CREATE VIEW w AS SELECT * FROM v;\n";
  accepted(view, "SELECT 1;");
  mirrored(view, "SELECT * FROM w;", "UndeclaredTable", "no such fts5 table: main.nope");
});

test("a read of external content needs the source and its columns", () => {
  mirrored(fts5, "SELECT * FROM f;", "UndeclaredTable", "no such table: main.src");
  mirrored(fts4, "SELECT * FROM f;", "UndeclaredTable", "SQL logic error");
  mirrored(
    `CREATE TEMP TABLE src(id, a);\n${fts5}`,
    "SELECT * FROM f;",
    "UndeclaredTable",
    "no such table: main.src",
  );
  for (const [other, column] of [
    ["CREATE TABLE src(id INTEGER PRIMARY KEY, b);\n", "a"],
    ["CREATE TABLE src(a);\n", "id"],
  ] as const) {
    mirrored(other + fts5, "SELECT * FROM f;", "UndeclaredColumn", `no such column: T.${column}`);
  }
  mirrored(
    "CREATE TABLE b(a); CREATE VIEW src AS SELECT a FROM b;\n" + fts4,
    "SELECT * FROM f;",
    "UndeclaredColumn",
    "SQL logic error",
  );
  mirrored(
    "CREATE TABLE src(k PRIMARY KEY, a) WITHOUT ROWID;\n" + fts4,
    "SELECT * FROM f;",
    "UndeclaredColumn",
    "SQL logic error",
  );
  mirrored(
    "CREATE TABLE src(a);\nCREATE VIRTUAL TABLE f USING fts4(a, content=src, languageid=l);\n",
    "SELECT * FROM f;",
    "UndeclaredColumn",
    "SQL logic error",
  );
  mirrored(
    "CREATE VIRTUAL TABLE f USING fts5(a, content=g); CREATE VIRTUAL TABLE g USING fts5(a, content=f);\n",
    "SELECT * FROM f;",
    "IncompatibleChange",
    "recursively defined fts5 content table",
  );
});

test("a table, a view and a virtual table may be the source", () => {
  for (const other of [
    source("src"),
    "CREATE TABLE b(id, a); CREATE VIEW src AS SELECT * FROM b;\n",
    "CREATE VIRTUAL TABLE src USING fts5(id, a);\n",
  ]) {
    accepted(other + fts5, "SELECT * FROM f;");
  }
});

test("by design, writes and MATCH without the source are refused", () => {
  for (const fts of [fts5, fts4]) {
    for (const sql of [
      "INSERT INTO f(rowid, a) VALUES (2, 'y');",
      "INSERT INTO f(f) VALUES ('optimize');",
      "SELECT rowid FROM f WHERE f MATCH 'x';",
    ]) {
      // SQLite accepts it, and the next read fails.
      assert.doesNotThrow(engine(fts, sql), sql);
      assert.throws(engine(fts + sql, "SELECT * FROM f;"));
      assert.deepEqual(
        diagnostics(fts + sql).map((item) => item.code),
        ["UndeclaredTable"],
        sql,
      );
    }
  }
});

test("the source and the columns it names cannot change while the FTS table exists", () => {
  for (const [fts, sql] of [
    [fts5, "DROP TABLE src;"],
    [fts5, "ALTER TABLE src RENAME TO s2;"],
    [fts5, "ALTER TABLE src DROP COLUMN a;"],
    [fts5, "ALTER TABLE src RENAME COLUMN a TO c;"],
    [fts5, "ALTER TABLE src RENAME COLUMN id TO c;"],
    [fts4, "DROP TABLE src;"],
    [fts4, "ALTER TABLE src RENAME COLUMN a TO c;"],
  ] as const) {
    const setup = source("src") + fts;
    // SQLite accepts it and breaks the table.
    assert.doesNotThrow(engine(setup, sql), sql);
    assert.throws(engine(setup + sql, "SELECT * FROM f;"), sql);
    const list = diagnostics(setup + sql);
    assert.deepEqual(
      list.map((item) => [item.code, /virtual table f reads/.test(item.message)]),
      [["DependentObject", true]],
      sql,
    );
    accepted(`${setup}DROP TABLE f;\n`, sql);
  }
  accepted(source("src") + fts5, "ALTER TABLE src DROP COLUMN b;");
  accepted(source("src") + fts5, "ALTER TABLE src RENAME COLUMN a TO A;");
  accepted(`${source("src")}${fts5}DROP TABLE f; ALTER TABLE src RENAME COLUMN a TO c;\n`, fts5);
  assert.deepEqual(
    diagnostics(`CREATE VIEW src AS SELECT 1 AS id, 2 AS a;\n${fts5}DROP VIEW src;`).map(
      (item) => item.code,
    ),
    ["DependentObject"],
  );
});

test("a rollback, temp and attached schemas follow the state", () => {
  const setup = source("src");
  accepted(`${setup}BEGIN; ${fts5} ROLLBACK;\n`, "DROP TABLE src;");
  accepted(`${setup}CREATE TEMP TABLE src(a);\n${fts5}`, "DROP TABLE temp.src;");
  assert.deepEqual(
    diagnostics(`${setup}${fts5}BEGIN; DROP TABLE f; ROLLBACK; DROP TABLE src;`).map(
      (item) => item.code,
    ),
    ["DependentObject"],
  );
  // The source may be in the unknown part of an attached database.
  const attached = "ATTACH 'x.db' AS x; CREATE VIRTUAL TABLE x.f USING fts5(a, content=src);";
  assert.deepEqual(diagnostics(`${attached} SELECT * FROM x.f; DROP TABLE x.src;`), []);
});

test("flows of an external-content table list the source among their reads", () => {
  const setup = source("src") + fts5 + "CREATE TABLE t(a);\n";
  for (const sql of [
    "SELECT a FROM f WHERE f MATCH 'word';",
    "INSERT INTO t SELECT a FROM f;",
    "INSERT INTO f(rowid, a) VALUES (2, 'y');",
    "UPDATE f SET a = 'z' WHERE rowid = 1;",
    "DELETE FROM f WHERE rowid = 1;",
  ]) {
    const { reads } = flow(setup, sql);
    assert.notEqual(reads, "every table", sql);
    const columns = (reads as Exclude<DataFlow["reads"], string>)
      .filter((item) => item.table.name === "src")
      .map((item) => item.column);
    assert.deepEqual(columns.toSorted(), ["a", "id"], sql);
  }
});
