import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { ParseError } from "@uncutsql/codec";
import type { DiffDiagnostic, SchemaDiffError } from "@uncutsql/core";

import { dialect, schema, toDatabaseSchema } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));
const diagnosticsOf = (sql: string): readonly DiffDiagnostic[] =>
  (Effect.runSync(Effect.flip(toDatabaseSchema(parse(sql)))) as SchemaDiffError).diagnostics;
const found = (sql: string) =>
  diagnosticsOf(sql).map(({ code, message, statement }) => ({ code, message, statement }));

const tables = `CREATE TABLE t (id INTEGER PRIMARY KEY, a, b);
  CREATE TABLE u (x);
  CREATE VIEW v AS SELECT a AS first, b, a + 1 FROM t;`;

const counter = `CREATE TABLE c (id INTEGER PRIMARY KEY AUTOINCREMENT, a);`;

/** The forms that the lowering emits, as it writes them. */
const emitted = [
  `INSERT OR ROLLBACK INTO "main"."u" ("x", "rowid") SELECT "a", "rowid" FROM "main"."t"`,
  `INSERT INTO "u" SELECT 1 FROM "main"."t" WHERE "main"."t"."a" IS NOT NULL LIMIT 1`,
  `INSERT OR ROLLBACK INTO "u" SELECT count(*) FROM "main"."sqlite_schema" WHERE type = 'view' AND name COLLATE NOCASE NOT IN ('v') OR (tbl_name = 't' COLLATE NOCASE AND (type = 'index' AND sql IS NOT NULL))`,
  `INSERT OR ROLLBACK INTO "u" SELECT count(*) FROM "temp"."sqlite_schema" WHERE type = 'trigger'`,
  `INSERT OR ROLLBACK INTO "u" SELECT count(*) FROM pragma_foreign_key_check(NULL, 'main')`,
  `UPDATE "main"."sqlite_sequence" SET "seq" = max(seq, coalesce((SELECT seq FROM "main"."sqlite_sequence" WHERE name = 't' COLLATE NOCASE), 0)) WHERE name = 'c'`,
  `INSERT INTO "main"."sqlite_sequence" ("name", "seq") SELECT 'c', seq FROM "main"."sqlite_sequence" WHERE name = 't' COLLATE NOCASE AND NOT EXISTS (SELECT 1 FROM "main"."sqlite_sequence" WHERE name = 'c')`,
  `SELECT * FROM "main"."v" LIMIT 0`,
];

test("each emitted data form round-trips through parse and format", () => {
  for (const sql of emitted) {
    const ast = parse(`${sql};`);
    const formatted = Effect.runSync(schema.encode(ast));
    assert.deepEqual(parse(formatted), ast, sql);
    assert.equal(Effect.runSync(schema.encode(parse(formatted))), formatted, sql);
  }
});

test("the emitted data forms resolve and leave the structure unchanged", () => {
  const structure = `${tables}${counter}`;
  assert.deepEqual(model(`${structure}${emitted.join(";")};`), model(structure));
});

/** The authored forms of ADR 0046 Decision 1. */
const authored = [
  "DELETE FROM t",
  "DELETE FROM main.t WHERE a > 1 AND b IS NULL",
  "INSERT INTO t VALUES (1, 2, 3)",
  'INSERT INTO t ("a", "b") VALUES (1, 2), (3, 4)',
  "INSERT OR ROLLBACK INTO t (a) VALUES (1)",
  "INSERT OR ABORT INTO t (a) VALUES (1)",
  "INSERT OR FAIL INTO t (a) VALUES (1)",
  "INSERT OR IGNORE INTO t (a) VALUES (1)",
  "INSERT OR REPLACE INTO t (a) SELECT 1",
  "INSERT INTO t DEFAULT VALUES",
  "INSERT INTO t (a) VALUES (1) UNION ALL SELECT 2",
  "UPDATE t SET a = 1, b = a + 1 WHERE id = 3",
  "UPDATE t SET a = u.x FROM u WHERE u.x = t.id",
  "UPDATE t SET a = d.x FROM (SELECT x FROM u) AS d JOIN u ON u.x = d.x WHERE d.x > 0",
  "INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT DO NOTHING",
  "INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT (id) DO NOTHING",
  "INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT (id) WHERE a > 0 DO NOTHING",
  "INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT (id COLLATE NOCASE) DO UPDATE SET a = excluded.a",
  "INSERT INTO t (id, a) SELECT 1, 2 ON CONFLICT (id) DO UPDATE SET a = excluded.a, b = t.b WHERE t.a < excluded.a",
  "INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT (id) DO NOTHING ON CONFLICT DO UPDATE SET a = 0",
];

test("each authored data form round-trips through parse and format", () => {
  for (const sql of authored) {
    const ast = parse(`${sql};`);
    const formatted = Effect.runSync(schema.encode(ast));
    assert.deepEqual(parse(formatted), ast, sql);
    assert.equal(Effect.runSync(schema.encode(parse(formatted))), formatted, sql);
  }
});

test("the authored data forms resolve and leave the structure unchanged", () => {
  assert.deepEqual(model(`${tables}${authored.join(";")};`), model(tables));
});

test("other data forms are not supported yet", () => {
  for (const sql of [
    "INSERT INTO t WITH w AS (SELECT 1) SELECT * FROM w",
    "INSERT INTO t VALUES (1) RETURNING a",
    "INSERT INTO t DEFAULT VALUES RETURNING *",
    "INSERT INTO t (a) VALUES (1) ON CONFLICT DO NOTHING RETURNING a",
    "REPLACE INTO t VALUES (1)",
    "UPDATE OR ROLLBACK t SET a = 1",
    "UPDATE OR REPLACE t SET a = 1",
    "UPDATE t SET a = 1 RETURNING a",
    "DELETE FROM t RETURNING a",
    "WITH w AS (SELECT 1) DELETE FROM t",
    "WITH w AS (SELECT 1) UPDATE t SET a = 1",
    "WITH w AS (SELECT 1) INSERT INTO t SELECT * FROM w",
    "VALUES (1)",
    "WITH w AS (SELECT 1) SELECT * FROM w",
  ]) {
    const error = Effect.runSync(Effect.flip(dialect.parse(`${sql};`)));
    assert.ok(error instanceof ParseError, sql);
    assert.match(error.message, /is not supported yet$/, sql);
  }
});

test("an unknown table or column fails at the statement", () => {
  for (const [sql, code, message] of [
    [
      "INSERT INTO nope SELECT 1",
      "UndeclaredTable",
      "INSERT INTO nope: table nope is not declared",
    ],
    [
      "INSERT INTO u SELECT x FROM nope",
      "UndeclaredTable",
      "INSERT INTO u: table nope is not declared",
    ],
    ["INSERT INTO u (y) SELECT 1", "UndeclaredColumn", "INSERT INTO u: column y is not declared"],
    [
      "INSERT INTO u SELECT y FROM t",
      "UndeclaredColumn",
      "INSERT INTO u: column y is not declared",
    ],
    ["UPDATE nope SET a = 1", "UndeclaredTable", "UPDATE nope: table nope is not declared"],
    ["UPDATE t SET y = 1", "UndeclaredColumn", "UPDATE t: column y is not declared"],
    ["UPDATE t SET a = y", "UndeclaredColumn", "UPDATE t: column y is not declared"],
    [
      "UPDATE t SET a = 1 WHERE u.x",
      "UndeclaredTable",
      "UPDATE t: table u is not named by the query",
    ],
    ["SELECT * FROM temp.t LIMIT 0", "UndeclaredTable", "SELECT: table temp.t is not declared"],
    ["SELECT t.a FROM t AS s", "UndeclaredTable", "SELECT: table t is not named by the query"],
    ["SELECT s.y FROM t AS s", "UndeclaredColumn", "SELECT: column s.y is not declared"],
    [
      "SELECT 1 WHERE EXISTS (SELECT y FROM t)",
      "UndeclaredColumn",
      "SELECT: column y is not declared",
    ],
    ["SELECT 1 FROM t WHERE a IN nope", "UndeclaredTable", "SELECT: table nope is not declared"],
    ["SELECT 1 FROM t JOIN u USING (a)", "UndeclaredColumn", "SELECT: column a is not declared"],
    ["SELECT y FROM v", "UndeclaredColumn", "SELECT: column y is not declared"],
    ["SELECT rowid FROM v", "UndeclaredColumn", "SELECT: column rowid is not declared"],
    [
      "SELECT y FROM (SELECT a FROM t) AS s",
      "UndeclaredColumn",
      "SELECT: column y is not declared",
    ],
    ["SELECT * FROM t INDEXED BY nope", "UndeclaredIndex", "SELECT: index nope is not declared"],
    ["SELECT y FROM sqlite_schema", "UndeclaredColumn", "SELECT: column y is not declared"],
    [
      "SELECT * FROM other.sqlite_schema",
      "UndeclaredTable",
      "SELECT: table other.sqlite_schema is not declared",
    ],
    [
      "SELECT y FROM pragma_foreign_key_check()",
      "UndeclaredColumn",
      "SELECT: column y is not declared",
    ],
  ] as const) {
    assert.deepEqual(found(`${tables}${sql};`), [{ code, message, statement: 3 }], sql);
  }
});

test("names resolve through aliases, subqueries, CTEs, rowids and view columns", () => {
  const structure = `${tables}CREATE TABLE w (k PRIMARY KEY) WITHOUT ROWID;`;
  for (const sql of [
    'SELECT first, b, "a + 1", s.first FROM v AS s',
    "SELECT a AS z FROM t WHERE z > 0 GROUP BY z ORDER BY z",
    "SELECT a FROM t UNION SELECT x FROM u ORDER BY a",
    "SELECT (SELECT x FROM u WHERE x = t.a), oid, t.rowid FROM t",
    "SELECT n FROM (WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT * FROM r)",
    "SELECT d.a FROM (SELECT * FROM t) AS d JOIN u ON u.x = d.a",
    "SELECT value FROM json_each('[]')",
    "UPDATE t SET a = 1 WHERE t.id = 2",
  ]) {
    assert.deepEqual(model(`${structure}${sql};`), model(structure), sql);
  }
  assert.equal(diagnosticsOf(`${structure}SELECT rowid FROM w;`)[0]!.column, "rowid");
});

test("a query on a view resolves the view's body", () => {
  assert.deepEqual(
    found(
      "CREATE VIEW v AS SELECT a FROM later; SELECT * FROM main.v LIMIT 0; CREATE TABLE later (a);",
    ),
    [
      {
        code: "UndeclaredTable",
        message: "SELECT: view v: table later is not declared",
        statement: 1,
      },
    ],
  );
  assert.deepEqual(
    found("CREATE TABLE t (a); CREATE VIEW v AS SELECT y FROM t; SELECT * FROM v;"),
    [
      {
        code: "UndeclaredColumn",
        message: "SELECT: view v: column y is not declared",
        statement: 2,
      },
    ],
  );
  // A view outside temp reads its own schema.
  assert.equal(
    diagnosticsOf("CREATE TEMP TABLE s (a); CREATE VIEW v AS SELECT a FROM s; SELECT * FROM v;")[0]!
      .code,
    "UndeclaredTable",
  );
  model("CREATE TABLE s (a); CREATE TEMP VIEW v AS SELECT a FROM s; SELECT * FROM v;");
});

test("sqlite_sequence resolves once a schema has held an AUTOINCREMENT table", () => {
  const read = "SELECT name, seq FROM sqlite_sequence;";
  model(`${counter}${read} UPDATE main.sqlite_sequence SET seq = 0;`);
  model(`${counter} DROP TABLE c; ${read}`);
  // The compaction pattern, after every AUTOINCREMENT table was dropped.
  model(`CREATE TABLE __sequence_init (id INTEGER PRIMARY KEY AUTOINCREMENT); DROP TABLE __sequence_init;
    DELETE FROM sqlite_sequence; INSERT INTO sqlite_sequence (name, seq) VALUES ('t', 3);`);
  for (const sql of [
    `CREATE TABLE t (id INTEGER PRIMARY KEY); ${read}`,
    `${read}${counter}`,
    `${counter} SELECT * FROM temp.sqlite_sequence;`,
  ]) {
    assert.deepEqual(
      diagnosticsOf(sql).map((item) => item.code),
      ["UndeclaredTable"],
      sql,
    );
  }
});

test("sqlite_schema and pragma_foreign_key_check resolve", () => {
  model(`SELECT type, name, tbl_name, rootpage, sql FROM sqlite_schema;
    SELECT name FROM temp.sqlite_schema;
    SELECT name FROM main.sqlite_schema;
    CREATE TABLE aux.t (a); DROP TABLE aux.t; SELECT name FROM aux.sqlite_schema;
    SELECT "table", rowid, parent, fkid FROM pragma_foreign_key_check;
    SELECT count(*) FROM pragma_foreign_key_check(NULL, 'main');`);
});

test("a data statement after a failed declaration reports nothing more", () => {
  assert.deepEqual(
    diagnosticsOf(`CREATE TABLE t AS SELECT 1; INSERT INTO t (a) SELECT a FROM t;`).map(
      (item) => item.statement,
    ),
    [0],
  );
  assert.deepEqual(
    diagnosticsOf("SELECT * FROM nope; UPDATE nope SET a = 1;").map((item) => item.statement),
    [0],
  );
});

test("the authored forms report an undeclared table or column at the statement", () => {
  for (const [sql, code, message] of [
    ["DELETE FROM nope", "UndeclaredTable", "DELETE FROM nope: table nope is not declared"],
    ["DELETE FROM t WHERE y = 1", "UndeclaredColumn", "DELETE FROM t: column y is not declared"],
    [
      "DELETE FROM t WHERE a IN (SELECT y FROM u)",
      "UndeclaredColumn",
      "DELETE FROM t: column y is not declared",
    ],
    [
      "INSERT INTO nope VALUES (1)",
      "UndeclaredTable",
      "INSERT INTO nope: table nope is not declared",
    ],
    [
      "INSERT INTO nope DEFAULT VALUES",
      "UndeclaredTable",
      "INSERT INTO nope: table nope is not declared",
    ],
    ["INSERT INTO u (y) VALUES (1)", "UndeclaredColumn", "INSERT INTO u: column y is not declared"],
    [
      "INSERT INTO u VALUES ((SELECT y FROM t))",
      "UndeclaredColumn",
      "INSERT INTO u: column y is not declared",
    ],
    [
      "INSERT INTO t (a) VALUES (1) ON CONFLICT (y) DO NOTHING",
      "UndeclaredColumn",
      "INSERT INTO t: column y is not declared",
    ],
    [
      "INSERT INTO t (a) VALUES (1) ON CONFLICT (id) WHERE y > 0 DO NOTHING",
      "UndeclaredColumn",
      "INSERT INTO t: column y is not declared",
    ],
    [
      "INSERT INTO t (a) VALUES (1) ON CONFLICT (id) DO UPDATE SET y = 1",
      "UndeclaredColumn",
      "INSERT INTO t: column y is not declared",
    ],
    [
      "INSERT INTO t (a) VALUES (1) ON CONFLICT (id) DO UPDATE SET a = excluded.y",
      "UndeclaredColumn",
      "INSERT INTO t: column excluded.y is not declared",
    ],
    [
      "INSERT INTO t (a) VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 1 WHERE t.y > excluded.a",
      "UndeclaredColumn",
      "INSERT INTO t: column t.y is not declared",
    ],
    [
      "INSERT INTO t (a) VALUES (1) ON CONFLICT (id) DO UPDATE SET a = nope.a",
      "UndeclaredTable",
      "INSERT INTO t: table nope is not named by the query",
    ],
    ["UPDATE t SET a = 1 FROM nope", "UndeclaredTable", "UPDATE t: table nope is not declared"],
    ["UPDATE t SET a = u.y FROM u", "UndeclaredColumn", "UPDATE t: column u.y is not declared"],
    ["UPDATE t SET y = u.x FROM u", "UndeclaredColumn", "UPDATE t: column y is not declared"],
    [
      "UPDATE t SET a = x FROM u JOIN nope ON nope.k = u.x",
      "UndeclaredTable",
      "UPDATE t: table nope is not declared",
    ],
    ["UPDATE t SET a = 1 WHERE y = 1", "UndeclaredColumn", "UPDATE t: column y is not declared"],
  ] as const) {
    assert.deepEqual(found(`${tables}${sql};`), [{ code, message, statement: 3 }], sql);
  }
});

test("excluded and UPDATE … FROM sources resolve", () => {
  const sql = `INSERT INTO t (id, a) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET a = excluded.a, b = excluded.rowid WHERE excluded.b IS NULL;
    UPDATE t SET a = u.x FROM u WHERE u.x = t.id;
    UPDATE t SET a = x FROM u AS w WHERE w.x = 1;`;
  assert.deepEqual(model(`${tables}${sql}`), model(tables));
});

test("a data statement of a form that changes names is checked at its place in the script", () => {
  assert.deepEqual(
    found("CREATE TABLE t (a); DELETE FROM t WHERE b = 1; ALTER TABLE t ADD COLUMN b;"),
    [
      {
        code: "UndeclaredColumn",
        message: "DELETE FROM t: column b is not declared",
        statement: 1,
      },
    ],
  );
});
