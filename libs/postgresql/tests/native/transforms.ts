// Transforms on PostgreSQL 18.7 (ADR 0073 Decisions 6.4 and 6.7, PGC-02-6): `CREATE | DROP
// TRANSFORM`, a routine's `TRANSFORM FOR TYPE` and its array resolution, and the drops that cascade
// to them, each with the engine's SQLSTATE and message. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import type { Native } from "./expand-contract.ts";
import { values } from "./expand-contract.ts";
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

// Functions the engine can run, under names of our own: built-in bodies, stable.
const stable = (name: string, args: string, result: string, extra = "STABLE") =>
  `CREATE FUNCTION ${name}(${args}) RETURNS ${result} LANGUAGE internal ${extra} AS 'int4abs';`;
const from = stable("fa", "internal", "internal");
const to = stable("tb", "internal", "integer");
const transform = `${from} CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION fa(internal));`;
const routine = (type: string) =>
  `CREATE FUNCTION r() RETURNS integer LANGUAGE plpgsql TRANSFORM FOR TYPE ${type} AS 'begin return 1; end';`;
const create = (clause: string) => `CREATE TRANSFORM FOR integer LANGUAGE plpgsql (${clause})`;

const cases: readonly Case[] = [
  // CREATE TRANSFORM.
  { before: from, sql: create("FROM SQL WITH FUNCTION fa(internal)") },
  {
    before: from,
    sql: "CREATE TRANSFORM FOR integer[] LANGUAGE plpgsql (FROM SQL WITH FUNCTION fa)",
  },
  { before: `${from} ${to}`, sql: create("TO SQL WITH FUNCTION tb(internal)") },
  {
    before: `${from} ${to}`,
    sql: create("TO SQL WITH FUNCTION tb(internal), FROM SQL WITH FUNCTION fa(internal)"),
  },
  {
    before: `${from} ${to}`,
    sql: create("FROM SQL WITH FUNCTION fa(internal), TO SQL WITH FUNCTION tb(internal)"),
  },
  {
    code: "UndeclaredType",
    ours: "Type public.nosuch is not declared",
    refused: ["42704", 'type "nosuch" does not exist'],
    sql: "CREATE TRANSFORM FOR nosuch LANGUAGE plpgsql (FROM SQL WITH FUNCTION nosuch(internal))",
  },
  {
    code: "IncompatibleChange",
    refused: ["42809", "data type anyarray is a pseudo-type"],
    sql: "CREATE TRANSFORM FOR anyarray LANGUAGE plpgsql (FROM SQL WITH FUNCTION nosuch(internal))",
  },
  {
    code: "IncompatibleChange",
    refused: ["42809", "data type internal is a pseudo-type"],
    sql: "CREATE TRANSFORM FOR internal LANGUAGE plpgsql (FROM SQL WITH FUNCTION nosuch(internal))",
  },
  {
    before: "CREATE DOMAIN d AS integer",
    code: "IncompatibleChange",
    refused: ["42809", "data type d is a domain"],
    sql: "CREATE TRANSFORM FOR d LANGUAGE plpgsql (FROM SQL WITH FUNCTION nosuch(internal))",
  },
  {
    code: "UndeclaredLanguage",
    refused: ["42704", 'language "nolang" does not exist'],
    sql: "CREATE TRANSFORM FOR integer LANGUAGE nolang (FROM SQL WITH FUNCTION nosuch(internal))",
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch(internal) does not exist"],
    sql: create("FROM SQL WITH FUNCTION nosuch(internal)"),
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", 'could not find a function named "nosuch"'],
    sql: create("FROM SQL WITH FUNCTION nosuch"),
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch(internal) does not exist"],
    sql: create("TO SQL WITH FUNCTION nosuch(internal)"),
  },
  {
    before: stable("fi", "internal", "integer"),
    code: "IncompatibleChange",
    refused: ["42P17", "return data type of FROM SQL function must be internal"],
    sql: create("FROM SQL WITH FUNCTION fi(internal)"),
  },
  {
    before: stable("ti", "internal", "internal"),
    code: "IncompatibleChange",
    refused: ["42P17", "return data type of TO SQL function must be the transform data type"],
    sql: create("TO SQL WITH FUNCTION ti(internal)"),
  },
  {
    before: stable("fv", "internal", "internal", ""),
    code: "IncompatibleChange",
    refused: ["42P17", "transform function must not be volatile"],
    sql: create("FROM SQL WITH FUNCTION fv(internal)"),
  },
  {
    before: stable("fs", "internal", "SETOF internal"),
    code: "IncompatibleChange",
    refused: ["42P17", "transform function must not return a set"],
    sql: create("FROM SQL WITH FUNCTION fs(internal)"),
  },
  {
    before: stable("fn", "internal, int", "internal"),
    code: "IncompatibleChange",
    refused: ["42P17", "transform function must take one argument"],
    sql: create("FROM SQL WITH FUNCTION fn(internal, int)"),
  },
  {
    before: stable("ta", "int", "int"),
    code: "IncompatibleChange",
    refused: ["42P17", "first argument of transform function must be type internal"],
    sql: create("TO SQL WITH FUNCTION ta(int)"),
  },
  {
    before: "CREATE AGGREGATE ag(int) (sfunc = int4pl, stype = int)",
    code: "IncompatibleChange",
    refused: ["42P17", "transform function must be a normal function"],
    sql: create("TO SQL WITH FUNCTION ag(int)"),
  },
  {
    before: "CREATE PROCEDURE pr(int) LANGUAGE sql AS 'select 1'",
    code: "IncompatibleChange",
    refused: ["42809", "pr(integer) is not a function"],
    sql: create("TO SQL WITH FUNCTION pr(int)"),
  },
  {
    before: `${stable("ov", "internal", "integer")} ${stable("ov", "int", "integer")}`,
    code: "IncompatibleChange",
    refused: ["42725", 'function name "ov" is not unique'],
    sql: create("TO SQL WITH FUNCTION ov"),
  },
  {
    before: transform,
    code: "DuplicateTransform",
    refused: ["42710", 'transform for type integer language "plpgsql" already exists'],
    sql: create("FROM SQL WITH FUNCTION fa(internal)"),
  },
  {
    before: transform,
    sql: `CREATE OR REPLACE ${create("FROM SQL WITH FUNCTION fa(internal)").slice(7)}`,
  },
  // DROP TRANSFORM.
  { before: transform, sql: "DROP TRANSFORM FOR integer LANGUAGE plpgsql" },
  { before: transform, sql: "DROP TRANSFORM IF EXISTS FOR int LANGUAGE plpgsql RESTRICT" },
  { sql: "DROP TRANSFORM IF EXISTS FOR integer LANGUAGE plpgsql" },
  { sql: "DROP TRANSFORM IF EXISTS FOR nosuch LANGUAGE plpgsql" },
  { sql: "DROP TRANSFORM IF EXISTS FOR integer LANGUAGE nolang" },
  {
    code: "UndeclaredTransform",
    refused: ["42704", 'transform for type integer language "plpgsql" does not exist'],
    sql: "DROP TRANSFORM FOR integer LANGUAGE plpgsql",
  },
  {
    before: transform,
    code: "UndeclaredTransform",
    refused: ["42704", 'transform for type integer[] language "plpgsql" does not exist'],
    sql: "DROP TRANSFORM FOR integer[] LANGUAGE plpgsql",
  },
  {
    code: "UndeclaredType",
    ours: "Type public.nosuch is not declared",
    refused: ["42704", 'type "nosuch" does not exist'],
    sql: "DROP TRANSFORM FOR nosuch LANGUAGE plpgsql",
  },
  {
    code: "UndeclaredLanguage",
    refused: ["42704", 'language "nolang" does not exist'],
    sql: "DROP TRANSFORM FOR integer LANGUAGE nolang",
  },
  {
    before: `${transform} ${routine("integer")}`,
    code: "DependentObject",
    ours: "function r() depends on transform for integer language plpgsql",
    refused: [
      "2BP01",
      "cannot drop transform for integer language plpgsql because other objects depend on it. function r() depends on transform for integer language plpgsql",
    ],
    sql: "DROP TRANSFORM FOR integer LANGUAGE plpgsql",
  },
  {
    before: `${transform} ${routine("integer")}`,
    sql: "DROP TRANSFORM FOR integer LANGUAGE plpgsql CASCADE",
  },
  {
    before: `${transform} ${routine("integer")}`,
    sql: "DROP FUNCTION r(); DROP TRANSFORM FOR integer LANGUAGE plpgsql",
  },
  // A routine's TRANSFORM FOR TYPE (Decision 6.7).
  { before: transform, sql: routine("integer") },
  { before: transform, sql: routine("integer[]") },
  { before: transform, sql: routine("integer, FOR TYPE int4, FOR TYPE integer[]") },
  { before: `${transform} CREATE DOMAIN da AS integer[]`, sql: routine("da") },
  {
    before: `${transform} CREATE DOMAIN di AS integer`,
    code: "UndeclaredTransform",
    refused: ["42704", 'transform for type di language "plpgsql" does not exist'],
    sql: routine("di"),
  },
  {
    before: `${from} CREATE TRANSFORM FOR integer[] LANGUAGE plpgsql (FROM SQL WITH FUNCTION fa(internal))`,
    code: "UndeclaredTransform",
    ours: 'transform for type integer language "plpgsql" does not exist',
    refused: ["42704", 'transform for type integer language "plpgsql" does not exist'],
    sql: routine("integer[]"),
  },
  {
    before: transform,
    code: "UndeclaredTransform",
    refused: ["42704", 'transform for type text language "plpgsql" does not exist'],
    sql: routine("text"),
  },
  {
    before: transform,
    code: "UndeclaredTransform",
    refused: ["42704", 'transform for type integer language "sql" does not exist'],
    sql: "CREATE FUNCTION r() RETURNS integer LANGUAGE sql TRANSFORM FOR TYPE integer AS 'select 1'",
  },
  {
    before: transform,
    code: "UndeclaredType",
    ours: "Type public.nosuch is not declared",
    refused: ["42704", 'type "nosuch" does not exist'],
    sql: routine("nosuch"),
  },
  {
    before: transform,
    sql: "CREATE PROCEDURE p() LANGUAGE plpgsql TRANSFORM FOR TYPE integer AS 'begin end'",
  },
  // The drops that cascade.
  {
    before: `${transform} ${routine("integer")}`,
    code: "DependentObject",
    ours: "transform for integer language plpgsql depends on function",
    refused: [
      "2BP01",
      "cannot drop function fa(internal) because other objects depend on it. transform for integer language plpgsql depends on function fa(internal)\nfunction r() depends on transform for integer language plpgsql",
    ],
    sql: "DROP FUNCTION fa(internal)",
  },
  { before: `${transform} ${routine("integer")}`, sql: "DROP FUNCTION fa(internal) CASCADE" },
  {
    before: `${from} CREATE TYPE ee AS ENUM ('a'); CREATE TRANSFORM FOR ee LANGUAGE plpgsql (FROM SQL WITH FUNCTION fa(internal))`,
    code: "DependentObject",
    ours: "transform for ee language plpgsql depends on type",
    refused: [
      "2BP01",
      "cannot drop type ee because other objects depend on it. transform for ee language plpgsql depends on type ee",
    ],
    sql: "DROP TYPE ee",
  },
  {
    before: `${from} CREATE TYPE ee AS ENUM ('a'); CREATE TRANSFORM FOR ee LANGUAGE plpgsql (FROM SQL WITH FUNCTION fa(internal)); CREATE FUNCTION r() RETURNS integer LANGUAGE plpgsql TRANSFORM FOR TYPE ee AS 'begin return 1; end'`,
    sql: "DROP TYPE ee CASCADE",
  },
  {
    before: `${from} CREATE LANGUAGE lx HANDLER plpgsql_call_handler; CREATE TRANSFORM FOR integer LANGUAGE lx (FROM SQL WITH FUNCTION fa(internal)); CREATE FUNCTION r() RETURNS integer LANGUAGE lx TRANSFORM FOR TYPE integer AS 'begin return 1; end'`,
    code: "DependentObject",
    ours: "transform for integer language lx depends on language lx",
    refused: [
      "2BP01",
      "cannot drop language lx because other objects depend on it. transform for integer language lx depends on language lx\nfunction r() depends on language lx",
    ],
    sql: "DROP LANGUAGE lx",
  },
  {
    before: `${from} CREATE LANGUAGE lx HANDLER plpgsql_call_handler; CREATE TRANSFORM FOR integer LANGUAGE lx (FROM SQL WITH FUNCTION fa(internal)); CREATE FUNCTION r() RETURNS integer LANGUAGE lx TRANSFORM FOR TYPE integer AS 'begin return 1; end'`,
    sql: "DROP LANGUAGE lx CASCADE",
  },
];

/** The resolved types of the routine `r`, as `pg_proc` stores them. */
const storedTypes = async (
  client: Parameters<Parameters<NativeServer["withDatabase"]>[0]>[0],
): Promise<unknown> =>
  (
    await values(client, "SELECT protrftypes::regtype[]::text FROM pg_proc WHERE proname = 'r'")
  )[0]?.[0];

export const transformTests = (native: Native, server: NativeServer): void => {
  native("transforms: acceptance and messages match the engine", async () => {
    for (const item of cases) {
      const before = item.before === undefined ? "" : `${item.before};`;
      await server.withDatabase(async (client) => {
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
      });
    }
  });

  native(
    "a routine's TRANSFORM FOR TYPE is stored as element types, a type listed twice twice",
    async () => {
      await server.withDatabase(async (client) => {
        await client.query(`${transform} ${routine("integer, FOR TYPE int4, FOR TYPE integer[]")}`);
        assert.equal(await storedTypes(client), "{integer,integer,integer}");
        const model = diagnosticsOf(
          `${transform} ${routine("integer, FOR TYPE int4, FOR TYPE integer[]")}`,
        );
        assert.deepEqual(model.refusals, []);
        assert.deepEqual(
          model.functions.find((item) => item.name === "r")?.definition["postgresql:transforms"],
          [{ name: "integer" }, { name: "integer" }, { name: "integer" }],
        );
      });
    },
  );
};
