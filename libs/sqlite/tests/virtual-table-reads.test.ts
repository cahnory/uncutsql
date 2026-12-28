// Reads of known virtual tables (ADR 0077 Decisions 7.1, 7.3 and 9.1), compared with node:sqlite
// on tables that hold a row.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DataFlow, SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const setup = `
CREATE VIRTUAL TABLE f5 USING fts5(title, body);
INSERT INTO f5 VALUES ('a word', 'some body');
CREATE VIRTUAL TABLE f4 USING fts4(title, body);
INSERT INTO f4 VALUES ('a word', 'some body');
CREATE VIRTUAL TABLE f3 USING fts3(title, body);
INSERT INTO f3 VALUES ('a word', 'some body');
CREATE VIRTUAL TABLE rt USING rtree(id, x0, x1, +label TEXT);
INSERT INTO rt VALUES (1, 0, 1, 'x');
CREATE VIRTUAL TABLE ri USING rtree_i32(id, x0, x1);
INSERT INTO ri VALUES (1, 0, 1);
CREATE VIRTUAL TABLE st USING dbstat;
CREATE VIRTUAL TABLE v5 USING fts5vocab(f5, row);
CREATE VIRTUAL TABLE a4 USING fts4aux(f4);
CREATE TABLE t (a TEXT, b TEXT);
INSERT INTO t VALUES ('word', 'x');
CREATE VIEW v AS SELECT title, f5 AS h, rank AS r FROM f5;
CREATE VIRTUAL TABLE c5 USING fts5(a, b UNINDEXED, content='');
INSERT INTO c5 (rowid, a, b) VALUES (1, 'word', 'kept');
CREATE VIRTUAL TABLE c5u USING fts5(a, b UNINDEXED, content='', contentless_unindexed=1);
INSERT INTO c5u (rowid, a, b) VALUES (1, 'word', 'kept');
CREATE VIRTUAL TABLE c4 USING fts4(a, b, content='');
INSERT INTO c4 (docid, a, b) VALUES (1, 'word', 'kept');
`;

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const diagnostics = (sql: string) => {
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql))));
  return Result.isFailure(result) ? (result.failure as SchemaDiffError).diagnostics : [];
};
const flows = (sql: string) =>
  Effect.runSync(dialect.toDataFlow!(parse(setup + sql))).slice(parse(setup).length);
const flow = (sql: string) => flows(sql).at(-1) as DataFlow;

/** Runs the statements of `before`, then returns the run of the query `sql`. */
const engine = (sql: string, before = "") => {
  const database = new DatabaseSync(":memory:");
  database.exec(setup + before);
  return () => database.prepare(sql).all();
};

const accepted = (sql: string) => {
  assert.doesNotThrow(engine(sql), sql);
  assert.deepEqual(diagnostics(setup + sql), [], sql);
};

const refused = (sql: string, message: string) => {
  assert.throws(engine(sql), { message }, sql);
  const found = diagnostics(setup + sql);
  assert.deepEqual(
    found.map((item) => [item.code, item.message.endsWith(`: ${message}`)]),
    [["IncompatibleChange", true]],
    `${sql}: ${found.map((item) => item.message).join("; ")}`,
  );
};

const opaqueCondition = (value: DataFlow) =>
  value.rows.shape._tag === "Filtered" && value.rows.shape.condition._tag === "OpaqueCondition";

test("an FTS5 read with MATCH, rank and bm25 is a filtered flow", () => {
  const sql = "SELECT title, rank, bm25(f5) FROM f5 WHERE f5 MATCH 'word' ORDER BY rank";
  accepted(sql);
  const read = flow(sql);
  assert.ok(opaqueCondition(read));
  assert.deepEqual(read.rows.sources, [{ catalog: "main", name: "f5" }]);
  assert.notEqual(read.reads, "every table");
});

test("full-text queries are accepted", () => {
  for (const sql of [
    "SELECT * FROM f5 WHERE title MATCH 'word'",
    "SELECT * FROM f5 WHERE (title) MATCH 'word' AND rank MATCH 'bm25(1.0)'",
    "SELECT * FROM f5 WHERE f5 = 'word'",
    "SELECT * FROM f5 AS x WHERE f5 MATCH 'word' AND x.title MATCH 'word'",
    "SELECT * FROM t, f5 WHERE f5 MATCH t.a",
    "SELECT * FROM t LEFT JOIN f5 ON f5.title MATCH t.a",
    "SELECT * FROM (SELECT title FROM f5) AS s WHERE s.title MATCH 'word'",
    "SELECT * FROM (SELECT f5 AS h FROM f5) WHERE h MATCH 'word'",
    "SELECT * FROM v WHERE h MATCH 'word'",
    "SELECT * FROM v WHERE title MATCH 'word'",
    "WITH c (x) AS (SELECT title FROM f5) SELECT * FROM c WHERE x MATCH 'word'",
    "SELECT * FROM f4 WHERE title MATCH 'word'",
    "SELECT * FROM f3 WHERE f3 MATCH 'word'",
    "SELECT * FROM rt WHERE x0 >= 0",
  ]) {
    accepted(sql);
  }
});

test("the call form reads the table, with as many arguments as hidden columns", () => {
  for (const sql of [
    "SELECT * FROM f5('word')",
    "SELECT title, rank FROM f5('word', 'bm25(1.0)')",
    "SELECT * FROM f5()",
    "SELECT * FROM f4('word', 1, 0)",
    "SELECT * FROM rt()",
  ]) {
    accepted(sql);
  }
  const read = flow("SELECT * FROM f5('word')");
  assert.ok(opaqueCondition(read));
  assert.deepEqual(read.rows.sources, [{ catalog: "main", name: "f5" }]);
  for (const [sql, name, max] of [
    ["SELECT * FROM f5('a', 'b', 'c')", "f5", 2],
    ["SELECT * FROM f4('a', 1, 0, 2)", "f4", 3],
    ["SELECT * FROM rt(1)", "rt", 0],
    ["SELECT * FROM v5('a')", "v5", 0],
  ] as const) {
    refused(sql, `too many arguments on ${name}() - max ${max}`);
  }
});

test("auxiliary functions take the table of their module", () => {
  for (const sql of [
    "SELECT bm25(f5, 1.0), highlight(f5, 0, '[', ']'), snippet(f5, 0, '[', ']', '..', 5) FROM f5 WHERE f5 MATCH 'word'",
    "SELECT matchinfo(f4), offsets(f4), snippet(f4) FROM f4 WHERE f4 MATCH 'word'",
    "SELECT optimize(f3) FROM f3",
    "SELECT bm25(h) FROM v WHERE h MATCH 'word'",
  ]) {
    accepted(sql);
  }
});

test("MATCH and auxiliary functions on another relation are refused", () => {
  for (const sql of [
    "SELECT * FROM t WHERE a MATCH 'word'",
    "SELECT 'a' MATCH 'word'",
    "SELECT * FROM f5 WHERE +title MATCH 'word'",
    "SELECT * FROM f5 WHERE title || '' MATCH 'word'",
    "SELECT * FROM v5 WHERE term MATCH 'word'",
    "SELECT * FROM a4 WHERE term MATCH 'word'",
    "SELECT * FROM (SELECT a FROM t) WHERE a MATCH 'word'",
    "SELECT * FROM (SELECT title FROM f5 UNION ALL SELECT a FROM t) WHERE title MATCH 'word'",
    "SELECT * FROM f4 WHERE docid MATCH 'word'",
  ]) {
    refused(sql, "unable to use function MATCH in the requested context");
  }
  refused("SELECT * FROM f5 WHERE rowid MATCH 'word'", "no query solution");
  for (const [sql, name] of [
    ["SELECT bm25(a) FROM t", "bm25"],
    ["SELECT bm25(f4) FROM f4 WHERE f4 MATCH 'word'", "bm25"],
    ["SELECT highlight(f4, 0, '[', ']') FROM f4 WHERE f4 MATCH 'word'", "highlight"],
    ["SELECT matchinfo(f5) FROM f5 WHERE f5 MATCH 'word'", "matchinfo"],
    ["SELECT offsets(f5) FROM f5 WHERE f5 MATCH 'word'", "offsets"],
    ["SELECT optimize(a) FROM t", "optimize"],
    ["SELECT bm25(1)", "bm25"],
  ] as const) {
    refused(sql, `unable to use function ${name} in the requested context`);
  }
  refused("SELECT offsets(title) FROM f4", "illegal first argument to offsets");
});

test("MATCH on what replay does not know is not refused", () => {
  for (const sql of [
    "CREATE VIRTUAL TABLE u USING unknown_module(a); SELECT * FROM u WHERE a MATCH 'x';",
    "CREATE VIRTUAL TABLE u USING unknown_module(a); SELECT bm25(u) FROM u WHERE u MATCH 'x';",
    "ATTACH ':memory:' AS aux; SELECT * FROM aux.seen WHERE seen MATCH 'x';",
    "SELECT * FROM pragma_table_info('t') WHERE name MATCH 'x';",
    // R*Tree columns take the geometry functions that the application registers.
    "CREATE TABLE u (a); SELECT * FROM rt WHERE id MATCH circle(1);",
  ]) {
    assert.deepEqual(diagnostics(setup + sql), [], sql);
  }
});

test("SELECT * gives the visible columns, and the hidden ones resolve when named", () => {
  accepted("SELECT rowid, rank, f5 FROM f5");
  accepted("SELECT rowid, docid, __langid, f4 FROM f4");
  const created = (sql: string) =>
    Effect.runSync(dialect.toDatabaseSchema(parse(setup + sql)))
      .tables.find((table) => table.name === "made")!
      .columns.map((column) => [column.name, column.dataType]);
  const native = (sql: string) => {
    const database = new DatabaseSync(":memory:");
    database.exec(setup + sql);
    return database
      .prepare("SELECT name, type FROM pragma_table_info('made')")
      .all()
      .map((row) => [row["name"], row["type"] || null]);
  };
  for (const sql of [
    "CREATE TABLE made AS SELECT * FROM f5;",
    "CREATE TABLE made AS SELECT rank, f5, * FROM f5('word');",
    "CREATE TABLE made AS SELECT * FROM rt;",
    "CREATE TABLE made AS SELECT * FROM ri;",
    "CREATE TABLE made AS SELECT docid, f4, __langid, * FROM f4;",
  ]) {
    assert.deepEqual(created(sql), native(sql), sql);
  }
});

test("an insert from a virtual table copies its columns with their domains", () => {
  const copy = flow(
    "CREATE TABLE made (i INTEGER, r REAL, l); INSERT INTO made SELECT id, x0, label FROM rt;",
  );
  const table = { catalog: "main", name: "rt" };
  assert.deepEqual(
    copy.assignments.map((item) => item.value),
    ["id", "x0", "label"].map((column) => ({ _tag: "Column", column, table })),
  );
  assert.deepEqual(copy.rows.shape, { _tag: "Total" });
  const holds = Object.fromEntries(
    copy.domains!.reads.map((item) => [item.column.column, item.holds]),
  );
  assert.deepEqual(holds["id"]!.null, "never");
  assert.deepEqual(holds["x0"]!.values, [{ kind: "real", precision: { digits: 24, radix: 2 } }]);
  // Any value, as a column without a type holds.
  assert.equal(holds["label"]!.values.length, 4);
  const integer = flow("CREATE TABLE made (i INTEGER); INSERT INTO made SELECT x0 FROM ri;");
  assert.deepEqual(integer.domains!.reads[0]!.holds.values, [
    { kind: "integer", maximum: "2147483647", minimum: "-2147483648" },
  ]);
});

test("dbstat stays an opaque access", () => {
  accepted("SELECT name FROM st");
  assert.equal(flow("SELECT name FROM st").reads, "every table");
});

test("a contentless fts5 table reads NULL where it stores nothing", () => {
  accepted("SELECT rowid, a, b FROM c5");
  accepted("SELECT bm25(c5) FROM c5 WHERE c5 MATCH 'word'");
  assert.deepEqual(engine("SELECT a, b FROM c5u")().map(Object.values), [[null, "kept"]]);
  const values = (table: string) =>
    flow(`CREATE TABLE made (a, b); INSERT INTO made SELECT a, b FROM ${table};`).assignments.map(
      (item) => item.value._tag,
    );
  assert.deepEqual(values("c5"), ["Null", "Null"]);
  assert.deepEqual(values("c5u"), ["Null", "Column"]);
});

test("a contentless fts4 table is only read through MATCH, and none of its values", () => {
  for (const sql of [
    "SELECT docid, rowid, c4, __langid FROM c4 WHERE c4 MATCH 'word'",
    "SELECT count(*) FROM c4 WHERE a MATCH 'word'",
    "SELECT matchinfo(c4) FROM c4 WHERE a MATCH 'word'",
    "SELECT x.docid FROM t, c4 AS x WHERE x.c4 MATCH t.a",
  ]) {
    accepted(sql);
  }
  for (const sql of [
    "SELECT * FROM c4",
    "SELECT a FROM c4 WHERE c4 MATCH 'word'",
    "SELECT * FROM c4 WHERE c4 MATCH 'word'",
    "SELECT docid FROM c4",
    "SELECT rowid FROM c4",
    "SELECT count(*) FROM c4",
    "SELECT 1 FROM c4",
    "SELECT docid FROM c4 WHERE c4 MATCH 'word' OR docid = 1",
    "SELECT docid FROM c4('word')",
    "SELECT snippet(c4) FROM c4 WHERE c4 MATCH 'word'",
    "SELECT offsets(c4) FROM c4 WHERE c4 MATCH 'word'",
    "SELECT * FROM t WHERE EXISTS (SELECT 1 FROM c4)",
  ]) {
    refused(sql, "SQL logic error");
  }
});

test("a column change is not refused by the run-time reads of a view or trigger body", () => {
  const views: [string, string][] = [
    ["CREATE VIEW w AS SELECT docid, c4 FROM c4;", "SQL logic error"],
    [
      "CREATE VIEW w AS SELECT a FROM t WHERE a MATCH 'x';",
      "unable to use function MATCH in the requested context",
    ],
    ["CREATE VIEW w AS SELECT title FROM f5 WHERE rowid MATCH 'x';", "no query solution"],
    ["CREATE VIEW w AS SELECT offsets(title) AS r FROM f4;", "illegal first argument to offsets"],
    ["CREATE VIEW w AS SELECT title FROM f5('a', 'b', 'c');", "too many arguments on f5() - max 2"],
  ];
  const bodies = [
    ...views.map(([body]) => body),
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT a FROM t WHERE a MATCH 'x'; END;",
  ];
  for (const body of bodies) {
    for (const alter of ["ALTER TABLE o DROP COLUMN y;", "ALTER TABLE o RENAME COLUMN y TO z;"]) {
      const sql = `CREATE TABLE o (x, y); ${body} ${alter}`;
      assert.doesNotThrow(() => new DatabaseSync(":memory:").exec(setup + sql), sql);
      assert.deepEqual(diagnostics(setup + sql), [], sql);
    }
  }
  // A query through the view still runs it, so SQLite and replay refuse it.
  for (const [body, message] of views) {
    assert.throws(engine("SELECT * FROM w", body), { message }, body);
    assert.deepEqual(
      diagnostics(`${setup}${body} SELECT * FROM w;`).map((item) => [
        item.code,
        item.message.endsWith(`: ${message}`),
      ]),
      [["IncompatibleChange", true]],
      body,
    );
  }
  // A column that the view reads must still resolve.
  const dependent = "CREATE TABLE o (x, y); CREATE VIEW w AS SELECT y FROM o WHERE y MATCH 'x';";
  assert.throws(() =>
    new DatabaseSync(":memory:").exec(setup + dependent + " ALTER TABLE o DROP COLUMN y;"),
  );
  assert.deepEqual(
    diagnostics(`${setup}${dependent} ALTER TABLE o DROP COLUMN y;`).map((item) => item.code),
    ["DependentObject"],
  );
});

test("views, temp triggers and CREATE TABLE AS follow the same rules", () => {
  // SQLite creates the view and fails at the read, as replay does.
  const view = "CREATE VIEW w AS SELECT a FROM t WHERE a MATCH 'x';";
  assert.throws(engine("SELECT * FROM w", view), {
    message: "unable to use function MATCH in the requested context",
  });
  assert.deepEqual(
    diagnostics(`${setup}${view} SELECT * FROM w;`).map((item) => item.code),
    ["IncompatibleChange"],
  );
  assert.deepEqual(diagnostics(`${setup}CREATE VIEW w AS SELECT a FROM c4;`), []);
  accepted("SELECT * FROM v");
  assert.equal(
    diagnostics(`${setup}CREATE TABLE made AS SELECT a FROM c4;`)[0]!.code,
    "IncompatibleChange",
  );
  assert.deepEqual(
    diagnostics(
      `${setup}CREATE TEMP TRIGGER g AFTER INSERT ON t BEGIN SELECT title FROM f5 WHERE f5 MATCH new.a; END;`,
    ),
    [],
  );
});
