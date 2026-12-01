import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { checkScript, splitScript } from "@uncutsql/duckdb-driver";

const split = (sql: string) => Effect.runSync(splitScript(sql)).map(({ sql }) => sql);
const body = (sql: string) => Effect.runSync(checkScript(sql));
const error = (sql: string) => {
  const failure = Effect.runSync(Effect.flip(checkScript(sql)));
  assert.equal(failure._tag, "DuckdbExecutionError");
  return failure;
};
const failure = (sql: string): string => error(sql).message;
const wrap = (...statements: string[]) => ["BEGIN;", ...statements, "COMMIT;"].join("\n");

test("splitting keeps semicolons inside strings, quoted names and comments", () => {
  assert.deepEqual(
    split(
      "SELECT 'a;b', 'it''s;' ; SELECT \"x;\"\"y\", `p;``q` FROM t -- c;\n; /* a; */ SELECT 1 # x",
    ),
    ["SELECT 'a;b', 'it''s;'", 'SELECT "x;""y", `p;``q` FROM t', "SELECT 1 # x"],
  );
});

test("splitting numbers statements from 1 and skips empty ones", () => {
  assert.deepEqual(Effect.runSync(splitScript(";; BEGIN ;; COMMIT")), [
    { number: 1, sql: "BEGIN" },
    { number: 2, sql: "COMMIT" },
  ]);
  assert.deepEqual(Effect.runSync(splitScript("  -- only a comment\n")), []);
});

test("a word ending in e, a positional parameter and a $ inside a word are not refused", () => {
  assert.deepEqual(split("SELECT note'x;y'; SELECT $1; SELECT a$b"), [
    "SELECT note'x;y'",
    "SELECT $1",
    "SELECT a$b",
  ]);
});

test("unterminated tokens, nested or unclosed comments, e'' strings and dollar quotes are errors", () => {
  for (const [sql, reason, statement] of [
    ["BEGIN; SELECT 'a; COMMIT;", "unterminated string literal", 2],
    ['BEGIN; SELECT "a; COMMIT;', "unterminated quoted identifier", 2],
    ["BEGIN; SELECT `a; COMMIT;", "unterminated backtick identifier", 2],
    ["BEGIN; /* a /* b */ */ COMMIT;", "nested block comment", 2],
    ["BEGIN; /* a COMMIT;", "unterminated block comment", 2],
    ["BEGIN; SELECT e'a'; COMMIT;", "e'…' strings are not supported", 2],
    ["BEGIN; SELECT E'a'; COMMIT;", "e'…' strings are not supported", 2],
    ["BEGIN; SELECT $$a$$; COMMIT;", "dollar-quoted strings are not supported", 2],
    ["BEGIN; SELECT $tag$a$tag$; COMMIT;", "dollar-quoted strings are not supported", 2],
  ] as const) {
    const found = error(sql);
    assert.match(
      found.message,
      new RegExp(`Invalid migration script: statement ${statement}: ${reason}`),
      sql,
    );
    assert.equal(found.statementNumber, statement, sql);
    assert.match(Effect.runSync(Effect.flip(splitScript(sql))).message, new RegExp(reason));
  }
});

test("checkScript skips the CLI header lines and returns only the body statements", () => {
  const file = [
    `-- uncutsql-chain v1 root ${"a".repeat(64)}`,
    '-- uncutsql-decisions: {"decisions":[]}',
    "-- uncutsql-down v1",
    "-- | BEGIN;",
    "-- | DROP TABLE main.t;",
    "-- | COMMIT;",
    "-- uncutsql-up",
    "-- WARNING: Dropping table main.audit removes all its data.",
    wrap("CREATE TABLE main.t (id INTEGER);", "CREATE INDEX t_id ON main.t (id);"),
  ].join("\n");
  assert.deepEqual(body(file), [
    { number: 2, sql: "CREATE TABLE main.t (id INTEGER)" },
    { number: 3, sql: "CREATE INDEX t_id ON main.t (id)" },
  ]);
  assert.deepEqual(body("begin;\ncommit"), []);
});

test("the envelope is exactly BEGIN first and COMMIT last", () => {
  for (const sql of [
    "",
    "CREATE SCHEMA app;",
    "CREATE SCHEMA app; BEGIN; COMMIT;",
    "BEGIN TRANSACTION; COMMIT;",
    "START TRANSACTION; COMMIT;",
  ]) {
    assert.match(failure(sql), /must start with exactly BEGIN/, sql);
  }
  for (const sql of [
    "BEGIN;",
    "BEGIN; CREATE SCHEMA app;",
    "BEGIN; COMMIT; CREATE SCHEMA app;",
    "BEGIN; END;",
    "BEGIN; ROLLBACK;",
    "BEGIN; COMMIT TRANSACTION;",
  ]) {
    assert.match(failure(sql), /must end with exactly COMMIT/, sql);
  }
});

test("the allowlist accepts the forms of Decision 3, the copy forms and Decision 4's guards", () => {
  const statements = [
    "CREATE SCHEMA app",
    "DROP SCHEMA app",
    "CREATE TABLE main.t (\n  id INTEGER\n)",
    'CREATE TABLE IF NOT EXISTS "main".t (id INTEGER)',
    "DROP TABLE main.t",
    "ALTER TABLE main.t ADD COLUMN note VARCHAR",
    "CREATE INDEX t_id ON main.t (id)",
    "CREATE UNIQUE INDEX t_id ON main.t (id)",
    "DROP INDEX main.t_id",
    "CREATE VIEW main.v AS SELECT id FROM main.t",
    "DROP VIEW main.v",
    'CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, email FROM main.account',
    'INSERT INTO main.account (email, id) SELECT email, CAST(id AS BIGINT) FROM temp."__uncutsql_copy_1"',
    'DROP TABLE temp."__uncutsql_copy_12"',
    "SELECT error('drop_if_empty: main.audit contains data') FROM main.audit LIMIT 1",
    "SELECT error('drop_if_empty: main.t.note contains data') FROM main.t WHERE note IS NOT NULL LIMIT 1",
  ];
  assert.deepEqual(
    body(wrap(...statements.map((sql) => `${sql};`))).map(({ sql }) => sql),
    statements,
  );
});

test("the allowlist refuses every other statement, naming its number and an excerpt", () => {
  for (const sql of [
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "CHECKPOINT",
    "SELECT 1",
    "SELECT error('x') FROM main.t",
    "SELECT error(1) FROM main.t LIMIT 1",
    "INSERT INTO main.t VALUES (1)",
    "INSERT INTO main.t SELECT * FROM main.u",
    "UPDATE main.t SET a = 1",
    "DELETE FROM main.t",
    "CREATE OR REPLACE TABLE main.t (id INTEGER)",
    "CREATE TEMP TABLE t (id INTEGER)",
    "CREATE TEMPORARY TABLE t (id INTEGER)",
    "CREATE TABLE main.t AS SELECT 1",
    "CREATE OR REPLACE VIEW main.v AS SELECT 1",
    "CREATE SEQUENCE main.s",
    "CREATE TYPE main.mood AS ENUM ('a')",
    "CREATE MACRO main.m(a) AS a",
    "CREATE SECRET s (TYPE s3)",
    "SET threads = 1",
    "RESET threads",
    "PRAGMA version",
    "ATTACH 'x.duckdb'",
    "DETACH x",
    "USE main",
    "INSTALL httpfs",
    "LOAD httpfs",
    "COPY main.t TO 'x.csv'",
    "EXPORT DATABASE 'x'",
    "IMPORT DATABASE 'x'",
    "CALL main.p()",
  ]) {
    const found = error(wrap("CREATE SCHEMA app;", `${sql};`));
    assert.match(
      found.message,
      new RegExp(`^Invalid migration script: statement 3 is not allowed in a migration: `),
      sql,
    );
    assert.ok(found.message.endsWith(sql.slice(0, 77)), found.message);
    assert.equal(found.statementNumber, 3, sql);
  }
});

test("excerpts are one line of at most 80 characters", () => {
  const long = `UPDATE main.t SET a = '${"x".repeat(100)}'`;
  const message = failure(wrap(`UPDATE main.t\n  SET a = 1;`, `${long};`));
  assert.match(message, /statement 2 is not allowed in a migration: UPDATE main\.t SET a = 1$/);
  const second = failure(wrap(`${long};`));
  assert.equal(second.split(": ").at(-1)!.length, 80);
  assert.ok(second.endsWith("..."));
});

test("the history table is never named, and __uncutsql_ names appear only in the copy forms", () => {
  for (const [sql, reason] of [
    ["DROP TABLE main.__uncutsql_migrations", /applied-history table __uncutsql_migrations/],
    ['ALTER TABLE main."__UNCUTSQL_MIGRATIONS" ADD COLUMN x INTEGER', /applied-history table/],
    ["CREATE TABLE main.__uncutsql_x (id INTEGER)", /reserved identifier "__uncutsql_x"/],
    ['CREATE TABLE main."__uncutsql_copy_1" (id INTEGER)', /reserved identifier/],
    [
      'CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT __uncutsql_y FROM main.t',
      /reserved identifier "__uncutsql_y"/,
    ],
    ['CREATE TEMPORARY TABLE "__uncutsql_copy_x" AS SELECT a FROM main.t', /reserved identifier/],
    ["CREATE TEMPORARY TABLE __uncutsql_copy_1 AS SELECT a FROM main.t", /reserved identifier/],
    [
      'INSERT INTO main.__uncutsql_t (a) SELECT a FROM temp."__uncutsql_copy_1"',
      /reserved identifier "__uncutsql_t"/,
    ],
    ['INSERT INTO main.t (a) SELECT a FROM main."__uncutsql_copy_1"', /reserved identifier/],
    ['DROP TABLE temp."__uncutsql_copy_1" CASCADE', /reserved identifier/],
    ['DROP TABLE main."__uncutsql_copy_1"', /reserved identifier/],
    ["SELECT error('x') FROM main.`__uncutsql_g` LIMIT 1", /reserved identifier "__uncutsql_g"/],
  ] as const) {
    const found = error(wrap(`${sql};`));
    assert.match(found.message, reason, sql);
    assert.equal(found.statementNumber, 2, sql);
  }
});
