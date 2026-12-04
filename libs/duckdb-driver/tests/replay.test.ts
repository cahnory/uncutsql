// Native checks of the static replay rules of ADR 0036 slices S7-1 and S7-2: the pinned DuckDB
// engine and `toDatabaseSchema` accept and refuse the same scripts, hypotheses H3 and H7
// included. Skipped under `UNCUTSQL_DUCKDB=off`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect } from "@uncutsql/duckdb";
import { nativeEngine } from "@uncutsql/duckdb/native-testing";

const engine = nativeEngine();

const replays = (sql: string): boolean =>
  Result.isSuccess(
    Effect.runSync(
      Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
    ),
  );

/** The statement that DuckDB refuses, from 0, or `undefined` when it runs the whole script. */
const refused = (statements: readonly string[]): Promise<number | undefined> =>
  engine.withInstance(async (connection) => {
    for (const [index, statement] of statements.entries()) {
      try {
        await connection.run(statement);
      } catch {
        return index;
      }
    }
    return undefined;
  });

const view = ["CREATE TABLE t (a INTEGER, b INTEGER)", "CREATE VIEW v AS SELECT a, b FROM t"];
const keys = ["CREATE TABLE p (id INTEGER PRIMARY KEY)", "CREATE TABLE c (p INTEGER REFERENCES p)"];
const indexed = ["CREATE SCHEMA s", "CREATE TABLE s.t (a INTEGER)", "CREATE INDEX i ON s.t (a)"];

const accepted: (readonly string[])[] = [
  ["BEGIN", "CREATE TABLE t (a INTEGER)", "COMMIT"],
  ["BEGIN TRANSACTION", "COMMIT TRANSACTION", "BEGIN WORK", "COMMIT WORK"],
  // H3: a later drop of what a view reads is not refused.
  [...view, "DROP TABLE t"],
  [...view, "CREATE VIEW w AS SELECT a FROM v", "DROP VIEW v"],
  // DROP TABLE takes the table's indexes: their names are free again.
  [...indexed, "DROP TABLE s.t", "CREATE TABLE s.u (a INTEGER)", "CREATE INDEX i ON s.u (a)"],
  [...indexed, "DROP INDEX s.i RESTRICT", "DROP TABLE s.t RESTRICT", "DROP SCHEMA s RESTRICT"],
  [...keys, "DROP TABLE c", "DROP TABLE p"],
  ["CREATE TABLE t (id INTEGER PRIMARY KEY, up INTEGER REFERENCES t)", "DROP TABLE t"],
];

// Each script is refused at its last statement.
const rejected: (readonly string[])[] = [
  ["DROP TABLE t"],
  ["DROP VIEW v"],
  ["DROP INDEX i"],
  ["DROP SCHEMA s"],
  ["DROP SCHEMA main"],
  [...view, "DROP TABLE v"],
  [...view, "DROP VIEW t"],
  // H3: a view body is bound at CREATE VIEW, through the views it reads.
  ["CREATE VIEW v AS SELECT a FROM t"],
  [...view, "DROP TABLE t", "CREATE VIEW w AS SELECT a FROM v"],
  [...keys, "DROP TABLE p"],
  [...indexed, "DROP INDEX i"],
  [...indexed, "DROP SCHEMA s"],
  [...indexed, "DROP TABLE s.t", "DROP INDEX s.i"],
  [
    "CREATE TABLE t (a INTEGER)",
    "CREATE SCHEMA s",
    "CREATE VIEW s.v AS SELECT a FROM t",
    "DROP SCHEMA s",
  ],
];

// H7: the actions that an index or a referencing foreign key of the table blocks.
const blockedActions = [
  "RENAME TO u",
  "RENAME COLUMN a TO a2",
  "DROP COLUMN b",
  "ALTER COLUMN a SET NOT NULL",
  "ALTER COLUMN a DROP NOT NULL",
  "ALTER COLUMN a SET DATA TYPE BIGINT",
  "ADD PRIMARY KEY (a)",
  "ADD UNIQUE (a)",
  "ADD COLUMN c INTEGER UNIQUE",
  "ADD COLUMN c INTEGER NOT NULL DEFAULT 0",
];
const unblockedActions = [
  "ADD COLUMN c INTEGER",
  "ALTER COLUMN a SET DEFAULT 1",
  "ALTER COLUMN a DROP DEFAULT",
];

const altered = ["CREATE TABLE t (id INTEGER, a INTEGER, b INTEGER)", "CREATE INDEX i ON t (id)"];
const referenced = [
  "CREATE TABLE t (id INTEGER UNIQUE, a INTEGER, b INTEGER)",
  "CREATE TABLE c (p INTEGER REFERENCES t (id))",
];
const self = "CREATE TABLE s (id INTEGER PRIMARY KEY, up INTEGER REFERENCES s (id), x INTEGER)";
/** A table with an index on `column`, dropped in the open transaction. */
const held = (column: string) => [
  "CREATE TABLE t (a INTEGER, b INTEGER, c INTEGER)",
  `CREATE INDEX i ON t (${column})`,
  "BEGIN",
  "DROP INDEX i",
];

accepted.push(
  ...unblockedActions.flatMap((action) => [
    [...altered, `ALTER TABLE t ${action}`],
    [...referenced, `ALTER TABLE t ${action}`],
  ]),
  ...blockedActions.map((action) => [
    ...referenced,
    "BEGIN",
    "DROP TABLE c",
    `ALTER TABLE t ${action === "DROP COLUMN b" ? "DROP COLUMN a" : action}`,
    "COMMIT",
  ]),
  [self, "ALTER TABLE s RENAME COLUMN x TO y", "ALTER TABLE s ALTER COLUMN y SET DATA TYPE BIGINT"],
  [self, "ALTER TABLE s RENAME TO s2", "DROP TABLE s2"],
  ["CREATE TABLE t (a INTEGER)", "ALTER TABLE t RENAME TO T", "ALTER TABLE t RENAME COLUMN a TO A"],
  [...view, "ALTER TABLE t RENAME TO u"],
  [...view, "ALTER TABLE t DROP COLUMN a"],
  [
    "CREATE TABLE t (a INTEGER, b INTEGER, CHECK (a > 0), z INTEGER)",
    "ALTER TABLE t DROP COLUMN a",
    "ALTER TABLE t ADD COLUMN a INTEGER UNIQUE",
    "ALTER TABLE t ADD PRIMARY KEY (b)",
    "ALTER TABLE t ADD UNIQUE (b)",
  ],
  [
    "CREATE TABLE t (a INTEGER, g INTEGER AS (a + 1))",
    "ALTER TABLE t RENAME COLUMN a TO z",
    "ALTER TABLE t RENAME COLUMN g TO h",
    "ALTER TABLE t ALTER COLUMN h DROP NOT NULL",
  ],
  [...held("a"), "ALTER TABLE t RENAME COLUMN a TO z", "ALTER TABLE t DROP COLUMN b", "COMMIT"],
  [...held("a"), "ALTER TABLE t ALTER COLUMN b SET DATA TYPE BIGINT", "COMMIT"],
  [...held("a"), "COMMIT", "ALTER TABLE t ADD UNIQUE (a)"],
);

const copied = [
  "CREATE TABLE t (a INTEGER, b INTEGER)",
  "CREATE TEMPORARY TABLE c AS SELECT a, CAST(b AS BIGINT) FROM main.t",
];
accepted.push(
  [
    ...copied,
    'INSERT INTO main.t (a, b) SELECT a, "CAST(b AS BIGINT)" FROM temp.c',
    "DROP TABLE temp.c",
    "SELECT error('m') FROM main.t WHERE a IS NOT NULL LIMIT 1",
  ],
  [
    "CREATE TABLE t (a INTEGER)",
    "CREATE TEMPORARY TABLE t AS SELECT a FROM t",
    "DROP TABLE t",
    "DROP TABLE t",
  ],
);
rejected.push(
  ...[
    "INSERT INTO main.t (a) SELECT z FROM temp.c",
    "INSERT INTO main.t (a) SELECT a, a FROM temp.c",
    "INSERT INTO main.t (a, a) SELECT a, a FROM temp.c",
    "CREATE TEMPORARY TABLE c AS SELECT a FROM main.t",
    "SELECT error('m') FROM main.t WHERE z IS NOT NULL LIMIT 1",
  ].map((statement) => [...copied, statement]),
  [...copied, "DROP TABLE temp.c", "INSERT INTO main.t (a) SELECT a FROM temp.c"],
);

const columns =
  "CREATE TABLE t (x INTEGER, k INTEGER PRIMARY KEY, c INTEGER, d INTEGER, g INTEGER, h INTEGER AS (g + 1), s STRUCT(a INTEGER), CHECK (c > d))";

rejected.push(
  ...blockedActions.flatMap((action) => [
    [...altered, `ALTER TABLE t ${action}`],
    [...referenced, `ALTER TABLE t ${action}`],
  ]),
  ...[
    "DROP COLUMN k",
    "DROP COLUMN x",
    "DROP COLUMN c",
    "DROP COLUMN g",
    "ALTER COLUMN k SET DATA TYPE BIGINT",
    "ALTER COLUMN c SET DATA TYPE BIGINT",
    "ALTER COLUMN g SET DATA TYPE BIGINT",
    "ALTER COLUMN h SET DATA TYPE BIGINT",
    "ALTER COLUMN s SET DATA TYPE STRUCT(b INTEGER)",
    "ALTER COLUMN h SET DEFAULT 1",
    "ALTER COLUMN h DROP DEFAULT",
    "ALTER COLUMN h SET NOT NULL",
    "ALTER COLUMN k DROP NOT NULL",
    "ADD PRIMARY KEY (x)",
    "ADD UNIQUE (h)",
    "ADD UNIQUE (x, X)",
    "ADD COLUMN X INTEGER",
    "ADD COLUMN n INTEGER PRIMARY KEY",
    "ADD COLUMN n INTEGER CHECK (n > 0)",
    "ADD COLUMN n INTEGER AS (1)",
    "RENAME COLUMN x TO k",
    "RENAME COLUMN nope TO n",
  ].map((action) => [columns, `ALTER TABLE t ${action}`]),
  ["ALTER TABLE t RENAME TO u"],
  [...view, "ALTER TABLE v ADD COLUMN c INTEGER"],
  [...view, "ALTER TABLE t RENAME TO v"],
  [...view, "ALTER TABLE t RENAME TO u", "CREATE VIEW w AS SELECT a FROM v"],
  ["CREATE TABLE t (a INTEGER)", "ALTER TABLE t DROP COLUMN a"],
  ["CREATE TABLE t (a INTEGER, g INTEGER AS (1))", "ALTER TABLE t DROP COLUMN a"],
  ["CREATE TABLE t (a INTEGER UNIQUE)", "ALTER TABLE t ADD UNIQUE (a)"],
  [self, "ALTER TABLE s RENAME COLUMN id TO i"],
  [...referenced, "ALTER TABLE c RENAME TO d", "DROP TABLE d", "DROP TABLE t"],
  ...[
    ["c", "ADD PRIMARY KEY (a)"],
    ["c", "ADD UNIQUE (a)"],
    ["c", "ADD COLUMN d INTEGER UNIQUE"],
    ["(a + 1)", "ALTER COLUMN a SET DATA TYPE BIGINT"],
    ["a", "DROP COLUMN a"],
    ["c", "DROP COLUMN a"],
  ].map(([column, action]) => [...held(column!), `ALTER TABLE t ${action}`]),
  [...held("a"), "ALTER TABLE t RENAME TO u", "ALTER TABLE u ADD UNIQUE (a)"],
);

test("DuckDB runs the scripts that static replay accepts", { skip: engine.skip }, async () => {
  for (const statements of accepted) {
    const sql = statements.join(";\n");
    assert.equal(await refused(statements), undefined, sql);
    assert.ok(replays(sql), sql);
  }
});

test("DuckDB refuses the statement that static replay refuses", { skip: engine.skip }, async () => {
  for (const statements of rejected) {
    const sql = statements.join(";\n");
    assert.equal(await refused(statements), statements.length - 1, sql);
    assert.ok(!replays(sql), sql);
    assert.ok(statements.length === 1 || replays(statements.slice(0, -1).join(";\n")), sql);
  }
});
