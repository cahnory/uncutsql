import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { NotModelledYet, SchemaDiffError } from "@uncutsql/core";
import type { DataFlow, StatementFlow, StructureFlow } from "@uncutsql/core";

import { createTableStatement, dialect, schema, sqlQuery, toDatabaseSchema } from "../src/index.ts";
const decode = (sql: string) => Effect.runSync(createTableStatement.decode(sql));

test("CREATE TABLE AS preserves data and inferred column names and affinities", () => {
  for (const source of [
    "CREATE TABLE result AS SELECT 1+2, 'a', CAST(1 AS TEXT), ((3*4))",
    "CREATE TABLE result AS SELECT a, a+1, length(b), a COLLATE BINARY FROM input",
    "CREATE TABLE result AS SELECT * FROM input",
    "CREATE TABLE result AS SELECT LiKeLy ( a ), UnLiKeLy( a ), LiKeLiHoOd (a,  0.5), likely(a) AS kept FROM input",
    "CREATE TABLE result AS SELECT * FROM (SELECT LiKeLy ( a ) FROM input)",
    "CREATE TABLE result AS SELECT * FROM (SELECT a COLLATE BINARY FROM input)",
    "CREATE TABLE result AS WITH x AS (SELECT a COLLATE BINARY FROM input) SELECT * FROM x",
    'CREATE TABLE result AS WITH x AS (SELECT LiKeLy ( a ), a FROM input) SELECT x."LiKeLy ( a )", UnLiKeLy ( a ) FROM x',
    "CREATE TABLE result AS SELECT 1 STRICT",
    "CREATE TABLE IF NOT EXISTS main.result AS VALUES(1,'a'),(2,'b')",
    "CREATE TEMPORARY TABLE result AS WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<3) SELECT v FROM n",
    "CREATE TABLE result AS SELECT 1+2 UNION SELECT 4+5",
    'CREATE TABLE result AS SELECT "1+2" FROM (SELECT 1+2)',
  ]) {
    const ast = decode(source);
    assert.equal(ast._tag, "CreateTableAs");
    const rendered = Effect.runSync(createTableStatement.encode(ast));
    assert.deepEqual(decode(rendered), ast);
    const snapshot = (sql: string) => {
      const db = new DatabaseSync(":memory:");
      try {
        db.exec(
          "CREATE TABLE input(a INTEGER, b TEXT); INSERT INTO input VALUES(1,'abc'),(2,'xy')",
        );
        db.exec(sql);
        return [
          db.prepare("PRAGMA table_info(result)").all(),
          db.prepare("SELECT * FROM result").all(),
        ];
      } finally {
        db.close();
      }
    };
    assert.deepEqual(snapshot(rendered), snapshot(source), source);
  }
});

test("query formatting preserves unaliased expression column names", () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const source of [
      "SELECT 1+2, ((3*4)), /*lead*/ 5+6",
      'SELECT "1+2" FROM (SELECT 1+2)',
      "WITH x AS (SELECT 1+2) SELECT * FROM x",
    ]) {
      const ast = Effect.runSync(sqlQuery.decode(source));
      const rendered = Effect.runSync(sqlQuery.encode(ast));
      assert.deepEqual(Effect.runSync(sqlQuery.decode(rendered)), ast);
      assert.deepEqual(db.prepare(rendered).all(), db.prepare(source).all());
    }
  } finally {
    db.close();
  }
});

test("AS queries round-trip in schemas", () => {
  const ast = Effect.runSync(
    schema.decode("CREATE TABLE input(a); CREATE TABLE result AS SELECT * FROM input;"),
  );
  assert.deepEqual(Effect.runSync(schema.decode(Effect.runSync(schema.encode(ast)))), ast);
});

const setup = [
  "CREATE TABLE t(a INTEGER PRIMARY KEY, b TEXT, c NUMERIC, d REAL, e BLOB, f, G varchar(10), h DECIMAL(5,2))",
  "CREATE VIEW v AS SELECT a, b+1 AS bb, c FROM t",
  "CREATE TABLE u(a INT, z UNSIGNED BIG INT)",
  "CREATE TABLE s(x ANY, y INTEGER, w TEXT) STRICT",
  "CREATE TEMP VIEW tv AS SELECT d AS dd, a FROM t",
].join(";\n");

const replayed = (sql: string, side: "after" | "before" = "after") =>
  Effect.runSync(Effect.result(toDatabaseSchema(Effect.runSync(schema.decode(sql)), side)));

/** The name and declared type of each column that the statement gives `r`, replayed and run. */
const columnsOfR = (select: string, prefix = "CREATE TABLE") => {
  const sql = `${setup};\n${prefix} r AS ${select};`;
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(sql);
    const run = db.prepare("PRAGMA table_xinfo(r)").all() as { name: string; type: string }[];
    const result = replayed(sql);
    assert.ok(Result.isSuccess(result), select);
    const model = result.success.tables.find((table) => table.name === "r")!;
    return {
      native: run.map((column) => [column.name, column.type]),
      replayed: model.columns.map((column) => [column.name, column.dataType ?? ""]),
    };
  } finally {
    db.close();
  }
};

test("CREATE TABLE AS gives the columns and declared types that SQLite writes", () => {
  for (const select of [
    "SELECT a, b FROM t",
    "SELECT * FROM t WHERE a > 0",
    "SELECT * FROM t",
    "SELECT a, a, b AS a, 1+1, 'x', 5 FROM t",
    "SELECT CAST(a AS TEXT), CAST(b AS DECIMAL(3)), CAST(a AS BLOB), -a, +a, a COLLATE NOCASE, likely(a) FROM t",
    "SELECT unlikely(a), likelihood(a, 0.5), a+0 FROM t",
    "SELECT (a), ((b)), (a) COLLATE NOCASE FROM t",
    "SELECT * FROM v",
    "SELECT * FROM tv",
    "SELECT x.*, u.a FROM (SELECT a, b, 1 AS q FROM t) x, u",
    "SELECT (SELECT g FROM t), (SELECT 1), a IS NULL, coalesce(a, b), max(a), count(*) FROM t",
    "SELECT (SELECT a FROM t WHERE t.a = x.z) FROM u x",
    "SELECT a FROM t UNION SELECT a FROM t",
    "SELECT b FROM t UNION ALL SELECT b FROM t",
    "SELECT a FROM t INTERSECT SELECT a FROM t",
    "SELECT a FROM t EXCEPT SELECT a FROM t",
    "SELECT 1 UNION SELECT 2",
    "VALUES (1, 'a'), (2, 'b')",
    "SELECT * FROM t JOIN u USING (a)",
    "SELECT * FROM t NATURAL JOIN u",
    "SELECT t.a, u.z FROM t LEFT JOIN u ON t.a = u.a",
    'SELECT a AS "x y", b "" FROM t',
    'SELECT G, g, "G" FROM t',
    'SELECT 1 AS "a:1", 2 AS "a:1", 3 AS a, 4 AS a, 5 AS a',
    "SELECT a, a, a, a, a FROM t",
    "WITH c AS (SELECT 1 AS x) SELECT x FROM c",
    "WITH c(p, q) AS (SELECT a, b FROM t) SELECT * FROM c",
    "WITH RECURSIVE n(v) AS (VALUES (1) UNION ALL SELECT v+1 FROM n WHERE v < 3) SELECT v FROM n",
    "SELECT x, y, w FROM s",
    "SELECT DISTINCT b FROM t ORDER BY b LIMIT 1",
    "SELECT b, max(a) FROM t GROUP BY b",
  ]) {
    const { native, replayed } = columnsOfR(select);
    assert.deepEqual(replayed, native, select);
  }
  for (const prefix of [
    "CREATE TEMP TABLE",
    "CREATE TABLE IF NOT EXISTS",
    "CREATE TEMPORARY TABLE IF NOT EXISTS",
  ]) {
    const { native, replayed } = columnsOfR("SELECT a, b, d FROM t", prefix);
    assert.deepEqual(replayed, native, prefix);
  }
});

test("CREATE TABLE AS names repeated columns that end or start with a colon as SQLite does", () => {
  const select = `SELECT 1 AS "a:", 2 AS "a:", 3 AS ":5", 4 AS ":5"`;
  const { native, replayed } = columnsOfR(select);
  assert.deepEqual(replayed, native, select);
  assert.deepEqual(
    native.map(([name]) => name),
    ["a:", "a:1", ":5", ":1"],
  );
});

test("CREATE TABLE AS declares an ordinary table without keys, defaults or collations", () => {
  const result = replayed(`${setup};\nCREATE TABLE main.r AS SELECT a, b FROM t;`);
  assert.ok(Result.isSuccess(result));
  const table = result.success.tables.find((item) => item.name === "r")!;
  assert.deepEqual(table.constraints, []);
  assert.deepEqual(table.options, {});
  assert.ok(table.columns.every((column) => column.constraints.length === 0));
  const temporary = replayed(`${setup};\nCREATE TEMP TABLE r AS SELECT a FROM t;`);
  assert.ok(Result.isSuccess(temporary));
  assert.equal(
    temporary.success.tables.find((item) => item.name === "r")?.identity.catalog,
    "temp",
  );
});

test("CREATE TABLE AS IF NOT EXISTS over an equal table has no effect, over another one is ignored", () => {
  const equal = replayed(
    `${setup};\nCREATE TABLE r(a INT, b TEXT);\nCREATE TABLE IF NOT EXISTS r AS SELECT a, b FROM t;`,
  );
  assert.ok(Result.isSuccess(equal));
  const different = replayed(
    `${setup};\nCREATE TABLE r(a INT, b INT);\nCREATE TABLE IF NOT EXISTS r AS SELECT a, b FROM t;`,
  );
  assert.ok(Result.isFailure(different));
  assert.ok(different.failure instanceof SchemaDiffError);
  assert.deepEqual(
    different.failure.diagnostics.map((item) => [item.code, item.statement]),
    [["IgnoredIfNotExists", 6]],
  );
});

test("CREATE TABLE AS needs a free name and a query that resolves", () => {
  const taken = replayed(`${setup};\nCREATE TABLE r(a INT);\nCREATE TABLE r AS SELECT a FROM t;`);
  assert.ok(Result.isFailure(taken));
  assert.ok(taken.failure instanceof SchemaDiffError);
  assert.equal(taken.failure.diagnostics[0]!.statement, 6);
  const missing = replayed(`${setup};\nCREATE TABLE r AS SELECT a FROM nowhere;\nSELECT * FROM r;`);
  assert.ok(Result.isFailure(missing));
  assert.ok(missing.failure instanceof SchemaDiffError);
  assert.deepEqual(
    missing.failure.diagnostics.map((item) => [item.code, item.statement]),
    [["UndeclaredTable", 5]],
  );
  const column = replayed(`${setup};\nCREATE TABLE r AS SELECT nope FROM t;`);
  assert.ok(Result.isFailure(column));
  assert.ok(column.failure instanceof SchemaDiffError);
  assert.equal(column.failure.diagnostics[0]!.code, "UndeclaredColumn");
});

test("CREATE TABLE AS refuses a column whose name or type SQLite alone derives", () => {
  for (const [select, reason] of [
    ["SELECT rowid FROM u", "the column reference rowid"],
    ["SELECT true FROM t", "the name of column 1"],
    ["SELECT a FROM t UNION SELECT 1", "the type of column a of a compound query"],
    ["SELECT * FROM t RIGHT JOIN u USING (a)", "the columns of a RIGHT or FULL JOIN"],
    ["SELECT * FROM sqlite_schema", "the columns of sqlite_schema"],
    ["SELECT * FROM pragma_table_info('t')", "the columns of the table-valued function"],
    ["SELECT 1 AS a, 2 AS a, 3 AS a, 4 AS a, 5 AS a, 6 AS a", "the name of column a"],
  ] as const) {
    const result = replayed(`${setup};\nCREATE TABLE r AS ${select};`);
    assert.ok(Result.isFailure(result), select);
    assert.ok(result.failure instanceof SchemaDiffError);
    const [diagnostic] = result.failure.diagnostics;
    assert.equal(diagnostic!.code, NotModelledYet, select);
    assert.match(diagnostic!.message, /^CREATE TABLE main\.r AS: .* is not supported yet$/, select);
    assert.ok(diagnostic!.message.includes(reason), diagnostic!.message);
  }
});

test("AS cannot be mixed with explicit columns or table options", () => {
  for (const sql of [
    "CREATE TABLE t AS",
    "CREATE TABLE t(a) AS SELECT 1",
    "CREATE TABLE t AS SELECT 1 AS value STRICT",
    "CREATE TABLE t AS (SELECT 1)",
    "CREATE TABLE t AS SELECT 1 WITHOUT ROWID",
  ]) {
    assert.ok(
      Result.isFailure(Effect.runSync(Effect.result(createTableStatement.decode(sql)))),
      sql,
    );
  }
});

test("previous CREATE TABLE AS fixture", () => {
  const source = readFileSync(
    new URL("./fixtures/previous/create-table-as/29_create_as_select.sql", import.meta.url),
    "utf8",
  );
  const ast = decode(source);
  const rendered = Effect.runSync(createTableStatement.encode(ast));
  assert.deepEqual(decode(rendered), ast);
  const execute = (sql: string) => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(sql);
      return [db.prepare("PRAGMA table_info(t)").all(), db.prepare("SELECT * FROM t").all()];
    } finally {
      db.close();
    }
  };
  assert.deepEqual(execute(rendered), execute(source));
});

test("CREATE TABLE AS lowers to the new table, then an insert from its query", () => {
  const flows = (sql: string) =>
    Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));
  const [, created, inserted, ignored, temporary, copied] = flows(
    [
      "CREATE TABLE t(a INTEGER, b TEXT)",
      "CREATE TABLE copy AS SELECT a, b FROM t",
      "CREATE TABLE IF NOT EXISTS copy AS SELECT a, b FROM t",
      "CREATE TEMP TABLE c2 AS WITH c AS (SELECT 1 AS x) SELECT x FROM c",
    ].join(";\n"),
  ) as [StatementFlow, ...StatementFlow[]];
  assert.deepEqual(
    [created!, inserted!].map((flow) => [flow._tag, flow.statement]),
    [
      ["StructureFlow", 1],
      ["DataFlow", 1],
    ],
  );
  assert.deepEqual((created as StructureFlow).steps, [
    {
      _tag: "TableCreated",
      columns: [
        { column: "a", content: { _tag: "Null" } },
        { column: "b", content: { _tag: "Null" } },
      ],
      table: { catalog: "main", name: "copy" },
    },
  ]);
  const insert = inserted as DataFlow;
  assert.equal(insert.write, "insert");
  assert.deepEqual(insert.target, { catalog: "main", name: "copy" });
  assert.deepEqual(
    insert.assignments.map(({ column, value }) => [column, value._tag]),
    [
      ["a", "Column"],
      ["b", "Column"],
    ],
  );
  assert.deepEqual(insert.rows.sources, [{ catalog: "main", name: "t" }]);
  // IF NOT EXISTS over the table that exists has no effect and no rows.
  assert.deepEqual([ignored!._tag, (ignored as StructureFlow).steps], ["StructureFlow", []]);
  assert.equal(temporary!.statement, 3);
  assert.deepEqual((temporary as StructureFlow).steps[0], {
    _tag: "TableCreated",
    columns: [{ column: "x", content: { _tag: "Null" } }],
    table: { catalog: "temp", name: "c2" },
  });
  assert.deepEqual((copied as DataFlow).target, { catalog: "temp", name: "c2" });
});
