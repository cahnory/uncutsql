// `DROP SEQUENCE`, the `ALTER SEQUENCE` actions and `DROP FUNCTION` (ADR 0036 slice S5-4): round
// trips, application in source order and each precondition failure with its statement.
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

/** The last statement of `sql`, and only it, fails with `code`. */
const fails = (sql: string, code: string, message: RegExp) => {
  const found = diagnosticsOf(sql);
  assert.deepEqual(
    found.map((item) => [item.code, item.statement]),
    [[code, parse(sql).length - 1]],
    `${sql}: ${found.map((item) => item.message).join("; ")}`,
  );
  assert.match(found[0]!.message, message);
};

test("the sequence and function forms round-trip", () => {
  const source = [
    "DROP SEQUENCE s",
    'DROP SEQUENCE a.s, "T"',
    "DROP SEQUENCE IF EXISTS s, a.r CASCADE",
    "ALTER SEQUENCE s RENAME TO r",
    'ALTER SEQUENCE a.s RENAME TO "R"',
    "ALTER SEQUENCE s OWNED BY NONE",
    "ALTER SEQUENCE s OWNED BY a.t.c",
    "ALTER SEQUENCE s AS SMALLINT",
    "ALTER SEQUENCE s AS INTEGER START WITH 2 INCREMENT BY -1 MINVALUE -9 MAXVALUE 9 CACHE 2 CYCLE",
    "ALTER SEQUENCE s NO MINVALUE NO MAXVALUE NO CYCLE",
    "DROP FUNCTION f()",
    "DROP FUNCTION a.f(INTEGER, CHARACTER VARYING), g(public.state[])",
    "DROP FUNCTION f",
    "DROP FUNCTION IF EXISTS f(IN a INTEGER, OUT b TEXT, VARIADIC INTEGER[]), g CASCADE",
    "DROP PROCEDURE p(INOUT INTEGER)",
    "DROP PROCEDURE IF EXISTS p, a.q()",
    "DROP ROUTINE r(INTEGER) CASCADE",
    "DROP ROUTINE IF EXISTS r",
  ]
    .map((statement) => `${statement};`)
    .join("\n");
  const ast = parse(source);
  const written = Effect.runSync(dialect.format(ast));
  assert.equal(written, source);
  assert.deepEqual(parse(written), ast);
  assert.deepEqual(parse(JSON.parse(JSON.stringify(written)) as string), ast);
});

test("DROP FUNCTION, PROCEDURE and ROUTINE keep the keyword, the flags and the argument list", () => {
  assert.deepEqual(
    parse("DROP FUNCTION IF EXISTS f, a.g(IN x integer) RESTRICT; DROP ROUTINE h() CASCADE"),
    [
      {
        _tag: "DropFunction",
        functions: [
          { name: "f" },
          {
            arguments: [{ mode: "IN", name: "x", type: { name: "integer" } }],
            name: "g",
            schema: "a",
          },
        ],
        ifExists: true,
        kind: "FUNCTION",
      },
      {
        _tag: "DropFunction",
        cascade: true,
        functions: [{ arguments: [], name: "h" }],
        kind: "ROUTINE",
      },
    ],
  );
  for (const source of ["DROP FUNCTION", "DROP FUNCTION f(", "DROP PROCEDURE f CASCADE RESTRICT"]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(dialect.parse(source)))), source);
  }
});

const sequence = (sql: string) => model(sql).sequences![0]!.definition;

test("ALTER SEQUENCE options change the stored values as PostgreSQL does", () => {
  // A changed increment moves no stored bound or start.
  equal(
    "CREATE SEQUENCE s; ALTER SEQUENCE s INCREMENT BY -1",
    "CREATE SEQUENCE s INCREMENT BY -1 MINVALUE 1 MAXVALUE 9223372036854775807 START 1",
  );
  // `AS` moves the bounds that are the old type's extremes.
  equal("CREATE SEQUENCE s; ALTER SEQUENCE s AS smallint", "CREATE SEQUENCE s AS smallint");
  equal(
    "CREATE SEQUENCE s AS smallint INCREMENT -1; ALTER SEQUENCE s AS bigint",
    "CREATE SEQUENCE s AS bigint INCREMENT -1",
  );
  equal(
    "CREATE SEQUENCE s MAXVALUE 100; ALTER SEQUENCE s AS integer",
    "CREATE SEQUENCE s AS integer MAXVALUE 100",
  );
  equal(
    "CREATE SEQUENCE s MINVALUE 5 MAXVALUE 9 CYCLE CACHE 4; ALTER SEQUENCE s NO MAXVALUE NO CYCLE CACHE 1",
    "CREATE SEQUENCE s MINVALUE 5",
  );
  assert.deepEqual(sequence("CREATE SEQUENCE s START 3; ALTER SEQUENCE s START 7"), {
    dataType: "bigint",
    start: "7",
  });
});

test("RENAME TO carries into defaults, views and comments", () => {
  equal(
    `CREATE SEQUENCE s; CREATE TABLE t (a bigint DEFAULT nextval('s'));
     CREATE VIEW v AS SELECT last_value FROM s; COMMENT ON SEQUENCE s IS 'x';
     ALTER SEQUENCE s RENAME TO r`,
    `CREATE SEQUENCE r; CREATE TABLE t (a bigint DEFAULT nextval('r'));
     CREATE VIEW v AS SELECT last_value FROM r; COMMENT ON SEQUENCE r IS 'x'`,
  );
});

test("OWNED BY NONE detaches the owner, which a drop of its table then keeps", () => {
  equal(
    "CREATE TABLE t (a integer); CREATE SEQUENCE s OWNED BY t.a; ALTER SEQUENCE s OWNED BY NONE; DROP TABLE t",
    "CREATE SEQUENCE s",
  );
  equal("CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY NONE", "CREATE SEQUENCE s");
});

test("DROP SEQUENCE and DROP FUNCTION remove comments and free the name", () => {
  equal(
    "CREATE SEQUENCE s; COMMENT ON SEQUENCE s IS 'x'; DROP SEQUENCE s RESTRICT; CREATE SEQUENCE s",
    "CREATE SEQUENCE s",
  );
  const create = "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'x'";
  equal(
    `${create}; COMMENT ON FUNCTION f(integer) IS 'x'; DROP FUNCTION f(int4) RESTRICT; ${create}`,
    create,
  );
  // A dependent that is dropped with the function does not hold it back.
  equal(
    `CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS '1';
     CREATE FUNCTION g(a integer DEFAULT f()) RETURNS integer LANGUAGE sql AS '1';
     DROP FUNCTION f(), g(integer) RESTRICT; CREATE TABLE t (a integer)`,
    "CREATE TABLE t (a integer)",
  );
  equal(
    `CREATE TYPE e AS ENUM (); CREATE FUNCTION f(e) RETURNS integer LANGUAGE sql AS '1';
     DROP FUNCTION f(public.e) RESTRICT; DROP TYPE e`,
    "",
  );
});

test("each sequence precondition fails at its statement", () => {
  const table = "CREATE TABLE t (a integer);";
  for (const action of ["RENAME TO r", "OWNED BY NONE", "CYCLE"]) {
    fails(
      `ALTER SEQUENCE s ${action}`,
      "UndeclaredSequence",
      /^ALTER SEQUENCE public\.s.*: sequence public\.s is not declared/,
    );
    fails(`${table} ALTER SEQUENCE t ${action}`, "NotASequence", /public\.t is a table/);
  }
  fails(
    "CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY t.a",
    "UndeclaredSequenceOwner",
    /^ALTER SEQUENCE public\.s OWNED BY t\.a: /,
  );
  fails(
    `${table} CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY t.z`,
    "UndeclaredSequenceOwner",
    /does not declare column z/,
  );
  fails(
    `CREATE SCHEMA o; CREATE TABLE o.t (a integer); CREATE SEQUENCE s; ALTER SEQUENCE s OWNED BY o.t.a`,
    "SequenceOwnerSchema",
    /another schema/,
  );
  fails(
    "CREATE SEQUENCE s; CREATE SEQUENCE r; ALTER SEQUENCE s RENAME TO r",
    "RelationNameCollision",
    /^ALTER SEQUENCE public\.s RENAME TO r: the name is taken by a sequence/,
  );
  fails(
    `CREATE SEQUENCE s; ALTER SEQUENCE s RENAME TO ${"r".repeat(64)}`,
    "NameTooLong",
    /longer than/,
  );
  for (const options of ["INCREMENT 0", "CACHE 0", "AS text", "MAXVALUE 0", "START 0"]) {
    fails(
      `CREATE SEQUENCE s; ALTER SEQUENCE s ${options}`,
      "InvalidSequenceOptions",
      /public\.s: /,
    );
  }
  fails(
    "CREATE SEQUENCE s MAXVALUE 100000; ALTER SEQUENCE s AS smallint",
    "InvalidSequenceOptions",
    /out of range/,
  );
  fails("DROP SEQUENCE s RESTRICT", "UndeclaredSequence", /^DROP SEQUENCE public\.s: /);
  fails(`${table} DROP SEQUENCE t RESTRICT`, "WrongObjectKind", /public\.t is a table/);
  fails(
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint DEFAULT nextval('s')); DROP SEQUENCE s RESTRICT",
    "DependentObject",
    /the default of column a of table public\.t depends on sequence public\.s/,
  );
  fails(
    "CREATE TABLE t (a serial); DROP SEQUENCE t_a_seq RESTRICT",
    "DependentObject",
    /depends on sequence/,
  );
});

test("a drop of several sequences or functions applies all or none", () => {
  for (const sql of [
    "CREATE SEQUENCE s; DROP SEQUENCE s, z RESTRICT; ALTER SEQUENCE s CYCLE",
    "CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS '1'; DROP FUNCTION f(), z() RESTRICT; COMMENT ON FUNCTION f() IS 'x'",
  ]) {
    assert.deepEqual(
      diagnosticsOf(sql).map((item) => item.statement),
      [1],
      sql,
    );
  }
});

test("DROP FUNCTION is refused by a missing signature and by each dependent", () => {
  const f = "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql IMMUTABLE AS '1';";
  const drop = "DROP FUNCTION f(integer) RESTRICT";
  fails(
    drop,
    "UndeclaredFunction",
    /^DROP FUNCTION public\.f\(integer\): function public\.f\(.*does not exist/i,
  );
  fails(`${f} DROP FUNCTION f(text) RESTRICT`, "UndeclaredFunction", /does not exist/);
  fails(`DROP FUNCTION f(missing) RESTRICT`, "UndeclaredType", /missing/);
  fails(
    `${f} CREATE TABLE t (a integer DEFAULT f(1)); ${drop}`,
    "DependentObject",
    /the default of column a of table public\.t depends on function/,
  );
  fails(
    `${f} CREATE TABLE t (a integer CHECK (f(a) > 0)); ${drop}`,
    "DependentObject",
    /check constraint.*of table public\.t depends on function/,
  );
  fails(
    `${f} CREATE TABLE t (a integer); ALTER TABLE t ADD CONSTRAINT c CHECK (f(a) > 0); ${drop}`,
    "DependentObject",
    /check constraint c of table public\.t/,
  );
  fails(
    `CREATE FUNCTION g() RETURNS trigger LANGUAGE plpgsql AS ''; CREATE TABLE t (a integer);
     CREATE TRIGGER x BEFORE INSERT ON t FOR EACH ROW EXECUTE FUNCTION g();
     DROP FUNCTION g() RESTRICT`,
    "DependentObject",
    /trigger x on public\.t depends on function public\.g/,
  );
  fails(
    `${f} CREATE TABLE t (a integer); CREATE INDEX i ON t (f(a)); ${drop}`,
    "DependentObject",
    /index i of table public\.t/,
  );
});

test("DROP SEQUENCE takes lists, IF EXISTS and CASCADE", () => {
  const ast = parse("DROP SEQUENCE IF EXISTS a.s, t CASCADE; DROP SEQUENCE u RESTRICT");
  assert.deepEqual(ast[0], {
    _tag: "DropSequence",
    cascade: true,
    ifExists: true,
    sequences: [{ name: "s", schema: "a" }, { name: "t" }],
  });
  assert.deepEqual(ast[1], { _tag: "DropSequence", sequences: [{ name: "u" }] });
  equal("CREATE SEQUENCE s; CREATE SEQUENCE r; DROP SEQUENCE s, r", "");
  // IF EXISTS skips what nothing has, and drops the rest.
  equal("CREATE SEQUENCE r; DROP SEQUENCE IF EXISTS missing, r", "");
  equal("CREATE SEQUENCE r; DROP SEQUENCE IF EXISTS missing", "CREATE SEQUENCE r");
  // It does not skip another kind of relation, or an identity's sequence.
  fails(
    "CREATE TABLE t (a integer); DROP SEQUENCE IF EXISTS t",
    "WrongObjectKind",
    /public\.t is a table/,
  );
  fails(
    "CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY); DROP SEQUENCE IF EXISTS t_a_seq",
    "UndeclaredSequence",
    /sequence public\.t_a_seq/,
  );
  // A name the statement drops twice is dropped once.
  equal("CREATE SEQUENCE s; DROP SEQUENCE s, s", "");
});

test("DROP SEQUENCE CASCADE drops the defaults and the views that use the sequence", () => {
  const dependents = `CREATE SEQUENCE s;
    CREATE TABLE t (id bigint NOT NULL DEFAULT nextval('s'), n integer);
    CREATE VIEW v AS SELECT last_value FROM s;
    CREATE VIEW w AS SELECT last_value FROM v;`;
  fails(`${dependents} DROP SEQUENCE s`, "DependentObject", /depends on sequence public\.s/);
  fails(`${dependents} DROP SEQUENCE s RESTRICT`, "DependentObject", /depends on sequence/);
  equal(`${dependents} DROP SEQUENCE s CASCADE`, "CREATE TABLE t (id bigint NOT NULL, n integer)");
  // A comment of a dropped view goes with it; an unrelated default stays.
  equal(
    `${dependents} CREATE SEQUENCE r; ALTER TABLE t ALTER COLUMN n SET DEFAULT nextval('r'); DROP SEQUENCE s CASCADE`,
    `CREATE SEQUENCE r; CREATE TABLE t (id bigint NOT NULL, n integer DEFAULT nextval('r'))`,
  );
  // An owned sequence is dropped directly; the column keeps no default.
  equal(
    "CREATE TABLE t (id integer); CREATE SEQUENCE s OWNED BY t.id; DROP SEQUENCE s",
    "CREATE TABLE t (id integer)",
  );
  // A sequence of an identity column keeps its refusal, even with CASCADE.
  fails(
    "CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY); DROP SEQUENCE t_id_seq CASCADE",
    "UndeclaredSequence",
    /sequence public\.t_id_seq/,
  );
});

test("a failing DROP SEQUENCE of a list drops none, temporary ones included", () => {
  for (const sql of [
    "CREATE SEQUENCE s; CREATE TABLE t (a bigint DEFAULT nextval('s')); CREATE SEQUENCE r; DROP SEQUENCE r, s; DROP SEQUENCE r",
    "CREATE SEQUENCE s; CREATE TEMP SEQUENCE q; DROP SEQUENCE q, missing; DROP SEQUENCE q",
  ]) {
    assert.deepEqual(
      diagnosticsOf(sql).map((item) => item.statement),
      [sql.includes("TEMP") ? 2 : 3],
      sql,
    );
  }
});

const proc = "CREATE PROCEDURE p(a integer) LANGUAGE sql AS 'SELECT 1';";
const fn = "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';";

test("DROP FUNCTION, PROCEDURE and ROUTINE resolve names and kinds as PostgreSQL does", () => {
  equal(`${fn} DROP FUNCTION f`, "");
  equal(`${proc} DROP PROCEDURE p; ${fn} DROP ROUTINE f(integer)`, "");
  equal(`${proc} DROP ROUTINE p(int)`, "");
  fails(`${proc} DROP FUNCTION p(integer)`, "WrongObjectKind", /is not a function/);
  fails(`${fn} DROP PROCEDURE f(integer)`, "WrongObjectKind", /is not a procedure/);
  fails(`${fn} DROP PROCEDURE f`, "UndeclaredFunction", /could not find a procedure/);
  fails(
    `${fn} CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS '1'; DROP FUNCTION f`,
    "AmbiguousFunctionCall",
    /is not unique/,
  );
  equal(
    `${fn} CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS '1'; DROP FUNCTION f(), f(integer)`,
    "",
  );
  // IF EXISTS skips what is missing; a list is all or none otherwise.
  equal("DROP FUNCTION IF EXISTS nothing, a.f(integer)", "");
  equal(`${fn} DROP FUNCTION IF EXISTS z(), f(integer)`, "");
  fails(`${fn} DROP FUNCTION f(integer), z()`, "UndeclaredFunction", /does not exist/);
  fails(`${proc} DROP FUNCTION IF EXISTS p(integer)`, "WrongObjectKind", /is not a function/);
});

test("DROP ROUTINE ... CASCADE drops the dependents; without it they refuse", () => {
  const table = "CREATE TABLE t (a integer DEFAULT f(1), b integer CHECK (f(b) > 0));";
  const view = "CREATE VIEW v AS SELECT f(a) AS x FROM t;";
  equal(
    `${fn} ${table} ${view} DROP FUNCTION f(integer) CASCADE`,
    "CREATE TABLE t (a integer, b integer)",
  );
  equal(
    `${fn} CREATE FUNCTION g() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT f(1); END; DROP ROUTINE f CASCADE`,
    "",
  );
  fails(`${fn} ${table} DROP ROUTINE f(integer)`, "DependentObject", /depends on/);
  fails(
    `${fn} ${view.replace("FROM t", "")} DROP FUNCTION f RESTRICT`,
    "DependentObject",
    /view public\.v/,
  );
});

test("a SUPPORT function is a dependency: DROP refuses, CASCADE drops the routine", () => {
  const support = `CREATE FUNCTION gs_support(internal) RETURNS internal LANGUAGE internal AS 'generate_series_int4_support';
    CREATE FUNCTION gs(integer, integer) RETURNS SETOF integer LANGUAGE internal IMMUTABLE STRICT SUPPORT gs_support AS 'generate_series_int4';`;
  fails(`${support} DROP FUNCTION gs_support(internal)`, "DependentObject", /function .*gs/);
  fails(`${support} DROP FUNCTION gs_support(internal) RESTRICT`, "DependentObject", /depends on/);
  equal(`${support} DROP FUNCTION gs_support(internal) CASCADE`, "");
});

test("an overload of the SUPPORT function without the internal argument is no dependency", () => {
  const support = `CREATE FUNCTION gs_support(internal) RETURNS internal LANGUAGE internal AS 'generate_series_int4_support';
    CREATE FUNCTION gs_support(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';
    CREATE FUNCTION gs(integer, integer) RETURNS SETOF integer LANGUAGE internal IMMUTABLE STRICT SUPPORT gs_support AS 'generate_series_int4';`;
  const kept = support.replace(/\n\s*CREATE FUNCTION gs_support\(integer\)[^;]*;/, "");
  equal(`${support} DROP FUNCTION gs_support(integer)`, kept);
  equal(`${support} DROP FUNCTION gs_support(integer) CASCADE`, kept);
});
