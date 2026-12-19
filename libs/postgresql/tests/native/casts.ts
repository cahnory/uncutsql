// Casts on PostgreSQL 18.7 (ADR 0073 Decision 5.1, PGC-03-5): `CREATE | DROP CAST` with the checks of
// `CreateCast`, each message with the engine's SQLSTATE, and the drops that cascade to a cast.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import type { Native } from "./expand-contract.ts";
import { diagnosticsOf, outcome } from "./function-languages.ts";
import type { NativeServer } from "./server.ts";

interface Case {
  /** Statements run before `sql`, on the engine and in the model. */
  readonly before?: string;
  /** Our diagnostic code, when the engine refuses. */
  readonly code?: string;
  /** What our message holds, when it is not the engine's. */
  readonly ours?: string;
  /** The engine's SQLSTATE and message (with its detail), when it refuses. */
  readonly refused?: readonly [string, string];
  readonly sql: string;
}

const internal = (name: string, args: string, result: string, extra = "") =>
  `CREATE FUNCTION ${name}(${args}) RETURNS ${result} LANGUAGE internal ${extra} AS 'int4abs';`;
const base = (name: string, options: string) =>
  `CREATE TYPE ${name}; CREATE FUNCTION ${name}_in(cstring) RETURNS ${name} LANGUAGE internal IMMUTABLE STRICT AS 'int4in'; CREATE FUNCTION ${name}_out(${name}) RETURNS cstring LANGUAGE internal IMMUTABLE STRICT AS 'int4out'; CREATE TYPE ${name} (INPUT = ${name}_in, OUTPUT = ${name}_out, ${options});`;

const enumType = "CREATE TYPE e AS ENUM ('a', 'b');";
const toInteger = `${enumType} ${internal("ef", "e", "integer")}`;
const cast = "CREATE CAST (e AS integer) WITH FUNCTION ef(e)";
const fixed = base("b4", "INTERNALLENGTH = 4, PASSEDBYVALUE, ALIGNMENT = int4");
const liked = base("bl", "LIKE = integer");

const cases: readonly Case[] = [
  // Accepted forms.
  { before: toInteger, sql: cast },
  { before: toInteger, sql: `${cast} AS ASSIGNMENT` },
  { before: toInteger, sql: `${cast} AS IMPLICIT` },
  { before: toInteger, sql: "CREATE CAST (e AS integer) WITH FUNCTION ef" },
  { before: enumType, sql: "CREATE CAST (e AS bigint) WITH INOUT" },
  { before: enumType, sql: "CREATE CAST (e AS text) WITH INOUT AS IMPLICIT" },
  { before: fixed, sql: "CREATE CAST (b4 AS integer) WITHOUT FUNCTION" },
  { before: `${fixed} ${liked}`, sql: "CREATE CAST (bl AS b4) WITHOUT FUNCTION" },
  { before: liked, sql: "CREATE CAST (bl AS integer) WITHOUT FUNCTION AS ASSIGNMENT" },
  { before: `${fixed} CREATE DOMAIN d AS integer;`, sql: "CREATE CAST (d AS bigint) WITH INOUT" },
  {
    before: internal("lc", "integer, integer", "integer"),
    sql: "CREATE CAST (integer AS integer) WITH FUNCTION lc(integer, integer)",
  },
  // Types.
  {
    code: "UndeclaredType",
    ours: "Type public.nosuch is not declared",
    refused: ["42704", 'type "nosuch" does not exist'],
    sql: "CREATE CAST (nosuch AS integer) WITH INOUT",
  },
  {
    code: "IncompatibleChange",
    refused: ["42809", "source data type anyarray is a pseudo-type"],
    sql: "CREATE CAST (anyarray AS integer) WITHOUT FUNCTION",
  },
  {
    code: "IncompatibleChange",
    refused: ["42809", "target data type internal is a pseudo-type"],
    sql: "CREATE CAST (integer AS internal) WITHOUT FUNCTION",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "source data type and target data type are the same"],
    sql: "CREATE CAST (integer AS integer) WITHOUT FUNCTION",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "source data type and target data type are the same"],
    sql: "CREATE CAST (integer AS integer) WITH INOUT",
  },
  {
    before: internal("lc", "integer", "integer"),
    code: "IncompatibleChange",
    refused: ["42P17", "source data type and target data type are the same"],
    sql: "CREATE CAST (integer AS integer) WITH FUNCTION lc(integer)",
  },
  // Same types with a function that is also wrong: the function's checks come first.
  {
    before: internal("lt", "text", "text"),
    code: "IncompatibleChange",
    refused: [
      "42P17",
      "argument of cast function must match or be binary-coercible from source data type",
    ],
    sql: "CREATE CAST (integer AS integer) WITH FUNCTION lt(text)",
  },
  // WITH FUNCTION.
  {
    before: enumType,
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch(e) does not exist"],
    sql: "CREATE CAST (e AS integer) WITH FUNCTION nosuch(e)",
  },
  {
    before: enumType,
    code: "UndeclaredFunction",
    refused: ["42883", 'could not find a function named "nosuch"'],
    sql: "CREATE CAST (e AS integer) WITH FUNCTION nosuch",
  },
  {
    before: `${enumType} ${internal("f0", "", "integer")}`,
    code: "IncompatibleChange",
    refused: ["42P17", "cast function must take one to three arguments"],
    sql: "CREATE CAST (e AS integer) WITH FUNCTION f0()",
  },
  {
    before: `${enumType} ${internal("f4", "e, integer, boolean, integer", "integer")}`,
    code: "IncompatibleChange",
    refused: ["42P17", "cast function must take one to three arguments"],
    sql: "CREATE CAST (e AS integer) WITH FUNCTION f4(e, integer, boolean, integer)",
  },
  {
    before: `${enumType} ${internal("fa", "text", "integer")}`,
    code: "IncompatibleChange",
    refused: [
      "42P17",
      "argument of cast function must match or be binary-coercible from source data type",
    ],
    sql: "CREATE CAST (e AS integer) WITH FUNCTION fa(text)",
  },
  {
    before: `${enumType} ${internal("fb", "e, text", "integer")}`,
    code: "IncompatibleChange",
    refused: ["42P17", "second argument of cast function must be type integer"],
    sql: "CREATE CAST (e AS integer) WITH FUNCTION fb(e, text)",
  },
  {
    before: `${enumType} ${internal("fc", "e, integer, text", "integer")}`,
    code: "IncompatibleChange",
    refused: ["42P17", "third argument of cast function must be type boolean"],
    sql: "CREATE CAST (e AS integer) WITH FUNCTION fc(e, integer, text)",
  },
  {
    before: `${enumType} ${internal("fd", "e", "text")}`,
    code: "IncompatibleChange",
    refused: [
      "42P17",
      "return data type of cast function must match or be binary-coercible to target data type",
    ],
    sql: "CREATE CAST (e AS integer) WITH FUNCTION fd(e)",
  },
  {
    before: `${enumType} CREATE FUNCTION fw(e) RETURNS integer LANGUAGE internal WINDOW AS 'window_row_number';`,
    code: "IncompatibleChange",
    refused: ["42P17", "cast function must be a normal function"],
    sql: "CREATE CAST (e AS integer) WITH FUNCTION fw(e)",
  },
  {
    before: `${enumType} ${internal("fs", "e", "SETOF integer")}`,
    code: "IncompatibleChange",
    refused: ["42P17", "cast function must not return a set"],
    sql: "CREATE CAST (e AS integer) WITH FUNCTION fs(e)",
  },
  {
    before: `${enumType} CREATE PROCEDURE pr(e) LANGUAGE sql AS 'SELECT 1';`,
    code: "IncompatibleChange",
    refused: ["42809", "pr(e) is not a function"],
    sql: "CREATE CAST (e AS integer) WITH FUNCTION pr(e)",
  },
  // WITHOUT FUNCTION.
  {
    code: "IncompatibleChange",
    refused: ["42P17", "source and target data types are not physically compatible"],
    sql: "CREATE CAST (integer AS bigint) WITHOUT FUNCTION",
  },
  {
    before: fixed,
    code: "IncompatibleChange",
    refused: ["42P17", "source and target data types are not physically compatible"],
    sql: "CREATE CAST (b4 AS bigint) WITHOUT FUNCTION",
  },
  {
    before: liked,
    code: "IncompatibleChange",
    refused: ["42P17", "source and target data types are not physically compatible"],
    sql: "CREATE CAST (bl AS text) WITHOUT FUNCTION",
  },
  {
    before: `${enumType} CREATE TYPE e2 AS ENUM ('x');`,
    code: "IncompatibleChange",
    refused: ["42P17", "enum data types are not binary-compatible"],
    sql: "CREATE CAST (e AS e2) WITHOUT FUNCTION",
  },
  {
    before: enumType,
    code: "IncompatibleChange",
    refused: ["42P17", "enum data types are not binary-compatible"],
    sql: "CREATE CAST (e AS integer) WITHOUT FUNCTION",
  },
  {
    before: "CREATE TYPE c1 AS (a integer); CREATE TYPE c2 AS (b integer);",
    code: "IncompatibleChange",
    refused: ["42P17", "composite data types are not binary-compatible"],
    sql: "CREATE CAST (c1 AS c2) WITHOUT FUNCTION",
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", "array data types are not binary-compatible"],
    sql: "CREATE CAST (integer[] AS text[]) WITHOUT FUNCTION",
  },
  {
    before: `${fixed} CREATE DOMAIN d AS integer;`,
    code: "IncompatibleChange",
    refused: ["42P17", "domain data types must not be marked binary-compatible"],
    sql: "CREATE CAST (d AS b4) WITHOUT FUNCTION",
  },
  // Duplicates.
  {
    before: `${toInteger} ${cast};`,
    code: "DuplicateCast",
    refused: ["42710", "cast from type e to type integer already exists"],
    sql: "CREATE CAST (e AS integer) WITH INOUT",
  },
  {
    code: "DuplicateCast",
    refused: ["42710", "cast from type text to type character varying already exists"],
    sql: "CREATE CAST (text AS varchar) WITHOUT FUNCTION",
  },
  {
    code: "DuplicateCast",
    refused: ["42710", "cast from type integer to type smallint already exists"],
    sql: "CREATE CAST (integer AS smallint) WITH FUNCTION pg_catalog.int2(integer)",
  },
  // DROP CAST.
  { before: `${toInteger} ${cast};`, sql: "DROP CAST (e AS integer)" },
  { before: `${toInteger} ${cast};`, sql: "DROP CAST IF EXISTS (e AS integer) RESTRICT" },
  { before: `${toInteger} ${cast};`, sql: "DROP CAST (e AS integer) CASCADE" },
  {
    before: enumType,
    code: "UndeclaredCast",
    refused: ["42704", "cast from type e to type integer does not exist"],
    sql: "DROP CAST (e AS integer)",
  },
  { before: enumType, sql: "DROP CAST IF EXISTS (e AS integer)" },
  {
    code: "UndeclaredType",
    ours: "Type public.nosuch is not declared",
    refused: ["42704", 'type "nosuch" does not exist'],
    sql: "DROP CAST (nosuch AS integer)",
  },
  { sql: "DROP CAST IF EXISTS (nosuch AS integer)" },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop cast from integer to bigint because it is required by the database system",
    ],
    sql: "DROP CAST (integer AS bigint)",
  },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop cast from integer to bigint because it is required by the database system",
    ],
    sql: "DROP CAST IF EXISTS (integer AS bigint) CASCADE",
  },
  // What a cast depends on.
  {
    before: `${toInteger} ${cast};`,
    code: "DependentObject",
    ours: "cast from e to integer depends on function",
    refused: [
      "2BP01",
      "cannot drop function ef(e) because other objects depend on it. cast from e to integer depends on function ef(e)",
    ],
    sql: "DROP FUNCTION ef(e)",
  },
  { before: `${toInteger} ${cast};`, sql: "DROP FUNCTION ef(e) CASCADE; DROP TYPE e" },
  {
    before: `${toInteger} ${cast};`,
    sql: "DROP FUNCTION ef(e) CASCADE; CREATE CAST (e AS integer) WITH INOUT",
  },
  {
    before: `${enumType} CREATE CAST (e AS integer) WITH INOUT;`,
    code: "DependentObject",
    ours: "cast from e to integer depends on type",
    refused: [
      "2BP01",
      "cannot drop type e because other objects depend on it. cast from e to integer depends on type e",
    ],
    sql: "DROP TYPE e",
  },
  {
    before: `${enumType} CREATE CAST (e AS integer) WITH INOUT;`,
    sql: "DROP TYPE e CASCADE; CREATE TYPE e AS ENUM ('z'); CREATE CAST (e AS integer) WITH INOUT",
  },
  {
    before: `${toInteger} ${cast};`,
    sql: "ALTER FUNCTION ef(e) RENAME TO ef2; DROP CAST (e AS integer); DROP FUNCTION ef2(e)",
  },
  {
    before: `${toInteger} ${cast}; CREATE SCHEMA s2;`,
    sql: "ALTER FUNCTION ef(e) SET SCHEMA s2; DROP FUNCTION s2.ef(e) CASCADE; DROP TYPE e",
  },
  {
    before: `${toInteger} ${cast};`,
    code: "DependentObject",
    ours: "cast from e to integer depends on function",
    refused: [
      "2BP01",
      "cannot drop function ef2(e) because other objects depend on it. cast from e to integer depends on function ef2(e)",
    ],
    sql: "ALTER FUNCTION ef(e) RENAME TO ef2; DROP FUNCTION ef2(e)",
  },
  {
    before: `${enumType} CREATE CAST (e AS integer) WITH INOUT;`,
    sql: "ALTER TYPE e RENAME TO e3; DROP CAST (e3 AS integer)",
  },
  {
    before: `CREATE SCHEMA s2; CREATE TYPE s2.e AS ENUM ('a'); CREATE CAST (s2.e AS integer) WITH INOUT;`,
    code: "DependentObject",
    ours: "depends on",
    refused: [
      "2BP01",
      "cannot drop schema s2 because other objects depend on it. type s2.e depends on schema s2\ncast from s2.e to integer depends on type s2.e",
    ],
    sql: "DROP SCHEMA s2",
  },
  {
    before: `CREATE SCHEMA s2; CREATE TYPE s2.e AS ENUM ('a'); CREATE CAST (s2.e AS integer) WITH INOUT;`,
    sql: "DROP SCHEMA s2 CASCADE; CREATE SCHEMA s2; CREATE TYPE s2.e AS ENUM ('a'); CREATE CAST (s2.e AS integer) WITH INOUT",
  },
  // A stored expression that casts through the function depends on it, not on `pg_cast` (PGC-03-6).
  {
    before: `${toInteger} ${cast}; CREATE TABLE t (a e); CREATE VIEW v AS SELECT a::integer AS x FROM t;`,
    code: "DependentObject",
    ours: "view public.v depends on function",
    refused: [
      "2BP01",
      "cannot drop function ef(e) because other objects depend on it. cast from e to integer depends on function ef(e)\nview v depends on function ef(e)",
    ],
    sql: "DROP FUNCTION ef(e)",
  },
  {
    before: `${toInteger} ${cast}; CREATE TABLE t (a e); CREATE VIEW v AS SELECT a::integer AS x FROM t;`,
    sql: "DROP CAST (e AS integer)",
  },
  {
    before: `${toInteger} ${cast}; CREATE TABLE t (a e); CREATE VIEW v AS SELECT a::integer AS x FROM t;`,
    sql: "DROP FUNCTION ef(e) CASCADE; CREATE VIEW v AS SELECT 1 AS x",
  },
  {
    before: `${toInteger} ${cast}; CREATE TABLE t (a e, CHECK (a::integer > 0));`,
    code: "DependentObject",
    ours: "depends on function",
    refused: [
      "2BP01",
      "cannot drop function ef(e) because other objects depend on it. cast from e to integer depends on function ef(e)\nconstraint t_a_check on table t depends on function ef(e)",
    ],
    sql: "DROP FUNCTION ef(e)",
  },
  // A declared assignment cast converts a RETURN body, an explicit-only one does not.
  {
    before: `${internal("uf", "uuid", "boolean")} CREATE CAST (uuid AS boolean) WITH FUNCTION uf(uuid) AS ASSIGNMENT;`,
    sql: "CREATE FUNCTION g(x uuid) RETURNS boolean LANGUAGE sql RETURN x",
  },
  {
    before: `${internal("uf", "uuid", "boolean")} CREATE CAST (uuid AS boolean) WITH FUNCTION uf(uuid);`,
    code: "IncompatibleChange",
    ours: "return type mismatch",
    refused: [
      "42P13",
      "return type mismatch in function declared to return boolean. Actual return type is uuid.",
    ],
    sql: "CREATE FUNCTION g(x uuid) RETURNS boolean LANGUAGE sql RETURN x",
  },
];

export const castTests = (native: Native, server: NativeServer): void => {
  native("casts: acceptance and messages match the engine", async () => {
    const failures: string[] = [];
    for (const item of cases) {
      const before = item.before === undefined ? "" : `${item.before}\n`;
      await server.withDatabase(async (client) => {
        try {
          if (before !== "") {
            await client.query(before);
          }
          const engine = await outcome(client, item.sql);
          const ours = diagnosticsOf(`${before}${item.sql}`);
          if (item.refused === undefined) {
            assert.equal(engine, undefined, `engine accepts ${item.sql}`);
            assert.deepEqual(ours.refusals, [], `model accepts ${item.sql}`);
            return;
          }
          assert.deepEqual(
            engine && [engine.code, engine.text],
            item.refused,
            `engine refuses ${item.sql}`,
          );
          const [first] = ours.refusals;
          assert.ok(first !== undefined, `model refuses ${item.sql}`);
          assert.equal(first[0], item.code, item.sql);
          assert.ok(first[1]!.includes(item.ours ?? item.refused[1]), `${item.sql}: ${first[1]}`);
        } catch (error) {
          failures.push(`${item.sql}\n  ${(error as Error).message.split("\n").join("\n  ")}`);
        }
      });
    }
    assert.deepEqual(failures, []);
  });
};
