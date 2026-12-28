// ADR 0075 Decision 5.4 (PGS-03-8): `default_tablespace` and `default_table_access_method` write the
// clause a creation leaves out, `default_text_search_config` and `temp_tablespaces` check their
// names. `tests/native/session-settings.ts` compares the catalog with the engine's.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const replay = (sql: string) =>
  Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql), "after")));
const model = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isSuccess(result), `${sql}: ${JSON.stringify(result)}`);
  return result.success;
};
const diagnostics = (sql: string) => {
  const result = replay(sql);
  return Result.isSuccess(result)
    ? []
    : (
        result.failure as unknown as { diagnostics: readonly { code: string; message: string }[] }
      ).diagnostics.map(({ code, message }) => [code, message]);
};
/** The flows of the statements that are not of a setting. */
const flows = (sql: string) => {
  const statements = parse(sql);
  return Effect.runSync(dialect.toDataFlow!(statements))
    .filter((flow) => statements[flow.statement]!._tag !== "SetSetting")
    .map(({ statement: _statement, ...flow }) => flow);
};

const setup = `CREATE TABLESPACE ts LOCATION '/a'; CREATE TABLESPACE other LOCATION '/b';
CREATE ACCESS METHOD am TYPE TABLE HANDLER heap_tableam_handler;
CREATE ACCESS METHOD am2 TYPE TABLE HANDLER heap_tableam_handler;
CREATE TABLE src (a integer PRIMARY KEY, b integer); CREATE INDEX src_b ON src (b);
CREATE TABLE p (a integer) PARTITION BY RANGE (a);
CREATE TABLE ps (a integer PRIMARY KEY) PARTITION BY RANGE (a);`;

/** `default_tablespace` with each creation, and the statements written with the clause. */
const inTablespace: readonly (readonly [string, string])[] = [
  ["CREATE TABLE t (a integer)", "CREATE TABLE t (a integer) TABLESPACE ts"],
  [
    "CREATE TABLE t (a integer PRIMARY KEY, b integer UNIQUE, c integer, UNIQUE (c), EXCLUDE (c WITH =))",
    `CREATE TABLE t (a integer PRIMARY KEY USING INDEX TABLESPACE ts,
      b integer UNIQUE USING INDEX TABLESPACE ts, c integer, UNIQUE (c) USING INDEX TABLESPACE ts,
      EXCLUDE (c WITH =) USING INDEX TABLESPACE ts) TABLESPACE ts`,
  ],
  ["CREATE TABLE t AS SELECT 1 AS a", "CREATE TABLE t TABLESPACE ts AS SELECT 1 AS a"],
  ["SELECT 1 AS a INTO t", "CREATE TABLE t TABLESPACE ts AS SELECT 1 AS a"],
  [
    "CREATE TABLE t (a integer) PARTITION BY RANGE (a)",
    "CREATE TABLE t (a integer) PARTITION BY RANGE (a) TABLESPACE ts",
  ],
  [
    "CREATE MATERIALIZED VIEW m AS SELECT a FROM src",
    "CREATE MATERIALIZED VIEW m TABLESPACE ts AS SELECT a FROM src",
  ],
  ["CREATE INDEX i ON src (a)", "CREATE INDEX i ON src (a) TABLESPACE ts"],
  ["ALTER TABLE src ADD UNIQUE (b)", "ALTER TABLE src ADD UNIQUE (b) USING INDEX TABLESPACE ts"],
  [
    "ALTER TABLE src ADD COLUMN c integer UNIQUE",
    "ALTER TABLE src ADD COLUMN c integer UNIQUE USING INDEX TABLESPACE ts",
  ],
  ["CREATE INDEX i ON p (a)", "CREATE INDEX i ON p (a) TABLESPACE ts"],
  [
    "CREATE TABLE c PARTITION OF p FOR VALUES FROM (0) TO (1)",
    "CREATE TABLE c PARTITION OF p FOR VALUES FROM (0) TO (1) TABLESPACE ts",
  ],
];

test("default_tablespace is the statement written with TABLESPACE", () => {
  for (const [bare, written] of inTablespace) {
    const set = `${setup} SET default_tablespace = ts; ${bare}`;
    assert.deepEqual(model(set), model(`${setup} ${written}`), bare);
    assert.deepEqual(flows(set), flows(`${setup} ${written}`), bare);
    assert.notDeepEqual(model(set), model(`${setup} ${bare}`), bare);
  }
});

test("an index copied by LIKE or cloned to a partition takes default_tablespace", () => {
  const spaces = (sql: string, table: string) => {
    const found = model(sql).tables.find((item) => item.identity.name === table)!;
    return [
      found.options["postgresql:tablespace"],
      ...found.constraints.map((item) => item.properties["tablespace"]),
      ...(found.indexes ?? []).map((item) => item.options?.["postgresql:tablespace"]),
    ];
  };
  const set = `${setup} SET default_tablespace = ts;`;
  assert.deepEqual(spaces(`${set} CREATE TABLE t (LIKE src INCLUDING INDEXES)`, "t"), [
    "ts",
    "ts",
    "ts",
  ]);
  const partition = "CREATE TABLE c PARTITION OF ps FOR VALUES FROM (0) TO (1)";
  assert.deepEqual(spaces(`${set} ${partition}`, "c"), ["ts", "ts"]);
  // A parent's tablespace wins over the setting, for the table and its index.
  const placed = `${setup} CREATE TABLE q (a integer) PARTITION BY RANGE (a) TABLESPACE other;
    CREATE INDEX qa ON q (a) TABLESPACE other;`;
  assert.deepEqual(
    spaces(
      `${placed} SET default_tablespace = ts; CREATE TABLE c PARTITION OF q FOR VALUES FROM (0) TO (1)`,
      "c",
    ),
    ["other", "other"],
  );
});

test("what default_tablespace does not apply to is unchanged", () => {
  for (const sql of [
    "CREATE TEMPORARY TABLE t (a integer PRIMARY KEY)",
    "CREATE TEMPORARY TABLE t AS SELECT 1 AS a",
    "CREATE SEQUENCE s",
    "CREATE VIEW v AS SELECT 1 AS a",
    "CREATE TABLE t (a serial) TABLESPACE other",
    "CREATE TABLE t (a integer) TABLESPACE pg_default",
    "CREATE INDEX i ON src (a) TABLESPACE pg_default",
  ]) {
    assert.deepEqual(
      model(`${setup} SET default_tablespace = ts; ${sql}`),
      model(`${setup} ${sql}`),
      sql,
    );
  }
});

test("a partitioned relation refuses the database's tablespace", () => {
  const found = (verb: string) => [
    ["IncompatibleChange", `${verb}: cannot specify default tablespace for partitioned relations`],
  ];
  const set = `${setup} SET default_tablespace = pg_default;`;
  assert.deepEqual(
    diagnostics(`${set} CREATE TABLE t (a integer) PARTITION BY RANGE (a)`),
    found("CREATE TABLE public.t"),
  );
  assert.deepEqual(diagnostics(`${set} CREATE INDEX i ON p (a)`), found("CREATE INDEX i ON p"));
  assert.deepEqual(
    diagnostics(`${setup} CREATE INDEX i ON p (a) TABLESPACE pg_default`),
    found("CREATE INDEX i ON p"),
  );
  assert.deepEqual(diagnostics(`${set} ALTER TABLE p ADD UNIQUE (a)`), found("ALTER TABLE p"));
  assert.deepEqual(diagnostics(`${set} ALTER TABLE p SET TABLESPACE pg_default`), []);
});

test("default_tablespace = pg_global refuses every permanent relation", () => {
  const set = "SET default_tablespace = pg_global;";
  const message = "only shared relations can be placed in pg_global tablespace";
  for (const sql of [
    "CREATE TABLE t (a integer)",
    "CREATE VIEW v AS SELECT 1 AS a",
    "CREATE SEQUENCE s",
  ]) {
    assert.deepEqual(diagnostics(`${set} ${sql}`), [["IncompatibleChange", message]], sql);
  }
  assert.deepEqual(diagnostics(`${set} CREATE TEMPORARY TABLE t (a integer)`), []);
});

test("a tablespace renamed or dropped while the setting names it is the database's", () => {
  for (const change of ["DROP TABLESPACE ts", "ALTER TABLESPACE ts RENAME TO moved"]) {
    const sql = `${setup} SET default_tablespace = ts; ${change}; CREATE TABLE t (a integer)`;
    assert.deepEqual(model(sql), model(`${setup} ${change}; CREATE TABLE t (a integer)`), change);
  }
});

const withMethod: readonly (readonly [string, string])[] = [
  ["CREATE TABLE t (a integer)", "CREATE TABLE t (a integer) USING am"],
  ["CREATE TEMPORARY TABLE t (a integer)", "CREATE TEMPORARY TABLE t (a integer) USING am"],
  ["CREATE TABLE t AS SELECT 1 AS a", "CREATE TABLE t USING am AS SELECT 1 AS a"],
  ["SELECT 1 AS a INTO t", "CREATE TABLE t USING am AS SELECT 1 AS a"],
  [
    "CREATE TABLE c PARTITION OF p FOR VALUES FROM (0) TO (1)",
    "CREATE TABLE c PARTITION OF p FOR VALUES FROM (0) TO (1) USING am",
  ],
  [
    "CREATE MATERIALIZED VIEW m AS SELECT a FROM src",
    "CREATE MATERIALIZED VIEW m USING am AS SELECT a FROM src",
  ],
  ["ALTER TABLE src SET ACCESS METHOD DEFAULT", "ALTER TABLE src SET ACCESS METHOD am"],
];

test("default_table_access_method is the statement written with USING", () => {
  for (const [bare, written] of withMethod) {
    const set = `${setup} SET default_table_access_method = am; ${bare}`;
    assert.deepEqual(model(set), model(`${setup} ${written}`), bare);
    assert.deepEqual(flows(set), flows(`${setup} ${written}`), bare);
  }
});

test("a partition takes its parent's method; partitioned and foreign tables take none", () => {
  const set = `${setup} SET default_table_access_method = am;`;
  const parent = "CREATE TABLE q (a integer) PARTITION BY RANGE (a) USING am2;";
  const child = "CREATE TABLE c PARTITION OF q FOR VALUES FROM (0) TO (1)";
  assert.deepEqual(
    model(`${setup} ${parent} SET default_table_access_method = am; ${child}`),
    model(`${setup} ${parent} ${child} USING am2`),
  );
  for (const sql of [
    "CREATE TABLE t (a integer) PARTITION BY RANGE (a)",
    "CREATE TABLE t (a integer) USING heap",
    "CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w; CREATE FOREIGN TABLE f (a integer) SERVER s",
    "ALTER TABLE p SET ACCESS METHOD DEFAULT",
  ]) {
    assert.deepEqual(model(`${set} ${sql}`), model(`${setup} ${sql}`), sql);
  }
});

test("a method dropped while the setting names it is missing at the next table", () => {
  const sql = `${setup} SET default_table_access_method = am; DROP ACCESS METHOD am;`;
  assert.deepEqual(diagnostics(`${sql} CREATE TABLE t (a integer)`), [
    ["UndeclaredAccessMethod", 'CREATE TABLE public.t: access method "am" does not exist'],
  ]);
});

test("SET checks the objects a setting names, with PostgreSQL's messages", () => {
  const invalid = (name: string, value: string) =>
    `invalid value for parameter "${name}": "${value}"`;
  for (const [sql, code, message] of [
    [
      "SET default_tablespace = nope",
      "UndeclaredTablespace",
      invalid("default_tablespace", "nope"),
    ],
    [
      "SELECT set_config('default_tablespace', 'nope', false)",
      "UndeclaredTablespace",
      invalid("default_tablespace", "nope"),
    ],
    ["SET temp_tablespaces = ts, nope", "UndeclaredTablespace", 'tablespace "nope" does not exist'],
    [
      "SET temp_tablespaces = 'ts, nope'",
      "UndeclaredTablespace",
      'tablespace "ts, nope" does not exist',
    ],
    [
      "SET default_table_access_method = nope",
      "UndeclaredAccessMethod",
      invalid("default_table_access_method", "nope"),
    ],
    [
      "SET default_table_access_method = ''",
      "UndeclaredAccessMethod",
      invalid("default_table_access_method", ""),
    ],
    [
      "SET default_table_access_method = btree",
      "IncompatibleChange",
      'access method "btree" is not of type TABLE',
    ],
    [
      "SET default_text_search_config = nope",
      "IncompatibleChange",
      invalid("default_text_search_config", "nope"),
    ],
    [
      "SET default_text_search_config = 'x.simple'",
      "IncompatibleChange",
      invalid("default_text_search_config", "x.simple"),
    ],
  ] as const) {
    assert.deepEqual(diagnostics(`${setup} ${sql}`), [[code, message]], sql);
  }
  for (const sql of [
    "SET default_tablespace = pg_global",
    "SET temp_tablespaces = ts, pg_global",
    "SET temp_tablespaces = ''",
    "SET default_text_search_config = english",
    "SET default_text_search_config = 'pg_catalog.simple'",
    "CREATE TEXT SEARCH CONFIGURATION c (COPY = simple); SET default_text_search_config = c",
    "CREATE SCHEMA s; CREATE TEXT SEARCH CONFIGURATION s.c (COPY = simple); SET search_path = s; SET default_text_search_config = c",
    "DECLARE EXTERNAL TABLESPACE out; SET default_tablespace = out",
  ]) {
    assert.deepEqual(diagnostics(`${setup} ${sql}`), [], sql);
  }
});

test("RESET, DEFAULT and a rollback undo the creation defaults", () => {
  const create = "CREATE TABLE t (a integer PRIMARY KEY)";
  const set = "SET default_tablespace = ts; SET default_table_access_method = am";
  for (const undone of [
    `${set}; RESET default_tablespace; RESET default_table_access_method`,
    `${set}; RESET ALL`,
    `${set}; SET default_tablespace TO DEFAULT; SET default_table_access_method TO DEFAULT`,
    `BEGIN; ${set}; ROLLBACK`,
    `BEGIN; SAVEPOINT s; ${set}; ROLLBACK TO s`,
    "SET LOCAL default_tablespace = ts",
  ]) {
    assert.deepEqual(model(`${setup} ${undone}; ${create}`), model(`${setup} ${create}`), undone);
  }
});
