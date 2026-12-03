// Static replay of ADR 0036 slice S7-1: source order, locations, session statements and drops.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const model = (sql: string): DatabaseSchema => Effect.runSync(dialect.toDatabaseSchema(parse(sql)));

const diagnosticsOf = (ast: ReturnType<typeof parse>): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(ast)));
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure._tag, "SchemaDiffError");
  return (result.failure as { readonly diagnostics: readonly DiffDiagnostic[] }).diagnostics;
};

/** The one diagnostic of a script, as `[statement, code, message]`. */
const single = (sql: string): readonly [number | undefined, string, string] => {
  const found = diagnosticsOf(parse(sql));
  assert.equal(found.length, 1, JSON.stringify(found.map((item) => item.message)));
  return [found[0]!.statement, found[0]!.code, found[0]!.message];
};

test("session statements change nothing and keep their optional word", () => {
  assert.deepEqual(
    model("BEGIN; CREATE TABLE a (id INTEGER); COMMIT WORK;"),
    model("CREATE TABLE a (id INTEGER)"),
  );
  const text = "BEGIN TRANSACTION;\nCOMMIT WORK;\nDROP TABLE s.t RESTRICT;\nDROP SCHEMA s;";
  assert.equal(Effect.runSync(dialect.format(parse(text))), text);
});

test("drops remove their object, and the name can be used again", () => {
  const baseline = model("");
  assert.deepEqual(
    model(
      `CREATE SCHEMA s; CREATE TABLE s.p (id INTEGER PRIMARY KEY);
       CREATE TABLE s.c (p INTEGER REFERENCES p); CREATE INDEX i ON s.c (p);
       CREATE VIEW s.v AS SELECT p FROM c;
       DROP VIEW s.v; DROP TABLE s.c; DROP TABLE s.p; DROP SCHEMA s;`,
    ),
    baseline,
  );
  // DROP TABLE takes the table's indexes; a self-reference does not hold it.
  assert.deepEqual(
    model(
      `CREATE TABLE t (id INTEGER PRIMARY KEY, up INTEGER REFERENCES t); CREATE INDEX i ON t (up);
       DROP TABLE t; CREATE TABLE u (a INTEGER); CREATE INDEX i ON u (a); DROP INDEX i;`,
    ),
    model("CREATE TABLE u (a INTEGER)"),
  );
  assert.deepEqual(
    model(
      "CREATE TABLE t (a INTEGER); CREATE INDEX i ON t (a); CREATE INDEX j ON t (a); DROP INDEX main.I",
    ),
    model("CREATE TABLE t (a INTEGER); CREATE INDEX j ON t (a)"),
  );
});

test("DROP TABLE needs a table that no other table references", () => {
  assert.deepEqual(single("DROP TABLE t"), [
    0,
    "UndeclaredTable",
    "DROP TABLE main.t: table main.t is not declared by an earlier statement",
  ]);
  assert.deepEqual(single("DROP TABLE nope.t")[1], "UndeclaredTable");
  assert.deepEqual(
    single("CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t; DROP TABLE v"),
    [2, "WrongObjectKind", "DROP TABLE main.v: main.v is a view"],
  );
  assert.deepEqual(
    single(
      `CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p INTEGER REFERENCES p);
       DROP TABLE p; CREATE TABLE p (id INTEGER); DROP TABLE c;`,
    ),
    [2, "DependentObject", "DROP TABLE main.p: a foreign key of table main.c references it"],
  );
});

test("DROP VIEW and DROP INDEX need an object of their kind", () => {
  assert.deepEqual(single("DROP VIEW v"), [
    0,
    "UndeclaredView",
    "DROP VIEW main.v: view main.v is not declared by an earlier statement",
  ]);
  assert.deepEqual(single("CREATE TABLE t (a INTEGER); DROP VIEW t"), [
    1,
    "WrongObjectKind",
    "DROP VIEW main.t: main.t is a table",
  ]);
  assert.deepEqual(single("DROP INDEX i"), [
    0,
    "UndeclaredIndex",
    "DROP INDEX main.i: index main.i is not declared by an earlier statement",
  ]);
  assert.deepEqual(single("CREATE TABLE t (a INTEGER); DROP INDEX t"), [
    1,
    "WrongObjectKind",
    "DROP INDEX main.t: main.t is a table",
  ]);
  // An unqualified index is looked up in main only; its table's drop took it.
  assert.equal(
    single(
      "CREATE SCHEMA s; CREATE TABLE s.t (a INTEGER); CREATE INDEX i ON s.t (a); DROP INDEX i",
    )[1],
    "UndeclaredIndex",
  );
  assert.equal(
    single("CREATE TABLE t (a INTEGER); CREATE INDEX i ON t (a); DROP TABLE t; DROP INDEX i")[1],
    "UndeclaredIndex",
  );
});

test("DROP SCHEMA needs a declared, empty schema", () => {
  assert.deepEqual(single("DROP SCHEMA s"), [
    0,
    "UndeclaredNamespace",
    "DROP SCHEMA s: schema s is not declared by an earlier statement",
  ]);
  assert.deepEqual(single("DROP SCHEMA main"), [
    0,
    "PredefinedNamespace",
    "DROP SCHEMA main: main is predefined and cannot be dropped",
  ]);
  assert.deepEqual(single("CREATE SCHEMA s; CREATE TABLE s.t (a INTEGER); DROP SCHEMA s"), [
    2,
    "DependentObject",
    "DROP SCHEMA s: table s.t is still in the schema",
  ]);
  assert.deepEqual(
    single(
      "CREATE TABLE t (a INTEGER); CREATE SCHEMA s; CREATE VIEW s.v AS SELECT a FROM t; DROP SCHEMA s; CREATE SCHEMA s",
    ),
    [3, "DependentObject", "DROP SCHEMA s: view s.v is still in the schema"],
  );
});

test("a view binds at CREATE VIEW, and a later drop of what it reads is not refused", () => {
  const dropped = model(
    "CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t; DROP TABLE t",
  );
  assert.deepEqual(dropped.tables, []);
  assert.equal(dropped.views?.length, 1);
  assert.deepEqual(
    single(
      `CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t; DROP TABLE t;
       CREATE VIEW w AS SELECT a FROM v;`,
    ),
    [3, "UnknownTable", "View main.w reads view v, which reads t, which is no longer declared"],
  );
  // A name that now denotes a view reading itself does not bind.
  assert.equal(
    single(
      `CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t; DROP TABLE t;
       CREATE VIEW t AS SELECT a FROM v;`,
    )[1],
    "UnknownTable",
  );
});

test("a failed statement changes nothing, and nothing more is reported on what it names", () => {
  assert.equal(
    single(
      `CREATE TABLE a (x INTEGER, UNIQUE (nope)); CREATE INDEX i ON a (x);
       CREATE VIEW v AS SELECT x FROM a; CREATE TABLE b (y INTEGER REFERENCES a);
       DROP INDEX i; DROP VIEW v; DROP TABLE a;`,
    )[1],
    "UnknownColumn",
  );
  assert.equal(single("CREATE TABLE s.t (a INTEGER); DROP TABLE s.t")[1], "UndeclaredNamespace");
  assert.equal(single("CREATE SCHEMA temp; DROP TABLE temp.t")[1], "PredefinedNamespace");
  // Independent failures are all reported.
  assert.deepEqual(
    diagnosticsOf(parse("DROP TABLE a; CREATE TABLE b (x INTEGER); DROP VIEW c")).map((item) => [
      item.statement,
      item.code,
    ]),
    [
      [0, "UndeclaredTable"],
      [2, "UndeclaredView"],
    ],
  );
});

test("ALTER TABLE actions change the table as a CREATE TABLE would declare it", () => {
  assert.deepEqual(
    model(
      `CREATE TABLE t (a INTEGER, gone INTEGER, n INTEGER NOT NULL, CHECK (t.a > 0), CHECK (gone > 0));
       ALTER TABLE t DROP COLUMN gone;
       ALTER TABLE t RENAME COLUMN a TO b;
       ALTER TABLE t ALTER COLUMN b SET DEFAULT 1;
       ALTER TABLE t ALTER COLUMN b SET NOT NULL;
       ALTER TABLE t ALTER COLUMN n DROP NOT NULL;
       ALTER TABLE t ALTER COLUMN n SET DATA TYPE BIGINT;
       ALTER TABLE t ADD COLUMN c VARCHAR NOT NULL DEFAULT 'x';
       ALTER TABLE t ADD COLUMN d INTEGER UNIQUE;
       ALTER TABLE t ADD PRIMARY KEY (c);
       ALTER TABLE t ADD UNIQUE (b, n);
       ALTER TABLE t RENAME TO U;`,
    ),
    model(
      `CREATE TABLE U (b INTEGER NOT NULL DEFAULT 1, n BIGINT, c VARCHAR NOT NULL DEFAULT 'x',
         d INTEGER, CHECK (U.b > 0), UNIQUE (d), PRIMARY KEY (c), UNIQUE (b, n))`,
    ),
  );
  assert.deepEqual(
    model(
      `CREATE TABLE t (a INTEGER DEFAULT 1, g INTEGER AS (a + 1));
       ALTER TABLE t ALTER COLUMN a DROP DEFAULT; ALTER TABLE t RENAME COLUMN a TO z`,
    ),
    model("CREATE TABLE t (z INTEGER, g INTEGER AS (z + 1))"),
  );
  // A renamed table keeps its self-reference, and its old name is free.
  assert.deepEqual(
    model(
      `CREATE TABLE s (id INTEGER PRIMARY KEY, up INTEGER REFERENCES s);
       ALTER TABLE s RENAME TO r; CREATE TABLE s (a INTEGER)`,
    ).tables.toSorted((a, b) => a.name.localeCompare(b.name)),
    model(
      "CREATE TABLE r (id INTEGER PRIMARY KEY, up INTEGER REFERENCES r); CREATE TABLE s (a INTEGER)",
    ).tables,
  );
  // The spelling of a name can change; a plain column and its default take an indexed table.
  assert.deepEqual(
    model(
      `CREATE TABLE t (a INTEGER); CREATE INDEX i ON t (a); ALTER TABLE t ADD COLUMN b INTEGER;
       ALTER TABLE t ALTER COLUMN a SET DEFAULT 1; DROP INDEX i; ALTER TABLE t RENAME TO T;
       ALTER TABLE t RENAME COLUMN a TO A`,
    ),
    model("CREATE TABLE T (A INTEGER DEFAULT 1, b INTEGER)"),
  );
  const text =
    "ALTER TABLE s.t ADD COLUMN b INTEGER;\nALTER TABLE t ADD PRIMARY KEY (a, b);\nALTER TABLE t RENAME TO u;";
  assert.equal(Effect.runSync(dialect.format(parse(text))), text);
});

/** The statement, code and message of the failure of the last statement of `setup; action`. */
const refusal = (setup: string, action: string) => {
  const [statement, code, message] = single(`${setup}; ${action}`);
  assert.equal(statement, parse(setup).length, action);
  return [code, message] as const;
};

test("ALTER TABLE needs a table, its columns and free names", () => {
  const setup = "CREATE TABLE t (a INTEGER, b INTEGER); CREATE VIEW v AS SELECT a FROM t";
  assert.deepEqual(single("ALTER TABLE t ADD COLUMN b INTEGER"), [
    0,
    "UndeclaredTable",
    "ALTER TABLE main.t ADD COLUMN b: table main.t is not declared by an earlier statement",
  ]);
  assert.deepEqual(refusal(setup, "ALTER TABLE v RENAME TO w"), [
    "AlterTableTargetNotTable",
    "ALTER TABLE main.v RENAME TO w: main.v is a view, not a table",
  ]);
  for (const [action, code] of [
    ["ALTER TABLE t RENAME TO v", "DuplicateRelation"],
    ["ALTER TABLE t ADD COLUMN B VARCHAR", "DuplicateColumn"],
    ["ALTER TABLE t RENAME COLUMN a TO b", "DuplicateColumn"],
    ["ALTER TABLE t RENAME COLUMN x TO y", "UndeclaredColumn"],
    ["ALTER TABLE t DROP COLUMN x", "UndeclaredColumn"],
    ["ALTER TABLE t ALTER COLUMN x SET NOT NULL", "UndeclaredColumn"],
    ["ALTER TABLE t ADD UNIQUE (x)", "UndeclaredColumn"],
    ["ALTER TABLE t ADD UNIQUE (a, A)", "IncompatibleChange"],
    ["ALTER TABLE t ADD COLUMN c INTEGER PRIMARY KEY", "IncompatibleChange"],
    ["ALTER TABLE t ADD COLUMN c INTEGER CHECK (c > 0)", "IncompatibleChange"],
    ["ALTER TABLE t ADD COLUMN c INTEGER REFERENCES t", "IncompatibleChange"],
    ["ALTER TABLE t ADD COLUMN c INTEGER AS (1)", "IncompatibleChange"],
    ["ALTER TABLE t ADD COLUMN c INTEGER DEFAULT nextval('s')", "SequenceNotSupported"],
    ["ALTER TABLE t ALTER COLUMN a SET DEFAULT nextval('s')", "SequenceNotSupported"],
  ] as const) {
    assert.equal(refusal(setup, action)[0], code, action);
  }
});

test("ALTER TABLE is refused on the columns that keys, checks and generations involve", () => {
  const setup = `CREATE TABLE p (id INTEGER PRIMARY KEY);
    CREATE TABLE t (x INTEGER, k INTEGER PRIMARY KEY, f INTEGER REFERENCES p, c INTEGER, d INTEGER,
      g INTEGER, h INTEGER AS (g + 1), z INTEGER, CHECK (c > d), s STRUCT(a INTEGER));
    ALTER TABLE t ADD UNIQUE (z)`;
  for (const [action, code] of [
    ["ALTER TABLE t DROP COLUMN k", "DependentObject"],
    ["ALTER TABLE t DROP COLUMN x", "DependentObject"],
    ["ALTER TABLE t DROP COLUMN c", "DependentObject"],
    ["ALTER TABLE t DROP COLUMN g", "DependentObject"],
    ["ALTER TABLE t RENAME COLUMN f TO f2", "IncompatibleChange"],
    ["ALTER TABLE t ALTER COLUMN k SET DATA TYPE BIGINT", "IncompatibleChange"],
    ["ALTER TABLE t ALTER COLUMN c SET DATA TYPE BIGINT", "IncompatibleChange"],
    ["ALTER TABLE t ALTER COLUMN g SET DATA TYPE BIGINT", "DependentObject"],
    ["ALTER TABLE t ALTER COLUMN h SET DATA TYPE BIGINT", "IncompatibleChange"],
    ["ALTER TABLE t ALTER COLUMN s SET DATA TYPE STRUCT(b INTEGER)", "IncompatibleChange"],
    ["ALTER TABLE t ALTER COLUMN h SET DEFAULT 1", "IncompatibleChange"],
    ["ALTER TABLE t ALTER COLUMN h DROP DEFAULT", "IncompatibleChange"],
    ["ALTER TABLE t ALTER COLUMN h SET NOT NULL", "IncompatibleChange"],
    ["ALTER TABLE t ALTER COLUMN k DROP NOT NULL", "IncompatibleChange"],
    ["ALTER TABLE t ADD PRIMARY KEY (x)", "IncompatibleChange"],
    ["ALTER TABLE t ADD UNIQUE (h)", "IncompatibleChange"],
    ["ALTER TABLE t ADD UNIQUE (z)", "DuplicateConstraintName"],
  ] as const) {
    assert.equal(refusal(setup, action)[0], code, action);
  }
  for (const [sql, message] of [
    ["CREATE TABLE t (a INTEGER); ALTER TABLE t DROP COLUMN a", "without a column"],
    [
      "CREATE TABLE t (a INTEGER, g INTEGER AS (1)); ALTER TABLE t DROP COLUMN a",
      "generated columns only",
    ],
  ] as const) {
    const [, code, found] = single(sql);
    assert.equal(code, "IncompatibleChange");
    assert.ok(found.includes(message), found);
  }
});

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

test("an index or a referencing foreign key refuses the actions that DuckDB refuses", () => {
  const indexed = "CREATE TABLE t (id INTEGER, a INTEGER, b INTEGER); CREATE INDEX i ON t (id)";
  const referenced =
    "CREATE TABLE t (id INTEGER UNIQUE, a INTEGER, b INTEGER); CREATE TABLE c (p INTEGER REFERENCES t (id))";
  for (const action of blockedActions) {
    assert.equal(refusal(indexed, `ALTER TABLE t ${action}`)[0], "DependentObject", action);
    assert.equal(refusal(referenced, `ALTER TABLE t ${action}`)[0], "DependentObject", action);
    model(
      `${referenced}; DROP TABLE c; ALTER TABLE t ${action.replace("DROP COLUMN b", "DROP COLUMN a")}`,
    );
  }
  assert.deepEqual(refusal(indexed, "ALTER TABLE t DROP COLUMN b"), [
    "DependentObject",
    "ALTER TABLE main.t DROP COLUMN b: index i depends on the table; drop its indexes first",
  ]);
  assert.deepEqual(refusal(referenced, "ALTER TABLE t RENAME TO u"), [
    "DependentObject",
    "ALTER TABLE main.t RENAME TO u: a foreign key of table main.c references it",
  ]);
  for (const action of ["ADD COLUMN c INTEGER", "ALTER COLUMN a DROP DEFAULT"]) {
    model(`${indexed}; ALTER TABLE t ${action}`);
    model(`${referenced}; ALTER TABLE t ${action}`);
  }
  // A renamed table that holds a foreign key leaves its parent referenced.
  assert.deepEqual(
    refusal(`${referenced}; ALTER TABLE c RENAME TO d; DROP TABLE d`, "DROP TABLE t"),
    [
      "DependentObject",
      "DROP TABLE main.t: DuckDB still counts the foreign key of table main.d, which was renamed",
    ],
  );
});

test("an index dropped in the open transaction still blocks some actions", () => {
  const setup = (column: string) =>
    `CREATE TABLE t (a INTEGER, b INTEGER, c INTEGER); CREATE INDEX i ON t (${column}); BEGIN; DROP INDEX i`;
  for (const [column, action] of [
    ["c", "ADD PRIMARY KEY (a)"],
    ["c", "ADD UNIQUE (a)"],
    ["c", "ADD COLUMN d INTEGER UNIQUE"],
    ["(a + 1)", "ALTER COLUMN a SET DATA TYPE BIGINT"],
    ["a", "DROP COLUMN a"],
    ["c", "DROP COLUMN a"],
  ] as const) {
    assert.equal(refusal(setup(column), `ALTER TABLE t ${action}`)[0], "DependentObject", action);
    model(`${setup(column)}; COMMIT; ALTER TABLE t ${action}`);
  }
  assert.equal(
    refusal(`${setup("a")}; ALTER TABLE t RENAME TO u`, "ALTER TABLE u ADD UNIQUE (a)")[0],
    "DependentObject",
  );
  for (const action of [
    "RENAME COLUMN a TO z",
    "DROP COLUMN c",
    "ALTER COLUMN b SET DATA TYPE BIGINT",
    "ALTER COLUMN a SET NOT NULL",
    "ADD COLUMN d INTEGER NOT NULL DEFAULT 0",
  ]) {
    model(`${setup("a")}; ALTER TABLE t ${action}`);
  }
});

test("nothing more is reported on the table of a failed ALTER TABLE", () => {
  assert.equal(
    single(
      `CREATE TABLE t (a INTEGER); ALTER TABLE t ADD COLUMN b INTEGER CHECK (b > 0);
       ALTER TABLE t DROP COLUMN b; ALTER TABLE t RENAME TO u; DROP TABLE u`,
    )[0],
    1,
  );
});

test("diagnostics locate the statement in its document of a combined script", () => {
  const combined = dialect.combineSchemas!([
    parse("CREATE TABLE a (x INTEGER); BEGIN"),
    parse("COMMIT; DROP TABLE b"),
  ]);
  const [found] = diagnosticsOf(combined);
  assert.equal(found?.document, 1);
  assert.equal(found?.statement, 1);
  const [one] = diagnosticsOf(parse("DROP TABLE b"));
  assert.equal(one?.statement, 0);
  assert.ok(!("document" in one!));
});

test("a temporary copy takes the source types and never reaches the structure", () => {
  const base = "CREATE TABLE t (a INTEGER NOT NULL, b VARCHAR)";
  assert.deepEqual(
    model(
      `${base}; CREATE TEMPORARY TABLE c AS SELECT a, CAST(b AS BIGINT), t.b FROM main.t;
       INSERT INTO main.t (a, b) SELECT a, "CAST(b AS BIGINT)" FROM temp.c;
       INSERT INTO c (b) SELECT b FROM t;`,
    ),
    model(base),
  );
  // An unqualified name finds the temporary table first, as long as it exists.
  assert.deepEqual(
    model(`${base}; CREATE TEMP TABLE t AS SELECT a FROM t; DROP TABLE t; DROP TABLE t;`),
    model(""),
  );
  const text = [
    'CREATE TEMPORARY TABLE "c" AS SELECT a, CAST(b AS BIGINT) FROM main.t;',
    'INSERT INTO main.t (a) SELECT a FROM temp."c";',
    'DROP TABLE temp."c";',
    "SELECT error('it''s') FROM main.t WHERE b IS NOT NULL LIMIT 1;",
  ].join("\n");
  assert.equal(Effect.runSync(dialect.format(parse(text))), text);
});

test("copy statements and guards resolve their names", () => {
  const base = "CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t";
  const copy = "CREATE TEMP TABLE c AS SELECT a FROM t";
  for (const [sql, code, message] of [
    ["CREATE TEMP TABLE c AS SELECT a FROM u", "UndeclaredTable", "table main.u is not declared"],
    ["CREATE TEMP TABLE c AS SELECT z FROM t", "UndeclaredColumn", "main.t has no column z"],
    ["CREATE TEMP TABLE c AS SELECT a FROM v", "IncompatibleChange", "copying a view"],
    ["CREATE TEMP TABLE c AS SELECT a, a FROM t", "IncompatibleChange", "column a twice"],
    [`${copy}; ${copy}`, "DuplicateRelation", "already exists"],
    ["INSERT INTO u (a) SELECT a FROM t", "UndeclaredTable", "table main.u is not declared"],
    ["INSERT INTO v (a) SELECT a FROM t", "WrongObjectKind", "main.v is a view"],
    ["INSERT INTO t (z) SELECT a FROM t", "UndeclaredColumn", "main.t has no column z"],
    ["INSERT INTO t (a, A) SELECT a, a FROM t", "DuplicateColumn", "column A is repeated"],
    ["INSERT INTO t (a) SELECT a, a FROM t", "IncompatibleChange", "1 columns take 2 values"],
    ["INSERT INTO t (a) SELECT a FROM temp.c", "UndeclaredTable", "table temp.c is not declared"],
    ["SELECT error('m') FROM u LIMIT 1", "UndeclaredTable", "table main.u is not declared"],
    ["SELECT error('m') FROM t WHERE z IS NOT NULL LIMIT 1", "UndeclaredColumn", "column z"],
    ["DROP TABLE temp.c", "UndeclaredTable", "table temp.c is not declared"],
    [`${copy}; ALTER TABLE c ADD COLUMN b INTEGER`, "UnsupportedTemporaryTable", "temporary"],
    [`${copy}; CREATE INDEX i ON c (a)`, "UnsupportedTemporaryTable", "temporary"],
  ] as const) {
    const [, found, text] = single(`${base}; ${sql}`);
    assert.equal(found, code, sql);
    assert.ok(text.includes(message), `${sql}: ${text}`);
  }
  // Nothing more is reported on a copy that failed.
  assert.equal(
    diagnosticsOf(
      parse(
        `CREATE TEMP TABLE c AS SELECT a FROM u; INSERT INTO c (a) SELECT a FROM temp.c;
         DROP TABLE temp.c`,
      ),
    ).length,
    1,
  );
});

test("unread statements and forms are parse errors saying they are not supported yet", () => {
  for (const [sql, message] of [
    ["DROP TABLE IF EXISTS t", "DROP TABLE IF EXISTS at 1:12 is not supported yet"],
    ["DROP VIEW v CASCADE", "DROP VIEW … CASCADE at 1:13 is not supported yet"],
    ["BEGIN TRANSACTION READ ONLY", "BEGIN … READ at 1:19 is not supported yet"],
    ["BEGIN;\nINSERT INTO t VALUES (1)", "The INSERT statement at 2:1 is not supported yet"],
    ["SELECT 1", "The SELECT statement at 1:1 is not supported yet"],
    [
      "CREATE TEMP TABLE c AS SELECT a + 1 FROM t",
      "A select item other than a column or a CAST of a column at 1:31 is not supported yet",
    ],
    [
      "INSERT INTO t (a) SELECT a FROM u WHERE a",
      "A clause after the FROM table at 1:35 is not supported yet",
    ],
  ] as const) {
    const result = Effect.runSync(Effect.result(dialect.parse(sql)));
    assert.ok(Result.isFailure(result), sql);
    assert.equal(result.failure.message, message, sql);
  }
});
