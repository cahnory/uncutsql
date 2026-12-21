// ADR 0073 Decision 5.1: `CREATE | DROP CAST`. The engine's messages for the same statements are
// checked in `native/casts.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const model = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));

/** The diagnostics of `sql`, as `[code, message]`. */
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  return Result.isFailure(result)
    ? (result.failure as SchemaDiffError).diagnostics.map((item) => [item.code, item.message])
    : [];
};

const accepted = (sql: string) => assert.deepEqual(refusals(sql), [], sql);
const refused = (sql: string, code: string, text: string) => {
  const [first, ...rest] = refusals(sql);
  assert.ok(first !== undefined, `${sql} is refused`);
  assert.equal(rest.length, 0, `${sql}: ${JSON.stringify(rest)}`);
  assert.equal(first[0], code, sql);
  assert.ok(first[1].includes(text), `${sql}: ${first[1]}`);
};

const enumType = "CREATE TYPE e AS ENUM ('a', 'b');";
const toInteger = `${enumType} CREATE FUNCTION ef(e) RETURNS integer LANGUAGE sql AS 'SELECT 1';`;
const withFunction = `${toInteger} CREATE CAST (e AS integer) WITH FUNCTION ef(e);`;
const fixed = `CREATE TYPE b4;
CREATE FUNCTION b4_in(cstring) RETURNS b4 LANGUAGE internal IMMUTABLE STRICT AS 'int4in';
CREATE FUNCTION b4_out(b4) RETURNS cstring LANGUAGE internal IMMUTABLE STRICT AS 'int4out';
CREATE TYPE b4 (INPUT = b4_in, OUTPUT = b4_out, INTERNALLENGTH = 4, PASSEDBYVALUE, ALIGNMENT = int4);`;
const liked = `CREATE TYPE bl;
CREATE FUNCTION bl_in(cstring) RETURNS bl LANGUAGE internal IMMUTABLE STRICT AS 'int4in';
CREATE FUNCTION bl_out(bl) RETURNS cstring LANGUAGE internal IMMUTABLE STRICT AS 'int4out';
CREATE TYPE bl (INPUT = bl_in, OUTPUT = bl_out, LIKE = integer);`;

test("cast statements parse and are written back", () => {
  for (const sql of [
    "CREATE CAST (e AS INTEGER) WITH FUNCTION f(e)",
    "CREATE CAST (e AS INTEGER) WITH FUNCTION s.f",
    "CREATE CAST (e AS INTEGER) WITH FUNCTION f(e, INTEGER, BOOLEAN) AS ASSIGNMENT",
    "CREATE CAST (e AS INTEGER) WITHOUT FUNCTION AS IMPLICIT",
    "CREATE CAST (s.e AS INTEGER[]) WITH INOUT",
    "DROP CAST (e AS INTEGER)",
    "DROP CAST IF EXISTS (e AS INTEGER) CASCADE",
  ]) {
    assert.equal(format(sql), `${sql};`);
  }
  assert.equal(format("DROP CAST (e AS integer) RESTRICT"), "DROP CAST (e AS INTEGER);");
  for (const bad of [
    "CREATE CAST (e AS integer)",
    "CREATE CAST (e integer) WITH INOUT",
    "CREATE CAST (e AS integer) WITH INOUT AS EXPLICIT",
    "DROP CAST e AS integer",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(schemaDocument.decode(bad)))), bad);
  }
});

test("replay builds the casts, sorted, with the defaults absent", () => {
  const casts = model(
    `${withFunction} CREATE TYPE f AS ENUM ('x'); CREATE CAST (f AS integer) WITH INOUT AS IMPLICIT;
     CREATE CAST (e AS bigint) WITH INOUT AS ASSIGNMENT;`,
  ).casts;
  assert.deepEqual(
    casts?.map((item) => [item.source, item.target, item.definition]),
    [
      [
        { kind: "enum", name: "e", schema: "public" },
        { name: "bigint" },
        { "postgresql:context": "assignment", "postgresql:method": "inout" },
      ],
      [
        { kind: "enum", name: "e", schema: "public" },
        { name: "integer" },
        {
          "postgresql:function": {
            arguments: [{ kind: "enum", name: "e", schema: "public" }],
            name: "ef",
            schema: "public",
          },
        },
      ],
      [
        { kind: "enum", name: "f", schema: "public" },
        { name: "integer" },
        { "postgresql:context": "implicit", "postgresql:method": "inout" },
      ],
    ],
  );
  assert.equal(model(`${withFunction} DROP CAST (e AS integer);`).casts, undefined);
});

test("CREATE CAST refuses as PostgreSQL does", () => {
  accepted(withFunction);
  accepted(`${enumType} CREATE CAST (e AS text) WITH INOUT AS IMPLICIT;`);
  accepted(`${fixed} CREATE CAST (b4 AS integer) WITHOUT FUNCTION;`);
  // The domain is only warned about with a function or INOUT.
  accepted("CREATE DOMAIN d AS integer; CREATE CAST (d AS bigint) WITH INOUT;");
  refused(
    "CREATE CAST (nosuch AS integer) WITH INOUT",
    "UndeclaredType",
    "Type public.nosuch is not declared",
  );
  refused(
    "CREATE CAST (anyarray AS integer) WITHOUT FUNCTION",
    "IncompatibleChange",
    "source data type anyarray is a pseudo-type",
  );
  refused(
    "CREATE CAST (integer AS internal) WITHOUT FUNCTION",
    "IncompatibleChange",
    "target data type internal is a pseudo-type",
  );
  refused(
    "CREATE CAST (integer AS integer) WITH INOUT",
    "IncompatibleChange",
    "source data type and target data type are the same",
  );
  // A length coercion function takes more than one argument.
  accepted(
    "CREATE FUNCTION lc(integer, integer) RETURNS integer LANGUAGE sql AS 'SELECT $1'; CREATE CAST (integer AS integer) WITH FUNCTION lc(integer, integer);",
  );
  refused(
    `${enumType} CREATE CAST (e AS integer) WITH FUNCTION nosuch(e)`,
    "UndeclaredFunction",
    "function nosuch(e) does not exist",
  );
  refused(
    `${enumType} CREATE FUNCTION f0() RETURNS integer LANGUAGE sql AS 'SELECT 1'; CREATE CAST (e AS integer) WITH FUNCTION f0()`,
    "IncompatibleChange",
    "cast function must take one to three arguments",
  );
  refused(
    `${enumType} CREATE FUNCTION fa(text) RETURNS integer LANGUAGE sql AS 'SELECT 1'; CREATE CAST (e AS integer) WITH FUNCTION fa(text)`,
    "IncompatibleChange",
    "argument of cast function must match or be binary-coercible from source data type",
  );
  refused(
    `${enumType} CREATE FUNCTION fb(e, text) RETURNS integer LANGUAGE sql AS 'SELECT 1'; CREATE CAST (e AS integer) WITH FUNCTION fb(e, text)`,
    "IncompatibleChange",
    "second argument of cast function must be type integer",
  );
  refused(
    `${enumType} CREATE FUNCTION fc(e, integer, text) RETURNS integer LANGUAGE sql AS 'SELECT 1'; CREATE CAST (e AS integer) WITH FUNCTION fc(e, integer, text)`,
    "IncompatibleChange",
    "third argument of cast function must be type boolean",
  );
  refused(
    `${enumType} CREATE FUNCTION fd(e) RETURNS text LANGUAGE sql AS 'SELECT 1'; CREATE CAST (e AS integer) WITH FUNCTION fd(e)`,
    "IncompatibleChange",
    "return data type of cast function must match or be binary-coercible to target data type",
  );
  refused(
    `${enumType} CREATE FUNCTION fs(e) RETURNS SETOF integer LANGUAGE sql AS 'SELECT 1'; CREATE CAST (e AS integer) WITH FUNCTION fs(e)`,
    "IncompatibleChange",
    "cast function must not return a set",
  );
  refused(
    `${enumType} CREATE PROCEDURE pr(e) LANGUAGE sql AS 'SELECT 1'; CREATE CAST (e AS integer) WITH FUNCTION pr(e)`,
    "IncompatibleChange",
    "pr(e) is not a function",
  );
  // A built-in function is found by its written argument types.
  refused(
    "CREATE CAST (integer AS smallint) WITH FUNCTION pg_catalog.int2(integer)",
    "DuplicateCast",
    "cast from type integer to type smallint already exists",
  );
});

test("WITHOUT FUNCTION compares typlen, typbyval and typalign", () => {
  const physical = "source and target data types are not physically compatible";
  refused("CREATE CAST (integer AS bigint) WITHOUT FUNCTION", "IncompatibleChange", physical);
  // A declared base type: from its own properties, and through LIKE of a built-in type.
  refused(`${fixed} CREATE CAST (b4 AS bigint) WITHOUT FUNCTION`, "IncompatibleChange", physical);
  accepted(`${liked} CREATE CAST (bl AS integer) WITHOUT FUNCTION;`);
  refused(`${liked} CREATE CAST (bl AS text) WITHOUT FUNCTION`, "IncompatibleChange", physical);
  accepted(`${fixed} ${liked} CREATE CAST (bl AS b4) WITHOUT FUNCTION;`);
  refused(
    `${enumType} CREATE CAST (e AS integer) WITHOUT FUNCTION`,
    "IncompatibleChange",
    "enum data types are not binary-compatible",
  );
  refused(
    "CREATE TYPE c1 AS (a integer); CREATE TYPE c2 AS (b integer); CREATE CAST (c1 AS c2) WITHOUT FUNCTION",
    "IncompatibleChange",
    "composite data types are not binary-compatible",
  );
  refused(
    "CREATE CAST (integer[] AS text[]) WITHOUT FUNCTION",
    "IncompatibleChange",
    "array data types are not binary-compatible",
  );
  refused(
    `${fixed} CREATE DOMAIN d AS integer; CREATE CAST (d AS b4) WITHOUT FUNCTION`,
    "IncompatibleChange",
    "domain data types must not be marked binary-compatible",
  );
  // Planner decision: a type whose properties the model does not hold (an extension type) is not checked.
  accepted("CREATE EXTENSION vector; CREATE CAST (vector AS integer) WITHOUT FUNCTION;");
});

test("a cast that exists is refused, whoever made it", () => {
  refused(
    `${withFunction} CREATE CAST (e AS integer) WITH INOUT`,
    "DuplicateCast",
    "cast from type e to type integer already exists",
  );
  refused(
    "CREATE CAST (text AS varchar) WITHOUT FUNCTION",
    "DuplicateCast",
    "cast from type text to type character varying already exists",
  );
});

test("DROP CAST", () => {
  accepted(`${withFunction} DROP CAST IF EXISTS (e AS integer);`);
  accepted(`${enumType} DROP CAST IF EXISTS (e AS integer);`);
  accepted("DROP CAST IF EXISTS (nosuch AS integer);");
  refused(
    `${enumType} DROP CAST (e AS integer)`,
    "UndeclaredCast",
    "cast from type e to type integer does not exist",
  );
  refused("DROP CAST (nosuch AS integer)", "UndeclaredType", "nosuch");
  refused(
    "DROP CAST (integer AS bigint)",
    "DependentObject",
    "cannot drop cast from integer to bigint because it is required by the database system",
  );
  refused(
    "DROP CAST IF EXISTS (integer AS bigint) CASCADE",
    "DependentObject",
    "because it is required by the database system",
  );
});

test("dropping what a cast uses", () => {
  refused(
    `${withFunction} DROP FUNCTION ef(e)`,
    "DependentObject",
    "cast from e to integer depends on function",
  );
  const cascaded = model(`${withFunction} DROP FUNCTION ef(e) CASCADE;`);
  assert.equal(cascaded.casts, undefined);
  // The cast is gone, so the type can go, and the cast can be made again.
  accepted(`${withFunction} DROP FUNCTION ef(e) CASCADE; DROP TYPE e;`);
  accepted(`${withFunction} DROP FUNCTION ef(e) CASCADE; CREATE CAST (e AS integer) WITH INOUT;`);
  refused(
    `${enumType} CREATE CAST (e AS integer) WITH INOUT; DROP TYPE e`,
    "DependentObject",
    "cast from e to integer depends on type",
  );
  assert.equal(
    model(`${enumType} CREATE CAST (e AS integer) WITH INOUT; DROP TYPE e CASCADE;`).casts,
    undefined,
  );
  // A function that is renamed or moved is still the one the cast runs.
  refused(
    `${withFunction} ALTER FUNCTION ef(e) RENAME TO ef2; DROP FUNCTION ef2(e)`,
    "DependentObject",
    "cast from e to integer depends on function",
  );
  accepted(
    `${withFunction} CREATE SCHEMA s2; ALTER FUNCTION ef(e) SET SCHEMA s2; DROP FUNCTION s2.ef(e) CASCADE;`,
  );
  // A type that is renamed is still the one the cast converts.
  accepted(
    `${enumType} CREATE CAST (e AS integer) WITH INOUT; ALTER TYPE e RENAME TO e3; DROP CAST (e3 AS integer);`,
  );
  // A schema holds its types, so it holds the casts that use them.
  const inSchema =
    "CREATE SCHEMA s2; CREATE TYPE s2.e AS ENUM ('a'); CREATE CAST (s2.e AS integer) WITH INOUT;";
  refused(`${inSchema} DROP SCHEMA s2`, "DependentObject", "depends on");
  assert.equal(model(`${inSchema} DROP SCHEMA s2 CASCADE;`).casts, undefined);
});

test("a model that holds casts is written and replays to itself", () => {
  const database = model(
    `${withFunction} CREATE CAST (e AS bigint) WITH INOUT AS ASSIGNMENT;
     CREATE CAST (xid AS oid) WITHOUT FUNCTION AS IMPLICIT;`,
  );
  const written = Effect.runSync(fromDatabaseSchema(JSON.parse(JSON.stringify(database))));
  assert.equal(written.filter((statement) => statement._tag === "CreateCast").length, 3);
  const text = Effect.runSync(schemaDocument.encode(written));
  assert.ok(text.includes("CREATE CAST (public.e AS INTEGER) WITH FUNCTION public.ef(public.e);"));
  assert.deepEqual(model(text).casts, database.casts);
  // The casts follow their functions and types.
  const at = (tag: string) => text.indexOf(tag);
  assert.ok(at("CREATE FUNCTION public.ef") < at("CREATE CAST"));
  // A model without casts writes none.
  assert.ok(
    !Effect.runSync(fromDatabaseSchema(JSON.parse(JSON.stringify(model(toInteger))))).some(
      (statement) => statement._tag === "CreateCast",
    ),
  );
});

test("a document diagnostic of a missing cast may be satisfied by another document", () => {
  // Declared in this document: the refusal is the document's own.
  assert.deepEqual(refusals(`${enumType} DROP CAST (e AS integer)`)[0]?.[0], "UndeclaredCast");
});

const assigned = `${toInteger} CREATE CAST (e AS integer) WITH FUNCTION ef(e) AS ASSIGNMENT;`;

test("ALTER COLUMN TYPE without USING follows declared assignment and implicit casts", () => {
  accepted(`${assigned} CREATE TABLE t (c e); ALTER TABLE t ALTER COLUMN c TYPE integer;`);
  accepted(
    `${toInteger} CREATE CAST (e AS integer) WITH FUNCTION ef(e) AS IMPLICIT; CREATE TABLE t (c e[]); ALTER TABLE t ALTER COLUMN c TYPE integer[];`,
  );
  // Explicit-only, or the other direction: PostgreSQL asks for USING.
  refused(
    `${withFunction} CREATE TABLE t (c e); ALTER TABLE t ALTER COLUMN c TYPE integer;`,
    "IncompatibleChange",
    "does not cast",
  );
  refused(
    `${assigned} CREATE TABLE t (c integer); ALTER TABLE t ALTER COLUMN c TYPE e;`,
    "IncompatibleChange",
    "does not cast",
  );
});

test("declared casts are read by the typing of queries", () => {
  // A RETURN body whose type only a declared assignment cast converts to the declared one.
  const body = (cast: string) =>
    `CREATE FUNCTION uf(uuid) RETURNS boolean LANGUAGE sql AS 'SELECT true'; ${cast}
     CREATE FUNCTION g(x uuid) RETURNS boolean LANGUAGE sql RETURN x;`;
  refused(body(""), "IncompatibleChange", "return type mismatch");
  accepted(body("CREATE CAST (uuid AS boolean) WITH FUNCTION uf(uuid) AS ASSIGNMENT;"));
  accepted(body("CREATE CAST (uuid AS boolean) WITH FUNCTION uf(uuid) AS IMPLICIT;"));
  // An explicit-only cast is not an assignment cast.
  refused(
    body("CREATE CAST (uuid AS boolean) WITH FUNCTION uf(uuid);"),
    "IncompatibleChange",
    "return type mismatch",
  );
});
