// ADR 0061 Decisions 9.3 and 2.6, PGO-07-3: ALTER AGGREGATE and DROP AGGREGATE, the lookup by
// signature, kind mismatches, and the dependencies of an aggregate on its support functions and
// state type. The native twin is tests/native/aggregate-changes.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseFunction, DatabaseSchema } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const outcome = (sql: string) => Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
const convert = (sql: string): DatabaseSchema => {
  const result = outcome(sql);
  assert.ok(Result.isSuccess(result), `${sql} maps to a model`);
  return result.success;
};
const refused = (sql: string): string => {
  const result = outcome(sql);
  assert.ok(Result.isFailure(result), `${sql} is refused`);
  return result.failure.diagnostics.map(({ code, message }) => `${code}: ${message}`).join("\n");
};
const functionsOf = (sql: string): readonly DatabaseFunction[] => convert(sql).functions ?? [];
const names = (sql: string): string[] =>
  functionsOf(sql).map((fn) => `${fn.identity.schema}.${fn.name}`);

const setup = `
CREATE FUNCTION f(a int) RETURNS int LANGUAGE sql AS 'select a';
CREATE PROCEDURE p(a int) LANGUAGE sql AS 'select 1';
CREATE FUNCTION add2(s int, a int) RETURNS int LANGUAGE sql AS 'select s + a';
CREATE FUNCTION fin(s int) RETURNS int LANGUAGE sql AS 'select s';
CREATE AGGREGATE ag(int) (SFUNC = add2, STYPE = int, FINALFUNC = fin);
CREATE AGGREGATE star(*) (SFUNC = int8inc, STYPE = int8, INITCOND = '0');
CREATE AGGREGATE oset(float8 ORDER BY anyelement) (SFUNC = ordered_set_transition, STYPE = internal, FINALFUNC = percentile_disc_final, FINALFUNC_EXTRA);
`;

test("ALTER AGGREGATE and DROP AGGREGATE round-trip", () => {
  for (const sql of [
    "ALTER AGGREGATE a(INTEGER) RENAME TO b",
    "ALTER AGGREGATE s.a(*) OWNER TO CURRENT_USER",
    "ALTER AGGREGATE a(ORDER BY DOUBLE PRECISION) SET SCHEMA s",
    "ALTER AGGREGATE a(x INTEGER, VARIADIC y TEXT[] ORDER BY z DOUBLE PRECISION) RENAME TO b",
    "DROP AGGREGATE a(INTEGER)",
    "DROP AGGREGATE IF EXISTS s.a(*), b(x INTEGER ORDER BY y TEXT) CASCADE",
  ]) {
    assert.equal(format(sql), `${sql};`);
  }
  assert.equal(
    format("drop aggregate a(integer) restrict"),
    "DROP AGGREGATE a(INTEGER);",
    "RESTRICT is not kept",
  );
});

test("an aggregate is looked up by its input types", () => {
  assert.deepEqual(
    names(`${setup}ALTER AGGREGATE ag(x integer) RENAME TO ag2;`).filter((n) => n.includes("ag")),
    ["public.ag2"],
  );
  // `ORDER BY` joins the lists; the plain list names the same aggregate.
  assert.deepEqual(
    names(`${setup}ALTER AGGREGATE oset(float8, anyelement) RENAME TO o2;`).slice(-1),
    ["public.o2"],
  );
  assert.deepEqual(
    names(`${setup}ALTER AGGREGATE oset(float8 ORDER BY anyelement) RENAME TO o2;`).slice(-1),
    ["public.o2"],
  );
  assert.match(
    refused(`${setup}ALTER AGGREGATE oset(ORDER BY anyelement) RENAME TO o2;`),
    /^UndeclaredFunction: .*aggregate public\.oset\(.*\) does not exist/,
  );
  assert.match(
    refused(`${setup}DROP AGGREGATE ag(*);`),
    /^UndeclaredFunction: .*aggregate public\.ag\(\*\) does not exist/,
  );
  assert.match(
    refused(`${setup}DROP AGGREGATE ag(OUT x int);`),
    /^IncompatibleChange: .*aggregates cannot have output arguments/,
  );
  assert.equal(functionsOf(`${setup}DROP AGGREGATE star(*);`).length, 6);
});

test("a kind mismatch is WrongObjectKind with PostgreSQL's text", () => {
  assert.match(
    refused(`${setup}ALTER AGGREGATE f(int) RENAME TO g;`),
    /^WrongObjectKind: .*function public\.f\(.*\) is not an aggregate/,
  );
  assert.match(
    refused(`${setup}DROP AGGREGATE p(int);`),
    /^WrongObjectKind: .*is not an aggregate/,
  );
  assert.match(
    refused(`${setup}DROP FUNCTION ag(int);`),
    /^WrongObjectKind: .*"ag" is an aggregate function \(hint: Use DROP AGGREGATE to drop aggregate functions\.\)/,
  );
  assert.match(
    refused(`${setup}DROP FUNCTION IF EXISTS ag(int);`),
    /^WrongObjectKind: .*"ag" is an aggregate function/,
  );
  assert.match(refused(`${setup}DROP FUNCTION ag;`), /^WrongObjectKind: .*"ag" is an aggregate/);
  assert.match(
    refused(`${setup}DROP PROCEDURE ag(int);`),
    /^WrongObjectKind: .*is not a procedure/,
  );
  assert.match(
    refused(`${setup}ALTER FUNCTION ag(int) SECURITY DEFINER;`),
    /^WrongObjectKind: .*"ag" is an aggregate function/,
  );
  assert.match(
    refused(`${setup}ALTER ROUTINE ag SECURITY DEFINER;`),
    /^WrongObjectKind: .*"ag" is an aggregate function/,
  );
  assert.match(
    refused(`${setup}ALTER PROCEDURE ag(int) RENAME TO g;`),
    /^WrongObjectKind: .*is not a procedure/,
  );
  // As PostgreSQL does, the renaming forms and ROUTINE reach an aggregate.
  assert.ok(names(`${setup}ALTER FUNCTION ag(int) RENAME TO g;`).includes("public.g"));
  assert.ok(names(`${setup}ALTER ROUTINE ag RENAME TO g;`).includes("public.g"));
  assert.ok(!names(`${setup}DROP ROUTINE ag(int);`).includes("public.ag"));
  assert.ok(!names(`${setup}DROP ROUTINE ag;`).includes("public.ag"));
  // A name without a list counts the aggregates too.
  assert.match(
    refused(
      `${setup}CREATE FUNCTION ag(text) RETURNS int LANGUAGE sql AS 'select 1'; DROP FUNCTION ag;`,
    ),
    /^AmbiguousFunctionCall/,
  );
});

test("rename, move and owner of an aggregate", () => {
  const moved = `${setup}CREATE SCHEMA s; ALTER AGGREGATE ag(int) SET SCHEMA s;`;
  assert.ok(names(moved).includes("s.ag"));
  assert.match(
    refused(
      `${setup}ALTER AGGREGATE star(*) RENAME TO ag; ALTER AGGREGATE oset(float8, anyelement) RENAME TO ag; CREATE AGGREGATE ag(int) (SFUNC = int4pl, STYPE = int);`,
    ),
    /^DuplicateFunction/,
  );
  assert.match(
    refused(
      `${setup}CREATE FUNCTION ag2(a int) RETURNS int LANGUAGE sql AS 'select 1'; ALTER AGGREGATE ag(int) RENAME TO ag2;`,
    ),
    /^DuplicateFunction/,
  );
  assert.match(
    refused(`${setup}ALTER AGGREGATE ag(int) SET SCHEMA nosuch;`),
    /^UndeclaredNamespace/,
  );
  const owned = functionsOf(`${setup}ALTER AGGREGATE ag(int) OWNER TO CURRENT_USER;`);
  assert.equal(owned.find((fn) => fn.name === "ag")!.definition["postgresql:owner"], undefined);
  // Callers follow: a view that calls the aggregate reads the new name.
  const view = `${setup}CREATE TABLE t (a int); CREATE VIEW v AS SELECT ag(a) AS x FROM t;`;
  assert.deepEqual(
    JSON.stringify(convert(`${view}ALTER AGGREGATE ag(int) RENAME TO ag2;`).views).includes(
      '"ag2"',
    ),
    true,
  );
});

test("DROP AGGREGATE takes lists, IF EXISTS and CASCADE", () => {
  assert.equal(functionsOf(`${setup}DROP AGGREGATE ag(int), star(*);`).length, 5);
  assert.match(refused(`${setup}DROP AGGREGATE star(*), ag(text);`), /^UndeclaredFunction/);
  assert.equal(functionsOf(`${setup}DROP AGGREGATE IF EXISTS ag(text);`).length, 7);
  assert.equal(functionsOf(`${setup}DROP AGGREGATE IF EXISTS ag(text), star(*);`).length, 6);
  const view = `${setup}CREATE TABLE t (a int); CREATE VIEW v AS SELECT ag(a) AS x FROM t;`;
  assert.match(refused(`${view}DROP AGGREGATE ag(int);`), /^DependentObject: .*view .*v.*depends/);
  const dropped = convert(`${view}DROP AGGREGATE ag(int) CASCADE;`);
  assert.deepEqual(dropped.views ?? [], []);
  assert.ok(!(dropped.functions ?? []).some((fn) => fn.name === "ag"));
});

test("an aggregate depends on its support functions and state type", () => {
  assert.match(
    refused(`${setup}DROP FUNCTION add2(int, int);`),
    /^DependentObject: .*aggregate .*ag/,
  );
  assert.match(refused(`${setup}DROP FUNCTION fin(int);`), /^DependentObject: .*aggregate .*ag/);
  const cascaded = functionsOf(`${setup}DROP FUNCTION add2(int, int) CASCADE;`);
  assert.ok(!cascaded.some((fn) => fn.name === "ag" || fn.name === "add2"));
  assert.ok(cascaded.some((fn) => fn.name === "fin"));
  // The aggregate's dependents go with it.
  const view = `${setup}CREATE TABLE t (a int); CREATE VIEW v AS SELECT ag(a) AS x FROM t;`;
  assert.deepEqual(convert(`${view}DROP FUNCTION fin(int) CASCADE;`).views ?? [], []);
  // The state type: a composite state, dropped with its aggregate on CASCADE.
  const typed = `CREATE TYPE st AS (n int);
    CREATE FUNCTION tr(s st, a int) RETURNS st LANGUAGE sql AS 'select s';
    CREATE AGGREGATE tg(int) (SFUNC = tr, STYPE = st);`;
  assert.match(refused(`${typed}DROP TYPE st;`), /^DependentObject/);
  const after = functionsOf(`${typed}DROP TYPE st CASCADE;`);
  assert.ok(!after.some((fn) => fn.name === "tg" || fn.name === "tr"));
});

test("a rename or move of a support function rewrites the aggregate", () => {
  const renamed = functionsOf(`${setup}ALTER FUNCTION add2(int, int) RENAME TO add3;`).find(
    (fn) => fn.name === "ag",
  )!;
  assert.deepEqual(renamed.definition["sfunc"], { name: "add3", schema: "public" });
  const moved = functionsOf(`${setup}CREATE SCHEMA s; ALTER FUNCTION fin(int) SET SCHEMA s;`).find(
    (fn) => fn.name === "ag",
  )!;
  assert.deepEqual(moved.definition["finalfunc"], { name: "fin", schema: "s" });
  // The renamed function is still a dependency.
  assert.match(
    refused(`${setup}ALTER FUNCTION add2(int, int) RENAME TO add3; DROP FUNCTION add3(int, int);`),
    /^DependentObject/,
  );
});
