// `DROP INDEX`, `DROP [MATERIALIZED] VIEW` and `DROP TRIGGER` (ADR 0036 slice S5-2): round trips,
// application in source order and each precondition failure with its statement.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffStructures } from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const model = (sql: string): DatabaseSchema => Effect.runSync(dialect.toDatabaseSchema(parse(sql)));

const diagnosticsOf = (sql: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return (result.failure as { readonly diagnostics: readonly DiffDiagnostic[] }).diagnostics;
};

const equal = (script: string, declared: string) => {
  const diff = Effect.runSync(diffStructures(dialect, model(declared), model(script)));
  assert.deepEqual(diff.changes, [], script);
};

test("the DROP forms round-trip", () => {
  const source = [
    "DROP INDEX i",
    "DROP INDEX CONCURRENTLY s.i",
    "DROP INDEX IF EXISTS i",
    "DROP INDEX CONCURRENTLY IF EXISTS s.i",
    "DROP INDEX i, s.j",
    "DROP INDEX i CASCADE",
    "DROP INDEX CONCURRENTLY IF EXISTS s.i CASCADE",
    "DROP VIEW v",
    'DROP VIEW s."V"',
    "DROP MATERIALIZED VIEW s.m",
    "DROP TRIGGER x ON t",
    'DROP TRIGGER "X" ON s.t',
  ]
    .map((statement) => `${statement};`)
    .join("\n");
  const ast = parse(source);
  const written = Effect.runSync(dialect.format(ast));
  assert.equal(written, source);
  assert.deepEqual(parse(written), ast);
});

test("forms that are not read end with 'is not supported yet'", () => {
  for (const source of [
    "DROP VIEW IF EXISTS v",
    "DROP VIEW v, w",
    "DROP MATERIALIZED VIEW v RESTRICT",
    "DROP TRIGGER IF EXISTS x ON t",
    "DROP TRIGGER x ON t CASCADE",
    "DROP MATERIALIZED TABLE t",
  ]) {
    const result = Effect.runSync(Effect.result(dialect.parse(source)));
    assert.ok(Result.isFailure(result), source);
    assert.match(String(result.failure), /is not supported yet/, source);
  }
});

const setup = [
  "CREATE TABLE p (id integer PRIMARY KEY, code text, ref integer)",
  "CREATE UNIQUE INDEX p_code ON p (code)",
  "CREATE TABLE c (code text REFERENCES p (code))",
  "CREATE VIEW v AS SELECT id FROM p",
  "CREATE VIEW w AS SELECT id FROM v",
  "CREATE MATERIALIZED VIEW m AS SELECT 1 AS a",
  "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS ''",
  "CREATE TRIGGER x BEFORE INSERT ON p FOR EACH ROW EXECUTE FUNCTION f()",
]
  .map((statement) => `${statement};\n`)
  .join("");

test("each precondition failure has its code, statement and message", () => {
  const cases: readonly (readonly [string, string, RegExp])[] = [
    ["DROP INDEX nope", "UndeclaredIndex", /^DROP INDEX public\.nope: index public\.nope is not/],
    ["DROP INDEX p", "WrongObjectKind", /public\.p is a table, not an index/],
    ["DROP INDEX v", "WrongObjectKind", /public\.v is a view, not an index/],
    ["DROP INDEX p_pkey", "DependentObject", /constraint p_pkey of table public\.p depends/],
    ["DROP INDEX p_code", "DependentObject", /constraint c_code_fkey of table public\.c depends/],
    ["DROP VIEW nope", "UndeclaredView", /^DROP VIEW public\.nope: view public\.nope is not/],
    ["DROP VIEW p", "WrongObjectKind", /public\.p is a table, not a view/],
    ["DROP VIEW m", "WrongObjectKind", /public\.m is a materialized view, not a view/],
    ["DROP MATERIALIZED VIEW w", "WrongObjectKind", /public\.w is a view, not a materialized/],
    ["DROP MATERIALIZED VIEW nope", "UndeclaredView", /^DROP MATERIALIZED VIEW public\.nope:/],
    ["DROP VIEW v", "DependentObject", /view public\.w depends on view public\.v/],
    ["DROP TRIGGER nope ON p", "UndeclaredTrigger", /^DROP TRIGGER nope ON public\.p:/],
    ["DROP TRIGGER x ON c", "UndeclaredTrigger", /public\.c has no trigger x/],
    ["DROP TRIGGER x ON nope", "UndeclaredTable", /table public\.nope is not declared/],
    ["DROP TRIGGER x ON p_code", "WrongObjectKind", /public\.p_code is an index/],
  ];
  for (const [source, code, message] of cases) {
    const found = diagnosticsOf(`${setup}${source}`);
    assert.deepEqual(
      found.map((item) => [item.code, item.statement]),
      [[code, 8]],
      source,
    );
    assert.match(found[0]!.message, message, source);
  }
});

test("one missing object gives one diagnostic", () => {
  assert.deepEqual(
    diagnosticsOf("DROP VIEW v;\nDROP VIEW v;\nDROP INDEX i;\nDROP INDEX i").map(
      (item) => item.statement,
    ),
    [0, 2],
  );
});

test("dropped objects go with their triggers and comments, and free their names", () => {
  equal(
    `${setup}COMMENT ON INDEX p_code IS 'i';
COMMENT ON VIEW w IS 'w';
COMMENT ON COLUMN w.id IS 'c';
CREATE TRIGGER y INSTEAD OF INSERT ON w FOR EACH ROW EXECUTE FUNCTION f();
COMMENT ON TRIGGER y ON w IS 'y';
COMMENT ON TRIGGER x ON p IS 'x';
DROP TRIGGER x ON p;
DROP VIEW w;
DROP VIEW v;
DROP MATERIALIZED VIEW m;
DROP TABLE c;
DROP INDEX p_code;
CREATE INDEX p_code ON p (ref);
CREATE VIEW w AS SELECT 1 AS id;
CREATE TRIGGER x BEFORE INSERT ON p FOR EACH ROW EXECUTE FUNCTION f()`,
    `CREATE TABLE p (id integer PRIMARY KEY, code text, ref integer);
CREATE INDEX p_code ON p (ref);
CREATE VIEW w AS SELECT 1 AS id;
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS '';
CREATE TRIGGER x BEFORE INSERT ON p FOR EACH ROW EXECUTE FUNCTION f()`,
  );
});

test("a unique index is dropped while another key serves the foreign keys", () => {
  equal(
    `CREATE TABLE p (code text UNIQUE);
CREATE UNIQUE INDEX i ON p (code);
CREATE TABLE c (code text REFERENCES p (code));
DROP INDEX i`,
    "CREATE TABLE p (code text UNIQUE);\nCREATE TABLE c (code text REFERENCES p (code))",
  );
});

test("concurrent index steps apply like any statement", () => {
  equal(
    `CREATE TABLE t (a integer, b integer);
CREATE INDEX i ON t (a);
DROP INDEX CONCURRENTLY public.i;
CREATE INDEX CONCURRENTLY i ON public.t (b);
COMMENT ON INDEX public.i IS 'b'`,
    `CREATE TABLE t (a integer, b integer);
CREATE INDEX CONCURRENTLY i ON t (b);
COMMENT ON INDEX i IS 'b'`,
  );
});

test("RESTRICT is read and not kept; the list and IF EXISTS are", () => {
  const written = (sql: string) => Effect.runSync(dialect.format(parse(sql)));
  assert.equal(written("DROP INDEX i RESTRICT"), "DROP INDEX i;");
  assert.equal(written("DROP TABLE t RESTRICT"), "DROP TABLE t;");
  assert.equal(written("DROP TABLE IF EXISTS a, b RESTRICT"), "DROP TABLE IF EXISTS a, b;");
  assert.deepEqual(parse("DROP INDEX CONCURRENTLY IF EXISTS s.i, j"), [
    {
      _tag: "DropIndex",
      concurrently: true,
      ifExists: true,
      indexes: [{ name: "i", schema: "s" }, { name: "j" }],
    },
  ]);
});

const indexSetup = `CREATE TABLE t (a integer, b integer);
CREATE INDEX i ON t (a);
CREATE INDEX j ON t (b);
CREATE VIEW v AS SELECT a FROM t;
`;

test("DROP INDEX of a list is all or none", () => {
  equal(
    `${indexSetup}DROP INDEX i, j`,
    `CREATE TABLE t (a integer, b integer);${"\n"}CREATE VIEW v AS SELECT a FROM t`,
  );
  const found = diagnosticsOf(`${indexSetup}DROP INDEX i, nope`);
  assert.deepEqual(
    found.map((item) => [item.code, item.statement]),
    [["UndeclaredIndex", 4]],
  );
  // Nothing was dropped: the index is still there to be dropped.
  equal(`${indexSetup}DROP INDEX i, j;\nCREATE INDEX i ON t (a)`, `${indexSetup}DROP INDEX j`);
});

test("DROP INDEX IF EXISTS skips the missing names and keeps the other kinds refused", () => {
  equal(
    `${indexSetup}DROP INDEX IF EXISTS nope, i, other.nope`,
    `CREATE TABLE t (a integer, b integer);\nCREATE INDEX j ON t (b);\nCREATE VIEW v AS SELECT a FROM t`,
  );
  equal(`${indexSetup}DROP INDEX IF EXISTS nope`, indexSetup);
  assert.deepEqual(
    diagnosticsOf(`${indexSetup}DROP INDEX IF EXISTS i, v`).map((item) => item.code),
    ["WrongObjectKind"],
  );
  assert.deepEqual(
    diagnosticsOf(`${indexSetup}DROP INDEX IF EXISTS t`).map((item) => item.code),
    ["WrongObjectKind"],
  );
  assert.deepEqual(
    diagnosticsOf("CREATE TABLE t (a integer PRIMARY KEY);\nDROP INDEX IF EXISTS t_pkey").map(
      (item) => item.code,
    ),
    ["DependentObject"],
  );
});

test("DROP INDEX CONCURRENTLY refuses a list, and IF EXISTS replays as the plain drop", () => {
  const found = diagnosticsOf(`${indexSetup}DROP INDEX CONCURRENTLY IF EXISTS i, j`);
  assert.deepEqual(
    found.map((item) => item.code),
    ["IncompatibleChange"],
  );
  assert.match(
    found[0]!.message,
    /DROP INDEX CONCURRENTLY does not support dropping multiple objects/,
  );
  equal(
    `${indexSetup}DROP INDEX CONCURRENTLY IF EXISTS i`,
    `CREATE TABLE t (a integer, b integer);\nCREATE INDEX j ON t (b);\nCREATE VIEW v AS SELECT a FROM t`,
  );
});

test("a list of indexes counts the keys that remain together", () => {
  const unique = `CREATE TABLE p (code text);
CREATE UNIQUE INDEX a ON p (code);
CREATE UNIQUE INDEX b ON p (code);
CREATE TABLE c (code text REFERENCES p (code));
`;
  assert.deepEqual(
    diagnosticsOf(`${unique}DROP INDEX a, b`).map((item) => item.code),
    ["DependentObject"],
  );
  equal(
    `${unique}DROP INDEX a`,
    `CREATE TABLE p (code text);\nCREATE UNIQUE INDEX b ON p (code);\nCREATE TABLE c (code text REFERENCES p (code))`,
  );
});

test("DROP TABLE IF EXISTS skips what is missing and drops the rest", () => {
  equal(
    "CREATE TABLE a (x integer);\nCREATE TABLE b (y integer);\nDROP TABLE IF EXISTS a, nope, b",
    "",
  );
  equal("CREATE TABLE a (x integer);\nDROP TABLE IF EXISTS nope", "CREATE TABLE a (x integer)");
  equal("CREATE TEMP TABLE t (x integer);\nDROP TABLE IF EXISTS t, nope", "");
  const kinds = diagnosticsOf(`${indexSetup}DROP TABLE IF EXISTS t, v`);
  assert.deepEqual(
    kinds.map((item) => item.code),
    ["WrongObjectKind"],
  );
  assert.deepEqual(
    diagnosticsOf("CREATE TABLE a (x integer);\nDROP TABLE IF EXISTS a;\nDROP TABLE a").map(
      (item) => item.code,
    ),
    ["UndeclaredTable"],
  );
});

test("DROP TABLE IF EXISTS refuses an external table as it does without IF EXISTS", () => {
  const external = "DECLARE EXTERNAL TABLE ext.t (a integer);\n";
  const withoutIfExists = diagnosticsOf(`${external}DROP TABLE ext.t`).map((item) => item.code);
  assert.deepEqual(
    diagnosticsOf(`${external}DROP TABLE IF EXISTS ext.t`).map((item) => item.code),
    withoutIfExists,
  );
  assert.equal(withoutIfExists.length, 1);
});

test("TableDropped is told for each table that is dropped and for no skipped name", () => {
  const dropped = (sql: string) =>
    Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)))
      .flatMap((flow) => (flow._tag === "StructureFlow" ? flow.steps : []))
      .flatMap((step) => (step._tag === "TableDropped" ? [step.table.name] : []));
  assert.deepEqual(
    dropped(
      "CREATE TABLE a (x integer);\nCREATE TABLE b (y integer);\nDROP TABLE IF EXISTS a, nope, b",
    ),
    ["a", "b"],
  );
  assert.deepEqual(dropped("DROP TABLE IF EXISTS nope"), []);
});

const cascadeBase = `CREATE TABLE p (id integer PRIMARY KEY, code text UNIQUE);
CREATE TABLE c (id integer PRIMARY KEY, p integer REFERENCES p, q text REFERENCES p (code));
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS '';
CREATE VIEW v AS SELECT id FROM p;
CREATE VIEW w AS SELECT id FROM v;
CREATE MATERIALIZED VIEW m AS SELECT id FROM w;
CREATE TRIGGER y INSTEAD OF INSERT ON w FOR EACH ROW EXECUTE FUNCTION f();
COMMENT ON VIEW w IS 'w';
COMMENT ON CONSTRAINT c_p_fkey ON c IS 'fk';
`;

const cascadeKept = `CREATE TABLE c (id integer PRIMARY KEY, p integer, q text);
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS '';
`;

test("DROP TABLE CASCADE drops the readers, recursively, and the foreign keys, not their tables", () => {
  equal(`${cascadeBase}DROP TABLE p CASCADE`, cascadeKept);
  // The names the views had are free again.
  equal(
    `${cascadeBase}DROP TABLE p CASCADE;\nCREATE VIEW v AS SELECT 1 AS id; CREATE VIEW w AS SELECT 1 AS id`,
    `${cascadeKept}CREATE VIEW v AS SELECT 1 AS id; CREATE VIEW w AS SELECT 1 AS id`,
  );
  equal(
    `${cascadeBase}DROP TABLE IF EXISTS p, nope, c CASCADE`,
    `CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS '';\n`,
  );
});

test("DROP TABLE CASCADE takes the defaults that use a sequence its table owns", () => {
  equal(
    `CREATE TABLE a (n serial); CREATE TABLE b (n integer DEFAULT nextval('a_n_seq'));
     DROP TABLE a CASCADE`,
    "CREATE TABLE b (n integer)",
  );
});

test("RESTRICT and no option refuse with the same dependent as before", () => {
  const cases: readonly (readonly [string, RegExp])[] = [
    ["DROP TABLE p", /^DROP TABLE public\.p: view public\.v depends on table public\.p$/],
    ["DROP TABLE p RESTRICT", /view public\.v depends on table public\.p$/],
    ["DROP INDEX p_code_key RESTRICT", /constraint p_code_key of table public\.p depends on index/],
    ["ALTER TABLE p DROP COLUMN id", /view public\.v depends on column id/],
    ["ALTER TABLE p DROP COLUMN id RESTRICT", /view public\.v depends on column id/],
    [
      "ALTER TABLE p DROP CONSTRAINT p_code_key",
      /constraint c_q_fkey of table public\.c depends on constraint p_code_key/,
    ],
    [
      "ALTER TABLE p DROP CONSTRAINT p_code_key RESTRICT",
      /constraint c_q_fkey of table public\.c depends/,
    ],
  ];
  for (const [source, message] of cases) {
    const found = diagnosticsOf(`${cascadeBase}${source}`);
    assert.deepEqual(
      found.map((item) => item.code),
      ["DependentObject"],
      source,
    );
    assert.match(found[0]!.message, message, source);
  }
});

test("DROP INDEX CASCADE drops the foreign keys that need the index; CONCURRENTLY refuses it", () => {
  const base = `CREATE TABLE p (code text); CREATE UNIQUE INDEX p_code ON p (code);
    CREATE TABLE c (q text REFERENCES p (code), r text);`;
  equal(
    `${base} DROP INDEX p_code CASCADE`,
    "CREATE TABLE p (code text); CREATE TABLE c (q text, r text)",
  );
  assert.deepEqual(
    diagnosticsOf(`${base} DROP INDEX p_code`).map((item) => item.code),
    ["DependentObject"],
  );
  const refused = diagnosticsOf(`${base} DROP INDEX CONCURRENTLY p_code CASCADE`);
  assert.deepEqual(
    refused.map((item) => [item.code, item.message]),
    [
      [
        "IncompatibleChange",
        "DROP INDEX public.p_code: DROP INDEX CONCURRENTLY does not support CASCADE",
      ],
    ],
  );
  // The index of a constraint still refuses: only its constraint drops it.
  assert.deepEqual(
    diagnosticsOf(`${cascadeBase}DROP INDEX p_code_key CASCADE`).map((item) => item.code),
    ["DependentObject"],
  );
});

test("DROP COLUMN CASCADE drops generated columns, readers, foreign keys, triggers and defaults", () => {
  const base = `CREATE TABLE t (a integer, b integer UNIQUE, g integer GENERATED ALWAYS AS (b + 1) STORED, s serial);
    CREATE TABLE r (b integer REFERENCES t (b), n integer DEFAULT nextval('t_s_seq'));
    CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS '';
    CREATE TRIGGER x BEFORE UPDATE OF b ON t FOR EACH ROW EXECUTE FUNCTION f();
    CREATE VIEW vh AS SELECT g FROM t;
    CREATE VIEW va AS SELECT a FROM t;
  `;
  equal(
    `${base} ALTER TABLE t DROP COLUMN b CASCADE`,
    `CREATE TABLE t (a integer, s serial); CREATE TABLE r (b integer, n integer DEFAULT nextval('t_s_seq'));
     CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS '';
     CREATE VIEW va AS SELECT a FROM t`,
  );
  equal(
    `${base} ALTER TABLE t DROP COLUMN s CASCADE`,
    `CREATE TABLE t (a integer, b integer UNIQUE, g integer GENERATED ALWAYS AS (b + 1) STORED);
     CREATE TABLE r (b integer REFERENCES t (b), n integer);
     CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS '';
     CREATE TRIGGER x BEFORE UPDATE OF b ON t FOR EACH ROW EXECUTE FUNCTION f();
     CREATE VIEW vh AS SELECT g FROM t; CREATE VIEW va AS SELECT a FROM t`,
  );
  for (const [source, dependent] of [
    ["ALTER TABLE t DROP COLUMN b", /constraint r_b_fkey of table public\.r depends on column b/],
    ["ALTER TABLE t DROP COLUMN g", /view public\.vh depends on column g/],
    [
      "ALTER TABLE t DROP COLUMN s",
      /the default of column n of table public\.r depends on sequence public\.t_s_seq/,
    ],
  ] as const) {
    const found = diagnosticsOf(`${base} ${source}`);
    assert.deepEqual(
      found.map((item) => item.code),
      ["DependentObject"],
      source,
    );
    assert.match(found[0]!.message, dependent, source);
  }
});

test("DROP CONSTRAINT CASCADE drops the foreign keys that need a key, the constraint only", () => {
  equal(
    `${cascadeBase}ALTER TABLE p DROP CONSTRAINT p_pkey CASCADE`,
    `CREATE TABLE p (id integer NOT NULL, code text UNIQUE);
     CREATE TABLE c (id integer PRIMARY KEY, p integer, q text REFERENCES p (code));
     CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS '';
     CREATE VIEW v AS SELECT id FROM p; CREATE VIEW w AS SELECT id FROM v;
     CREATE MATERIALIZED VIEW m AS SELECT id FROM w;
     CREATE TRIGGER y INSTEAD OF INSERT ON w FOR EACH ROW EXECUTE FUNCTION f();
     COMMENT ON VIEW w IS 'w'`,
  );
  // One statement drops a constraint and the foreign key that needs it, all or none.
  equal(
    `${cascadeBase}ALTER TABLE p DROP CONSTRAINT p_code_key CASCADE, DROP COLUMN id CASCADE`,
    `CREATE TABLE p (code text);
     CREATE TABLE c (id integer PRIMARY KEY, p integer, q text);
     CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS '';`,
  );
});
