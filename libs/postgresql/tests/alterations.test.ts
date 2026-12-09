// `DROP TABLE` and the `ALTER TABLE` actions of ADR 0036 slice S5-1: round trips, application in
// source order, each precondition failure with its statement, dependents and carried renames.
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

test("the new statements round-trip, keeping optional words", () => {
  const source = [
    "DROP TABLE a, s.b",
    'ALTER TABLE ONLY s.t RENAME TO "U"',
    "ALTER TABLE t ADD COLUMN c TEXT NOT NULL DEFAULT 'x'",
    "ALTER TABLE t ADD c INTEGER",
    "ALTER TABLE t DROP COLUMN c",
    "ALTER TABLE t DROP c",
    "ALTER TABLE t RENAME COLUMN a TO b",
    "ALTER TABLE t RENAME a TO b",
    "ALTER TABLE t DROP CONSTRAINT k",
    "ALTER TABLE t RENAME CONSTRAINT k TO l",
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
    "DROP TABLE IF EXISTS t",
    "DROP TABLE t CASCADE",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS c int",
    "ALTER TABLE t DROP COLUMN IF EXISTS c",
    "ALTER TABLE t DROP COLUMN c CASCADE",
    "ALTER TABLE t DROP CONSTRAINT c RESTRICT",
    "INSERT INTO t VALUES (1) RETURNING a",
    "DROP ROLE s",
  ]) {
    const result = Effect.runSync(Effect.result(dialect.parse(source)));
    assert.ok(Result.isFailure(result), source);
    assert.match(String(result.failure), /is not supported yet/, source);
  }
});

const setup =
  "CREATE TABLE p (id integer PRIMARY KEY, code text UNIQUE);\n" +
  "CREATE TABLE c (id integer, p integer REFERENCES p, g integer GENERATED ALWAYS AS (id) STORED);\n" +
  "CREATE VIEW v AS SELECT code FROM p;\n";

test("each precondition failure has its code and statement", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["DROP TABLE nope", "UndeclaredTable"],
    ["DROP TABLE v", "WrongObjectKind"],
    ["DROP TABLE p", "DependentObject"],
    ["DROP TABLE c, nope", "UndeclaredTable"],
    ["ALTER TABLE nope RENAME TO x", "UndeclaredTable"],
    ["ALTER TABLE v RENAME TO x", "AlterTableTargetNotTable"],
    ["ALTER TABLE p RENAME TO c", "RelationNameCollision"],
    ["ALTER TABLE p RENAME TO p_pkey", "RelationNameCollision"],
    ["ALTER TABLE nope ADD COLUMN x integer", "UndeclaredTable"],
    ["ALTER TABLE p ADD COLUMN code integer", "DuplicateColumn"],
    ["ALTER TABLE p ADD COLUMN x public.nope", "UndeclaredType"],
    ["ALTER TABLE p ADD COLUMN x integer DEFAULT nextval('nope')", "UndeclaredSequence"],
    ["ALTER TABLE p ADD COLUMN x integer PRIMARY KEY", "IncompatibleChange"],
    ["ALTER TABLE p ADD COLUMN x integer REFERENCES nope", "UndeclaredTable"],
    ["ALTER TABLE p ADD COLUMN x integer REFERENCES c (id)", "MissingReferencedKey"],
    ["ALTER TABLE p ADD COLUMN x integer CONSTRAINT p_pkey UNIQUE", "DuplicateConstraintName"],
    ["ALTER TABLE p ADD UNIQUE (nope)", "UndeclaredColumn"],
    ["ALTER TABLE p ADD CHECK (nope > 0)", "UndeclaredColumn"],
    ["ALTER TABLE p ADD PRIMARY KEY (code)", "IncompatibleChange"],
    ["ALTER TABLE c ADD CONSTRAINT p UNIQUE (id)", "DuplicateConstraintName"],
    ["ALTER TABLE c ADD FOREIGN KEY (id) REFERENCES nope", "UndeclaredTable"],
    ["ALTER TABLE c ADD FOREIGN KEY (id) REFERENCES p (nope)", "UndeclaredColumn"],
    ["ALTER TABLE p ADD FOREIGN KEY (id) REFERENCES c (id)", "MissingReferencedKey"],
    ["ALTER TABLE p DROP COLUMN nope", "UndeclaredColumn"],
    ["ALTER TABLE p DROP COLUMN code", "DependentObject"],
    ["ALTER TABLE p DROP COLUMN id", "DependentObject"],
    ["ALTER TABLE c DROP COLUMN id", "DependentObject"],
    ["ALTER TABLE p RENAME COLUMN nope TO x", "UndeclaredColumn"],
    ["ALTER TABLE p RENAME COLUMN id TO code", "DuplicateColumn"],
    ["ALTER TABLE p DROP CONSTRAINT nope", "UndeclaredConstraint"],
    ["ALTER TABLE p DROP CONSTRAINT p_pkey", "DependentObject"],
    ["ALTER TABLE p DROP CONSTRAINT p_id_not_null", "IncompatibleChange"],
    ["ALTER TABLE p RENAME CONSTRAINT nope TO x", "UndeclaredConstraint"],
    ["ALTER TABLE p RENAME CONSTRAINT p_pkey TO p_code_key", "DuplicateConstraintName"],
    ["ALTER TABLE p RENAME CONSTRAINT p_pkey TO c", "DuplicateConstraintName"],
  ];
  for (const [source, code] of cases) {
    assert.deepEqual(
      diagnosticsOf(`${setup}${source}`).map((item) => [item.code, item.statement]),
      [[code, 3]],
      source,
    );
  }
  assert.deepEqual(
    diagnosticsOf("CREATE TABLE t (a integer);\nALTER TABLE t DROP COLUMN a").map((item) => [
      item.code,
      item.statement,
    ]),
    [["IncompatibleChange", 1]],
  );
  assert.deepEqual(
    diagnosticsOf("CREATE TYPE e AS ENUM (); CREATE TABLE t (); ALTER TABLE t RENAME TO e").map(
      (item) => [item.code, item.statement],
    ),
    [["DuplicateType", 2]],
  );
});

test("messages start with the verb and target; a failed statement silences its names", () => {
  assert.deepEqual(
    diagnosticsOf(
      "ALTER TABLE a ADD COLUMN b integer;\nALTER TABLE a DROP COLUMN b;\nCREATE TABLE a (x integer);\nALTER TABLE a DROP COLUMN b",
    ).map((item) => item.message),
    ["ALTER TABLE public.a ADD COLUMN b: table public.a is not declared by an earlier statement"],
  );
});

test("combined documents locate a diagnostic in its document", () => {
  const combined = dialect.combineSchemas!([
    parse("CREATE TABLE a (); CREATE TABLE b ()"),
    parse("DROP TABLE a; DROP TABLE a"),
  ]);
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(combined)));
  assert.ok(Result.isFailure(result));
  const [first] = (result.failure as { readonly diagnostics: readonly DiffDiagnostic[] })
    .diagnostics;
  assert.deepEqual([first!.document, first!.statement], [1, 1]);
});

test("DROP TABLE removes what belongs to the table, and a list is all or none", () => {
  equal(
    `CREATE TABLE keep (a integer);
     CREATE TABLE p (id serial PRIMARY KEY, a integer);
     CREATE TABLE c (p integer REFERENCES p);
     CREATE SEQUENCE s OWNED BY p.a;
     CREATE INDEX i ON p (a);
     CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     CREATE TRIGGER g BEFORE INSERT ON p FOR EACH ROW EXECUTE FUNCTION f();
     COMMENT ON TABLE p IS 'p'; COMMENT ON INDEX i IS 'i'; COMMENT ON SEQUENCE s IS 's';
     DROP TABLE p, c;
     CREATE TABLE p (id integer);
     CREATE INDEX i ON p (id)`,
    `CREATE TABLE keep (a integer);
     CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     CREATE TABLE p (id integer);
     CREATE INDEX i ON p (id)`,
  );
  assert.deepEqual(
    diagnosticsOf(
      "CREATE TABLE a (x serial); CREATE TABLE b (y integer DEFAULT nextval('a_x_seq')); DROP TABLE a",
    ).map((item) => item.code),
    ["DependentObject"],
  );
});

test("DROP COLUMN removes the indexes and constraints that involve the column", () => {
  equal(
    `CREATE TABLE t (a integer, b integer, c integer CHECK (b > 0), PRIMARY KEY (a, b), UNIQUE (b, c), CHECK (a < c));
     CREATE INDEX i ON t (c, a);
     CREATE INDEX j ON t (b) WHERE a > 0;
     CREATE INDEX k ON t (b) INCLUDE (a);
     CREATE INDEX l ON t (c);
     CREATE SEQUENCE s OWNED BY t.a;
     COMMENT ON COLUMN t.a IS 'a'; COMMENT ON INDEX i IS 'i';
     ALTER TABLE t DROP COLUMN a`,
    `CREATE TABLE t (b integer NOT NULL, c integer CHECK (b > 0), UNIQUE (b, c));
     CREATE INDEX l ON t (c)`,
  );
  const trigger =
    "CREATE TABLE t (a integer, b integer); CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'; CREATE TRIGGER g BEFORE UPDATE OF a ON t FOR EACH ROW EXECUTE FUNCTION f();";
  assert.deepEqual(
    diagnosticsOf(`${trigger} ALTER TABLE t DROP COLUMN a`).map((item) => item.code),
    ["DependentObject"],
  );
});

test("DROP CONSTRAINT and RENAME CONSTRAINT act on derived names", () => {
  equal(
    "CREATE TABLE t (a integer PRIMARY KEY, b integer UNIQUE); ALTER TABLE t DROP CONSTRAINT t_pkey; ALTER TABLE t RENAME CONSTRAINT t_b_key TO k; ALTER TABLE t DROP CONSTRAINT t_a_not_null",
    "CREATE TABLE t (a integer, b integer CONSTRAINT k UNIQUE)",
  );
});

test("a table rename carries into every dependent and keeps constraint names", () => {
  equal(
    `CREATE TYPE e AS ENUM ('x');
     CREATE TABLE a (id integer PRIMARY KEY, s e DEFAULT 'x', n serial, CHECK (a.id > 0));
     CREATE TABLE c (p integer REFERENCES a);
     CREATE INDEX i ON a ((a.id + 1));
     CREATE VIEW v AS SELECT a.id FROM a WHERE public.a.id > 0;
     CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     CREATE TRIGGER g BEFORE UPDATE ON a FOR EACH ROW WHEN (old.id > 0) EXECUTE FUNCTION f();
     COMMENT ON TABLE a IS 't'; COMMENT ON COLUMN a.id IS 'c';
     COMMENT ON CONSTRAINT a_pkey ON a IS 'k'; COMMENT ON TRIGGER g ON a IS 'g';
     ALTER TABLE a RENAME TO b`,
    `CREATE TYPE e AS ENUM ('x');
     CREATE SEQUENCE a_n_seq AS integer;
     CREATE TABLE b (id integer CONSTRAINT a_pkey PRIMARY KEY CONSTRAINT a_id_not_null NOT NULL, s e DEFAULT 'x', n integer CONSTRAINT a_n_not_null NOT NULL DEFAULT nextval('a_n_seq'), CONSTRAINT a_id_check CHECK (b.id > 0));
     ALTER SEQUENCE a_n_seq OWNED BY b.n;
     CREATE TABLE c (p integer REFERENCES b);
     CREATE INDEX i ON b ((b.id + 1));
     CREATE VIEW v AS SELECT b.id FROM b WHERE public.b.id > 0;
     CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     CREATE TRIGGER g BEFORE UPDATE ON b FOR EACH ROW WHEN (old.id > 0) EXECUTE FUNCTION f();
     COMMENT ON TABLE b IS 't'; COMMENT ON COLUMN b.id IS 'c';
     COMMENT ON CONSTRAINT a_pkey ON b IS 'k'; COMMENT ON TRIGGER g ON b IS 'g'`,
  );
});

test("a column rename carries into every dependent; views keep their output names", () => {
  equal(
    `CREATE TABLE t (a integer, b integer CHECK (a > b), CONSTRAINT k UNIQUE (a));
     CREATE TABLE c (p integer CONSTRAINT f REFERENCES t (a), FOREIGN KEY (p) REFERENCES t (a));
     CREATE INDEX i ON t (a) INCLUDE (b) WHERE a > 0;
     CREATE SEQUENCE s OWNED BY t.a;
     CREATE VIEW v AS SELECT a, b AS other FROM t WHERE a > 0 ORDER BY a;
     CREATE VIEW w AS SELECT * FROM t;
     CREATE VIEW x AS WITH q AS (SELECT a FROM t) SELECT q.a FROM q;
     CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     CREATE TRIGGER g BEFORE UPDATE OF a ON t FOR EACH ROW WHEN (new.a > 0) EXECUTE FUNCTION f();
     COMMENT ON COLUMN t.a IS 'a';
     ALTER TABLE t RENAME COLUMN a TO z`,
    `CREATE TABLE t (z integer, b integer CHECK (z > b), CONSTRAINT k UNIQUE (z));
     CREATE TABLE c (p integer CONSTRAINT f REFERENCES t (z), FOREIGN KEY (p) REFERENCES t (z));
     CREATE INDEX i ON t (z) INCLUDE (b) WHERE z > 0;
     CREATE SEQUENCE s OWNED BY t.z;
     CREATE VIEW v AS SELECT z AS a, b AS other FROM t WHERE z > 0 ORDER BY a;
     CREATE VIEW w AS SELECT z AS a, b FROM t;
     CREATE VIEW x AS WITH q AS (SELECT z AS a FROM t) SELECT q.a FROM q;
     CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     CREATE TRIGGER g BEFORE UPDATE OF z ON t FOR EACH ROW WHEN (new.z > 0) EXECUTE FUNCTION f();
     COMMENT ON COLUMN t.z IS 'a'`,
  );
});

test("ADD COLUMN appends the column with its sequence and foreign key", () => {
  equal(
    "CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE t (a integer); ALTER TABLE t ADD COLUMN n serial; ALTER TABLE t ADD p integer REFERENCES p",
    "CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE t (a integer, n serial, p integer REFERENCES p)",
  );
});

test("an index fails on a column that its table does not have", () => {
  for (const index of [
    "CREATE INDEX i ON a (x)",
    "CREATE INDEX i ON a ((x + 1))",
    "CREATE INDEX i ON a ((a.x + 1))",
    "CREATE INDEX i ON a (y) WHERE x > 0",
    "CREATE INDEX i ON a (y) INCLUDE (x)",
  ]) {
    const diagnostics = diagnosticsOf(`CREATE TABLE a (y int); ${index};`);
    assert.deepEqual(
      diagnostics.map(({ code, column, missing, statement }) => ({
        code,
        column,
        missing,
        statement,
      })),
      [
        {
          code: "UndeclaredColumn",
          column: "x",
          missing: { table: { name: "a", schema: "public" } },
          statement: 1,
        },
      ],
      index,
    );
    assert.equal(
      diagnostics[0]!.message,
      "Index public.i reads column x, which table public.a does not declare",
    );
  }
  // The refused index takes no name.
  assert.deepEqual(
    diagnosticsOf(
      "CREATE TABLE a (y int); CREATE INDEX i ON a (x); CREATE TABLE i (z int); DROP TABLE n",
    ).map(({ statement }) => statement),
    [1, 3],
  );
});

test("an index on the old name of a renamed column fails", () => {
  const renamed = "CREATE TABLE a (x int); ALTER TABLE a RENAME COLUMN x TO y;";
  assert.deepEqual(
    diagnosticsOf(`${renamed} CREATE INDEX i ON a (x)`).map(({ code, statement }) => ({
      code,
      statement,
    })),
    [{ code: "UndeclaredColumn", statement: 2 }],
  );
  model(`${renamed} CREATE INDEX i ON a (y)`);
});

test("an index names its columns as PostgreSQL accepts them", () => {
  for (const index of [
    "CREATE INDEX i ON a ((a.y + 1))",
    "CREATE INDEX i ON a ((public.a.y + 1))",
    "CREATE INDEX i ON a (y) WHERE a.y > 0 AND public.a.y > 0",
    // The table's name alone is its whole row.
    "CREATE INDEX i ON a ((a IS NULL))",
    "CREATE INDEX i ON a (y) WHERE a IS NOT NULL",
    // Refused by PostgreSQL as system columns, which replay does not check.
    "CREATE INDEX i ON a (ctid)",
    "CREATE INDEX i ON a (y) INCLUDE (ctid)",
  ]) {
    model(`CREATE TABLE a (y int); ${index}`);
  }
});
