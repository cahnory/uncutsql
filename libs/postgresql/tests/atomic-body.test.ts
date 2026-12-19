// ADR 0061 Decision 7.6 (PGO-06-4-b): `BEGIN ATOMIC … END` bodies of functions and procedures.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { lateFunctionKeys } from "../src/model/functions.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const convert = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));
const refusals = (sql: string): string[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return result.failure.diagnostics.map((item) => `${item.code}: ${item.message}`);
};
const roundTrip = (sql: string): string => Effect.runSync(schemaDocument.encode(parse(sql)));
const write = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), schemaDocument.encode),
  );
const definitionOf = (sql: string, name: string) =>
  convert(sql).functions!.find((fn) => fn.name === name)!.definition;

const tables = "CREATE TABLE t (a int, b int);";
const reader = `${tables} CREATE FUNCTION g(x int) RETURNS int BEGIN ATOMIC SELECT a FROM t WHERE b = x; END;`;

test("every statement kind round-trips through the codec", () => {
  const bodies = [
    "SELECT 1",
    "VALUES (1), (2)",
    "TABLE t",
    "WITH q AS (SELECT 1) SELECT * FROM q",
    "RETURN 1",
    "INSERT INTO t VALUES (1, 2)",
    "UPDATE t SET a = 1",
    "DELETE FROM t",
    "MERGE INTO t USING t AS s ON t.a = s.a WHEN MATCHED THEN DELETE",
    "WITH q AS (DELETE FROM t RETURNING a) SELECT * FROM q",
    "SELECT 1 INTO u",
    "CREATE TABLE u (a integer)",
    "CREATE TABLE u AS SELECT 1",
    "CREATE VIEW v AS SELECT 1",
    "CREATE INDEX i ON t (a)",
    "ALTER TABLE t ADD COLUMN c integer",
    "DROP TABLE t",
    "TRUNCATE TABLE t",
    "LOCK TABLE t IN ACCESS EXCLUSIVE MODE",
    "COMMENT ON TABLE t IS 'x'",
    "BEGIN",
    "COMMIT",
    "CREATE FUNCTION h() RETURNS integer LANGUAGE sql RETURN 1",
  ];
  for (const body of bodies) {
    const sql = `CREATE FUNCTION g() RETURNS integer LANGUAGE sql BEGIN ATOMIC ${body}; END;`;
    const once = roundTrip(sql);
    assert.equal(roundTrip(once), once, body);
    assert.match(once, /BEGIN ATOMIC .*; END;$/s, body);
  }
  const canonical =
    "CREATE FUNCTION g() RETURNS INTEGER LANGUAGE sql BEGIN ATOMIC SELECT 1; RETURN 2; INSERT INTO t VALUES (1, 2); END;";
  assert.equal(roundTrip(canonical).trim(), canonical);
  // The empty body, bare semicolons, and LANGUAGE left out.
  assert.equal(
    roundTrip("CREATE FUNCTION g() RETURNS VOID BEGIN ATOMIC END;").trim(),
    "CREATE FUNCTION g() RETURNS VOID BEGIN ATOMIC END;",
  );
  assert.equal(
    roundTrip("CREATE FUNCTION g() RETURNS void BEGIN ATOMIC ; ; END;").trim(),
    "CREATE FUNCTION g() RETURNS VOID BEGIN ATOMIC END;",
  );
  assert.equal(
    roundTrip("CREATE PROCEDURE p(x integer) BEGIN ATOMIC SELECT x; END;").trim(),
    "CREATE PROCEDURE p(x INTEGER) BEGIN ATOMIC SELECT x; END;",
  );
});

test("the body is the last clause and a second body is refused", () => {
  assert.throws(() =>
    parse("CREATE FUNCTION g() RETURNS int BEGIN ATOMIC SELECT 1; END LANGUAGE sql;"),
  );
  assert.throws(() => parse("CREATE FUNCTION g() RETURNS int BEGIN ATOMIC SELECT 1 END;"));
  assert.throws(() =>
    parse("CREATE FUNCTION g() RETURNS int LANGUAGE sql AS 'select 1' BEGIN ATOMIC SELECT 1; END;"),
  );
  assert.throws(() =>
    parse("CREATE FUNCTION g() RETURNS int LANGUAGE plpgsql BEGIN ATOMIC SELECT 1; END;"),
  );
});

test("a body is stored resolved, with the arguments in scope", () => {
  const definition = definitionOf(reader, "g");
  assert.equal(definition["body"], undefined);
  assert.equal(definition["returnBody"], undefined);
  const [statement] = definition["atomicBody"] as readonly Record<string, any>[];
  assert.equal(statement!["query"].body.from.schema, "public");
  // By name, qualified by the routine, by position, and in a subquery.
  for (const body of [
    "SELECT x",
    "SELECT g.x",
    "SELECT $1",
    "SELECT 1 WHERE x > 0",
    "SELECT (SELECT x)",
    "VALUES (x)",
    "SELECT a FROM t WHERE a = x",
  ]) {
    assert.doesNotThrow(
      () => convert(`${tables} CREATE FUNCTION g(x int) RETURNS int BEGIN ATOMIC ${body}; END;`),
      body,
    );
  }
  assert.deepEqual(refusals("CREATE FUNCTION g(x int) RETURNS int BEGIN ATOMIC SELECT $2; END;"), [
    "IncompatibleChange: Function public.g: there is no parameter $2",
  ]);
  assert.match(
    refusals("CREATE FUNCTION g(x int) RETURNS int BEGIN ATOMIC SELECT nope; END;")[0]!,
    /^UndeclaredColumn: .*column "nope" does not exist/,
  );
  assert.match(
    refusals("CREATE FUNCTION g() RETURNS int BEGIN ATOMIC SELECT 1 FROM nope; END;")[0]!,
    /^UndeclaredTable: .*relation "public.nope"/,
  );
  assert.match(
    refusals("CREATE FUNCTION g() RETURNS int BEGIN ATOMIC SELECT h(); END;")[0]!,
    /^UndeclaredFunction: /,
  );
  assert.match(
    refusals(
      `${tables} CREATE FUNCTION g() RETURNS int BEGIN ATOMIC SELECT a + 'x'::text FROM t; END;`,
    )[0]!,
    /operator|invalid input syntax|does not exist/i,
  );
});

test("renames follow into the body", () => {
  const renamed = (change: string) =>
    JSON.stringify(definitionOf(`${reader} ${change}`, "g")["atomicBody"]);
  assert.match(renamed("ALTER TABLE t RENAME TO u;"), /"table":"u"/);
  assert.match(renamed("ALTER TABLE t RENAME COLUMN a TO z;"), /"column":"z"\},"label":"a"/);
  assert.match(renamed("ALTER TABLE t RENAME COLUMN b TO z;"), /"column":"z"/);
  assert.match(renamed("CREATE SCHEMA o; ALTER TABLE t SET SCHEMA o;"), /"table":"t","schema":"o"/);
  const typed = (change: string) =>
    JSON.stringify(
      definitionOf(
        `CREATE TYPE c AS (a int); CREATE FUNCTION g() RETURNS c BEGIN ATOMIC SELECT ROW(1)::c; END; ${change}`,
        "g",
      )["atomicBody"],
    );
  assert.match(typed("ALTER TYPE c RENAME TO d;"), /"name":"d"/);
});

test("what a body reads is a dependent", () => {
  assert.deepEqual(refusals(`${reader} DROP TABLE t;`), [
    "DependentObject: DROP TABLE public.t: function public.g depends on table public.t",
  ]);
  assert.deepEqual(refusals(`${reader} ALTER TABLE t DROP COLUMN b;`), [
    "DependentObject: ALTER TABLE public.t DROP COLUMN b: function public.g depends on column b",
  ]);
  assert.deepEqual(refusals(`${reader} ALTER TABLE t ALTER COLUMN a TYPE bigint;`), [
    "DependentObject: ALTER TABLE public.t ALTER COLUMN a TYPE: function public.g depends on column a",
  ]);
  assert.deepEqual(convert(`${reader} DROP TABLE t CASCADE;`).functions ?? [], []);
  assert.deepEqual(convert(`${reader} ALTER TABLE t DROP COLUMN b CASCADE;`).functions ?? [], []);
  // A column the body does not read does not block.
  assert.equal(
    convert(
      `${tables} CREATE FUNCTION g() RETURNS int BEGIN ATOMIC SELECT a FROM t; END; ALTER TABLE t DROP COLUMN b;`,
    ).functions!.length,
    1,
  );
  assert.equal(
    convert(
      `${tables} CREATE FUNCTION g() RETURNS int BEGIN ATOMIC SELECT a FROM t; END; ALTER TABLE t DROP COLUMN b;`,
    ).tables!.length,
    1,
  );
});

test("a utility statement is refused with PostgreSQL's message", () => {
  const unsupported = (tag: string) =>
    `IncompatibleChange: Function public.g: ${tag} is not yet supported in unquoted SQL function body`;
  for (const [body, tag] of [
    ["CREATE TABLE u (a integer)", "CREATE TABLE"],
    ["CREATE TABLE u AS SELECT 1", "CREATE TABLE AS"],
    ["CREATE VIEW v AS SELECT 1", "CREATE VIEW"],
    ["CREATE INDEX i ON t (a)", "CREATE INDEX"],
    ["ALTER TABLE t ADD COLUMN c integer", "ALTER TABLE"],
    ["DROP TABLE t", "DROP TABLE"],
    ["TRUNCATE TABLE t", "TRUNCATE TABLE"],
    ["LOCK TABLE t IN ACCESS EXCLUSIVE MODE", "LOCK TABLE"],
    ["COMMENT ON TABLE t IS 'x'", "COMMENT"],
    ["COMMIT", "COMMIT"],
    ["CREATE FUNCTION h() RETURNS integer LANGUAGE sql RETURN 1", "CREATE FUNCTION"],
  ] as const) {
    assert.deepEqual(
      refusals(`${tables} CREATE FUNCTION g() RETURNS void BEGIN ATOMIC ${body}; END;`),
      [unsupported(tag)],
      body,
    );
  }
  assert.deepEqual(refusals(`${tables} CREATE PROCEDURE g() BEGIN ATOMIC DROP TABLE t; END;`), [
    unsupported("DROP TABLE").replace("Function", "Procedure"),
  ]);
  assert.deepEqual(
    refusals("CREATE FUNCTION g() RETURNS void BEGIN ATOMIC SELECT 1 INTO u; END;"),
    ["IncompatibleChange: Function public.g: SELECT ... INTO is not allowed here"],
  );
  // CALL has no statement of its own in the dialect: it is a parse error.
  assert.throws(() => parse("CREATE FUNCTION g() RETURNS void BEGIN ATOMIC CALL p(); END;"));
});

const writer = `CREATE TABLE t (a int PRIMARY KEY, b int, c int); CREATE TABLE u (k int, v int);`;
const writes = [
  "INSERT INTO t (a, b) VALUES (x, $1) ON CONFLICT (a) DO UPDATE SET b = excluded.b + g.x RETURNING a",
  "UPDATE t SET b = x, c = g.x FROM u WHERE t.a = u.k AND u.v = $1 RETURNING t.a",
  "DELETE FROM t USING u WHERE t.a = u.k AND t.b = g.x RETURNING t.a",
  "MERGE INTO t USING (SELECT x AS k) AS s ON t.a = s.k WHEN MATCHED THEN UPDATE SET b = s.k WHEN NOT MATCHED THEN INSERT (a, b) VALUES (s.k, x) RETURNING t.a",
  "WITH q AS (DELETE FROM t WHERE a = x RETURNING a) SELECT a FROM q",
];

test("INSERT, UPDATE, DELETE and MERGE in a body are modelled, with the arguments in scope", () => {
  for (const body of writes) {
    const model = convert(
      `${writer} CREATE FUNCTION g(x int) RETURNS int BEGIN ATOMIC ${body}; END;`,
    );
    const statement = (
      model.functions![0]!.definition["atomicBody"] as readonly Record<string, any>[]
    )[0]!;
    // The target is stored qualified, as a FROM item is.
    const target =
      statement["query"] === undefined ? statement : statement["query"]["with"][0]["query"];
    assert.equal(target["schema"], "public", body);
  }
  // A procedure has no result to check; each kind is written back.
  const procedure = `${writer} CREATE PROCEDURE p(x int) BEGIN ATOMIC INSERT INTO t (a) VALUES (x); UPDATE t SET b = p.x; DELETE FROM t WHERE c = $1; END;`;
  assert.equal(write(convert(write(convert(procedure)))), write(convert(procedure)));
  assert.match(
    write(convert(procedure)),
    /INSERT INTO public\.t \(a\) VALUES \(x\); UPDATE public\.t SET b = p\.x; DELETE FROM public\.t WHERE c = \$1;/,
  );
});

test("a column of the statement wins over an argument of the same name", () => {
  const sql =
    "CREATE TABLE p (a int, b int); CREATE FUNCTION f(a int) RETURNS void BEGIN ATOMIC UPDATE p SET b = a WHERE p.a = f.a; END;";
  // `a` after SET is the column: dropping and renaming it is seen, and the argument is read as f.a.
  assert.match(
    refusals(`${sql} ALTER TABLE p DROP COLUMN a;`)[0]!,
    /^DependentObject: .*depends on column a/,
  );
  const renamed = JSON.stringify(
    definitionOf(`${sql} ALTER TABLE p RENAME COLUMN a TO z;`, "f")["atomicBody"],
  );
  assert.match(renamed, /"value":\{"_tag":"ColumnReference","column":"z"\}/);
  assert.match(renamed, /"column":"a","table":"f"/);
  // Without a column of the name, the argument is read.
  assert.doesNotThrow(() =>
    convert(
      "CREATE TABLE p (b int); CREATE FUNCTION f(a int) RETURNS void BEGIN ATOMIC UPDATE p SET b = a; END;",
    ),
  );
  assert.match(
    refusals(
      "CREATE TABLE p (b int); CREATE FUNCTION f(a int) RETURNS void BEGIN ATOMIC UPDATE p SET b = nope; END;",
    )[0]!,
    /^UndeclaredColumn: Function public.f: UPDATE public.p: .*nope/,
  );
  assert.deepEqual(
    refusals(
      "CREATE TABLE p (b int); CREATE FUNCTION f(a int) RETURNS void BEGIN ATOMIC UPDATE p SET b = $2; END;",
    ),
    ["IncompatibleChange: Function public.f: there is no parameter $2"],
  );
  // A subquery and a MERGE source see the arguments too.
  assert.doesNotThrow(() =>
    convert(
      "CREATE TABLE p (b int); CREATE FUNCTION f(a int) RETURNS void BEGIN ATOMIC DELETE FROM p WHERE b IN (SELECT a); END;",
    ),
  );
});

test("renames follow into the written targets", () => {
  const renamed = (body: string, change: string) =>
    JSON.stringify(
      definitionOf(
        `${writer} CREATE FUNCTION g(x int) RETURNS int BEGIN ATOMIC ${body}; END; ${change}`,
        "g",
      )["atomicBody"],
    );
  const [insert, update, , merge, cte] = writes as [string, string, string, string, string];
  assert.match(renamed(insert, "ALTER TABLE t RENAME TO w;"), /"_tag":"Insert","name":"w"/);
  assert.match(renamed(update, "ALTER TABLE t RENAME TO w;"), /"name":"w"/);
  assert.match(renamed(cte, "ALTER TABLE t RENAME TO w;"), /"name":"w"/);
  // The insert list, the conflict target, the SET targets, the MERGE actions and RETURNING.
  const insertRenamed = renamed(insert, "ALTER TABLE t RENAME COLUMN b TO z;");
  assert.match(insertRenamed, /"columns":\[\{"column":"a"\},\{"column":"z"\}\]/);
  assert.match(insertRenamed, /"column":"z","value"/);
  assert.match(
    renamed(insert, "ALTER TABLE t RENAME COLUMN a TO z;"),
    /"column":"z"\}\]|"expression":\{"_tag":"ColumnReference","column":"z"\}/,
  );
  assert.match(renamed(update, "ALTER TABLE t RENAME COLUMN c TO z;"), /"column":"z","value"/);
  const mergeRenamed = renamed(merge, "ALTER TABLE t RENAME COLUMN b TO z;");
  assert.match(mergeRenamed, /"column":"z","value"/);
  assert.match(mergeRenamed, /"columns":\[\{"column":"a"\},\{"column":"z"\}\]/);
  // RETURNING keeps its output name.
  assert.match(
    renamed(update, "ALTER TABLE t RENAME COLUMN a TO z;"),
    /"column":"z","table":"t"\},"label":"a"/,
  );
  assert.match(
    renamed(insert, "CREATE SCHEMA o; ALTER TABLE t SET SCHEMA o;"),
    /"name":"t".*"schema":"o"/,
  );
  // A column of another table of the same name is left alone.
  assert.doesNotMatch(renamed(update, "ALTER TABLE u RENAME COLUMN k TO z;"), /"column":"k"/);
});

test("the relations and columns a body writes are dependents", () => {
  for (const body of writes) {
    const sql = `${writer} CREATE FUNCTION g(x int) RETURNS int BEGIN ATOMIC ${body}; END;`;
    assert.deepEqual(refusals(`${sql} DROP TABLE t;`), [
      "DependentObject: DROP TABLE public.t: function public.g depends on table public.t",
    ]);
    assert.deepEqual(convert(`${sql} DROP TABLE t CASCADE;`).functions ?? [], [], body);
  }
  const sql = (body: string) => `${writer} CREATE PROCEDURE p(x int) BEGIN ATOMIC ${body}; END;`;
  // A column that a SET list or an insert list writes, or that an upsert reads as excluded.
  assert.match(
    refusals(`${sql("UPDATE t SET c = x")} ALTER TABLE t DROP COLUMN c;`)[0]!,
    /depends on column c/,
  );
  assert.match(
    refusals(`${sql("INSERT INTO t (a, c) VALUES (x, x)")} ALTER TABLE t DROP COLUMN c;`)[0]!,
    /depends on column c/,
  );
  assert.match(
    refusals(`${sql("INSERT INTO t VALUES (x, x)")} ALTER TABLE t DROP COLUMN b;`)[0]!,
    /depends on column b/,
  );
  assert.match(
    refusals(
      `${sql("INSERT INTO t (a) VALUES (x) ON CONFLICT (a) DO UPDATE SET b = 1")} ALTER TABLE t DROP COLUMN c;`,
    )[0]!,
    /depends on column c/,
  );
  assert.equal(
    convert(
      `${sql("INSERT INTO t (a) VALUES (x) ON CONFLICT DO NOTHING")} ALTER TABLE t DROP COLUMN c;`,
    ).functions!.length,
    1,
  );
  assert.equal(
    convert(`${sql("INSERT INTO t VALUES (x, x)")} ALTER TABLE t DROP COLUMN c;`).functions!.length,
    1,
  );
  // Written tables come before the routine when a schema file is ordered.
  const late = lateFunctionKeys(convert(sql("DELETE FROM t")).functions!);
  assert.equal(late.size, 1);
});

test("a column only a MERGE action writes: PostgreSQL has no dependency, the replay refuses the change", () => {
  const sql = `${writer} CREATE PROCEDURE p(x int) BEGIN ATOMIC MERGE INTO t USING (SELECT x AS k) AS s ON t.a = s.k WHEN MATCHED THEN UPDATE SET c = s.k WHEN NOT MATCHED THEN INSERT (a, b) VALUES (s.k, x); END;`;
  for (const [change, column, after] of [
    ["DROP COLUMN c", "c", "dropping it"],
    ["DROP COLUMN b CASCADE", "b", "dropping it"],
    ["ALTER COLUMN c TYPE bigint", "c", "changing its type"],
  ] as const) {
    const [refused, ...rest] = refusals(`${sql} ALTER TABLE t ${change};`);
    assert.deepEqual(rest, []);
    assert.match(refused!, /^NotModelledYet: /);
    assert.ok(
      refused!.includes(`function public.p writes column ${column} in a MERGE action`),
      refused,
    );
    assert.ok(refused!.includes(after), refused);
  }
  // A column the body also reads is a dependency as PostgreSQL records it; others are free.
  assert.match(
    refusals(`${sql} ALTER TABLE t DROP COLUMN a;`)[0]!,
    /^DependentObject: .*depends on column a/,
  );
  assert.equal(convert(`${sql} ALTER TABLE t RENAME COLUMN c TO z;`).functions!.length, 1);
});

test("errors in a data statement are refused where the routine is created", () => {
  const body = (text: string, declared = "void") =>
    refusals(`${writer} CREATE FUNCTION g(x int) RETURNS ${declared} BEGIN ATOMIC ${text}; END;`);
  assert.match(
    body("INSERT INTO nope VALUES (1)")[0]!,
    /^UndeclaredTable: Function public.g: INSERT INTO public.nope: /,
  );
  assert.match(
    body("UPDATE t SET nope = 1")[0]!,
    /^UndeclaredColumn: Function public.g: UPDATE public.t: .*nope/,
  );
  assert.match(
    body("DELETE FROM t WHERE nope = 1")[0]!,
    /^UndeclaredColumn: Function public.g: DELETE FROM public.t: /,
  );
  assert.match(body("INSERT INTO t (nope) VALUES (1)")[0]!, /^UndeclaredColumn: /);
  assert.match(
    body("MERGE INTO t USING u ON t.a = u.nope WHEN MATCHED THEN DELETE")[0]!,
    /^UndeclaredColumn: Function public.g: MERGE INTO public.t: /,
  );
  assert.match(
    body("INSERT INTO t (a) VALUES (1) ON CONFLICT (b) DO UPDATE SET b = 1")[0]!,
    /no unique or exclusion constraint matching/,
  );
  assert.match(body("INSERT INTO t (a) VALUES ($2)")[0]!, /there is no parameter \$2/);
});

test("the last data statement gives the result", () => {
  const declared = (type: string, text: string) =>
    `${writer} CREATE FUNCTION g(x int) RETURNS ${type} BEGIN ATOMIC ${text}; END;`;
  assert.doesNotThrow(() => convert(declared("int", "DELETE FROM t RETURNING a")));
  assert.doesNotThrow(() => convert(declared("SETOF int", "UPDATE t SET b = x RETURNING b")));
  assert.doesNotThrow(() => convert(declared("void", "DELETE FROM t")));
  assert.doesNotThrow(() => convert(declared("int", "DELETE FROM t; SELECT 1")));
  assert.match(
    refusals(declared("int", "DELETE FROM t"))[0]!,
    /final statement must be SELECT or INSERT\/UPDATE\/DELETE\/MERGE RETURNING/,
  );
  assert.match(refusals(declared("int", "DELETE FROM t RETURNING a, b"))[0]!, /too many columns/);
  assert.match(
    refusals(declared("int", "INSERT INTO u (k) VALUES (1) RETURNING k::text"))[0]!,
    /returns text instead of integer at column 1/,
  );
});

test("the result is checked against the last statement", () => {
  const mismatch = (declared: string, body: string, detail?: RegExp) => {
    const [found] = refusals(
      `${tables} CREATE FUNCTION g() RETURNS ${declared} BEGIN ATOMIC ${body}; END;`,
    );
    assert.match(
      found!,
      new RegExp(
        `^IncompatibleChange: Function public.g: return type mismatch in function declared to return ${declared === "int" ? "integer" : declared}`,
      ),
    );
    if (detail !== undefined) {
      assert.match(found!, detail);
    }
  };
  mismatch(
    "int",
    "SELECT 'a'::text",
    /Final statement returns text instead of integer at column 1/,
  );
  mismatch("int", "SELECT 1; SELECT 'a'::text");
  mismatch("int", "RETURN 1; SELECT 'a'::text");
  mismatch("int", "SELECT 1, 2", /too many columns/);
  mismatch("int", "SELECT a, b FROM t", /too many columns/);
  mismatch("int", "", /final statement must be SELECT/);
  mismatch("int", "SELECT 1; RETURN 'a'::text");
  const ok = (declared: string, body: string) =>
    assert.doesNotThrow(
      () => convert(`${tables} CREATE FUNCTION g() RETURNS ${declared} BEGIN ATOMIC ${body}; END;`),
      `${declared} ${body}`,
    );
  ok("int", "SELECT 1");
  ok("int", "SELECT 1.5");
  ok("text", "SELECT 1");
  ok("int", "SELECT 'a'::text; RETURN 1");
  ok("int", "SELECT 1 WHERE false");
  ok("SETOF int", "SELECT a FROM t");
  ok("TABLE(a int, b int)", "SELECT 1, 2");
  ok("void", "SELECT 'a'::text");
  ok("void", "");
  // A procedure has no result to check.
  assert.doesNotThrow(() => convert("CREATE PROCEDURE p() BEGIN ATOMIC SELECT 'a'::text; END;"));
  assert.doesNotThrow(() => convert("CREATE PROCEDURE p() BEGIN ATOMIC END;"));
  // A RETURN body keeps its own check.
  assert.match(
    refusals("CREATE FUNCTION g() RETURNS int LANGUAGE sql RETURN 'a'::text;")[0]!,
    /Actual return type is text/,
  );
});

test("fromDatabaseSchema writes the resolved body canonically", () => {
  const written = write(convert(reader));
  assert.match(
    written,
    /CREATE FUNCTION public\.g\(x INTEGER\) RETURNS INTEGER LANGUAGE sql BEGIN ATOMIC SELECT a FROM public\.t WHERE b = x; END;/,
  );
  assert.equal(write(convert(written)), written);
  const procedure = write(convert("CREATE PROCEDURE p(x int) BEGIN ATOMIC SELECT x; END;"));
  assert.match(
    procedure,
    /CREATE PROCEDURE public\.p\(x INTEGER\) LANGUAGE sql BEGIN ATOMIC SELECT x; END;/,
  );
});
