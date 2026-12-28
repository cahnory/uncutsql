// Conversions on PostgreSQL 18.7 (ADR 0073 Decisions 5.4 to 5.6, PGC-02-7): `CREATE [DEFAULT] |
// ALTER | DROP CONVERSION`, the encoding and function checks, the drops that cascade, and the two
// limits of Decisions 5.5 and 5.6, each with the engine's SQLSTATE and message. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import { withRoles } from "../declared-roles.ts";
import type { Native } from "./expand-contract.ts";
import { values } from "./expand-contract.ts";
import { diagnosticsOf, outcome } from "./function-languages.ts";
import type { NativeServer } from "./server.ts";

interface Case {
  /** Statements run before `sql`, on the engine and in the model. */
  readonly before?: string;
  /** Our diagnostic code, when we refuse. */
  readonly code?: string;
  /** The engine accepts, and we refuse: a stated limit (Decision 5.5). */
  readonly limit?: true;
  /** What our message holds, when it is not the engine's. */
  readonly ours?: string;
  /** The engine's SQLSTATE and message (with its detail), when it refuses. */
  readonly refused?: readonly [string, string];
  readonly sql: string;
}

const schemaDocument = document(schema, trivia);

/** The model of `sql`, or its refusals. */
const modelOf = (sql: string): DatabaseSchema => {
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(Effect.runSync(schemaDocument.decode(withRoles(sql))))),
  );
  assert.ok(Result.isSuccess(result), `model accepts ${sql}`);
  return result.success;
};

// The conversion function of the engine's own LATIN1 to UTF8 conversion, under a name of our own and
// declared as PostgreSQL requires.
const signature = "integer, integer, cstring, internal, integer, boolean";
const make = (name: string, result = "integer") =>
  `CREATE FUNCTION ${name}(${signature}) RETURNS ${result} LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'iso8859_1_to_utf8';`;
const fn = make("cf");
const create = (name = "c", options = "FOR 'LATIN1' TO 'UTF8' FROM cf") =>
  `CREATE CONVERSION ${name} ${options}`;
const createDefault = (name = "c") =>
  `CREATE DEFAULT CONVERSION ${name} FOR 'LATIN1' TO 'UTF8' FROM cf`;
const conversion = `${fn} ${create()};`;
const defaultConversion = `${fn} ${createDefault()};`;

const cases: readonly Case[] = [
  // CREATE CONVERSION.
  { before: fn, sql: create() },
  { before: fn, sql: createDefault() },
  { before: fn, sql: create("c", "FOR 'latin1' TO 'unicode' FROM cf") },
  { before: fn, sql: create("c", "FOR 'iso-8859-1' TO 'Utf-8' FROM public.cf") },
  { sql: "CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8" },
  {
    before: fn,
    code: "IncompatibleChange",
    refused: ["42704", 'source encoding "nosuch" does not exist'],
    sql: create("c", "FOR 'nosuch' TO 'UTF8' FROM cf"),
  },
  {
    before: fn,
    code: "IncompatibleChange",
    refused: ["42704", 'destination encoding "nosuch" does not exist'],
    sql: create("c", "FOR 'LATIN1' TO 'nosuch' FROM cf"),
  },
  {
    before: fn,
    code: "IncompatibleChange",
    refused: ["42704", 'source encoding "nosuch" does not exist'],
    sql: create("c", "FOR 'nosuch' TO 'nosuch2' FROM cf"),
  },
  {
    code: "UndeclaredFunction",
    refused: [
      "42883",
      "function nosuch(integer, integer, cstring, internal, integer, boolean) does not exist",
    ],
    sql: create("c", "FOR 'LATIN1' TO 'UTF8' FROM nosuch"),
  },
  {
    before: "CREATE SCHEMA s",
    code: "UndeclaredFunction",
    refused: [
      "42883",
      "function s.nosuch(integer, integer, cstring, internal, integer, boolean) does not exist",
    ],
    sql: create("c", "FOR 'LATIN1' TO 'UTF8' FROM s.nosuch"),
  },
  {
    // Another signature is another function.
    before: "CREATE FUNCTION other(integer) RETURNS integer LANGUAGE internal AS 'int4abs'",
    code: "UndeclaredFunction",
    refused: [
      "42883",
      "function other(integer, integer, cstring, internal, integer, boolean) does not exist",
    ],
    sql: create("c", "FOR 'LATIN1' TO 'UTF8' FROM other"),
  },
  {
    before: make("bad", "bigint"),
    code: "IncompatibleChange",
    refused: ["42P17", "encoding conversion function bad must return type integer"],
    sql: create("c", "FOR 'LATIN1' TO 'UTF8' FROM bad"),
  },
  {
    code: "UndeclaredNamespace",
    ours: "Conversion nosch.c is in schema nosch, which no earlier CREATE SCHEMA declares",
    refused: ["3F000", 'schema "nosch" does not exist'],
    sql: "CREATE CONVERSION nosch.c FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8",
  },
  {
    before: conversion,
    code: "DuplicateConversion",
    refused: ["42710", 'conversion "c" already exists'],
    sql: create(),
  },
  {
    before: defaultConversion,
    code: "DuplicateConversion",
    refused: ["42710", "default conversion for LATIN1 to UTF8 already exists"],
    sql: createDefault("d"),
  },
  {
    // A default of another pair, a default in another schema, and a conversion that is not default.
    before: `${defaultConversion} CREATE SCHEMA s;`,
    sql: "CREATE DEFAULT CONVERSION s.d FOR 'LATIN1' TO 'UTF8' FROM cf",
  },
  { before: defaultConversion, sql: create("d") },
  {
    before: `${conversion}`,
    sql: createDefault("d"),
  },
  {
    code: "IncompatibleChange",
    refused: ["42P17", 'encoding conversion to or from "SQL_ASCII" is not supported'],
    sql: create("c", "FOR 'SQL_ASCII' TO 'UTF8' FROM nosuch"),
  },
  {
    before: make("bad", "bigint"),
    code: "IncompatibleChange",
    refused: ["42P17", 'encoding conversion to or from "SQL_ASCII" is not supported'],
    sql: create("c", "FOR 'SQL_ASCII' TO 'UTF8' FROM bad"),
  },
  {
    before: conversion,
    code: "IncompatibleChange",
    refused: ["42P17", 'encoding conversion to or from "SQL_ASCII" is not supported'],
    sql: create("c", "FOR 'SQL_ASCII' TO 'UTF8' FROM cf"),
  },
  {
    before: fn,
    code: "IncompatibleChange",
    refused: ["42P17", 'encoding conversion to or from "SQL_ASCII" is not supported'],
    sql: create("c", "FOR 'UTF8' TO 'sqlascii' FROM cf"),
  },
  // SET SCHEMA into the schema it is in changes nothing; RENAME TO its own name is a duplicate.
  { before: conversion, sql: "ALTER CONVERSION c SET SCHEMA public" },
  // ALTER CONVERSION.
  { before: conversion, sql: "ALTER CONVERSION c RENAME TO d" },
  { before: conversion, sql: "ALTER CONVERSION c OWNER TO CURRENT_USER" },
  { before: `${conversion} CREATE SCHEMA s;`, sql: "ALTER CONVERSION c SET SCHEMA s" },
  {
    code: "UndeclaredConversion",
    refused: ["42704", 'conversion "nosuch" does not exist'],
    sql: "ALTER CONVERSION nosuch RENAME TO d",
  },
  {
    code: "UndeclaredConversion",
    refused: ["42704", 'conversion "nosuch" does not exist'],
    sql: "ALTER CONVERSION nosuch OWNER TO CURRENT_USER",
  },
  {
    before: conversion,
    code: "UndeclaredNamespace",
    refused: ["3F000", 'schema "nosch" does not exist'],
    sql: "ALTER CONVERSION c SET SCHEMA nosch",
  },
  {
    before: `${conversion} ${create("d")};`,
    code: "DuplicateConversion",
    refused: ["42710", 'conversion "d" already exists in schema "public"'],
    sql: "ALTER CONVERSION c RENAME TO d",
  },
  {
    before: `${conversion} CREATE SCHEMA s; CREATE CONVERSION s.c FOR 'LATIN1' TO 'UTF8' FROM cf;`,
    code: "DuplicateConversion",
    refused: ["42710", 'conversion "c" already exists in schema "s"'],
    sql: "ALTER CONVERSION c SET SCHEMA s",
  },
  {
    before: conversion,
    code: "DuplicateConversion",
    refused: ["42710", 'conversion "c" already exists in schema "public"'],
    sql: "ALTER CONVERSION c RENAME TO c",
  },
  // Decision 5.6: SET SCHEMA and RENAME TO check the name only, so two defaults can meet.
  {
    before: `${defaultConversion} CREATE SCHEMA s; CREATE DEFAULT CONVERSION s.d FOR 'LATIN1' TO 'UTF8' FROM cf;`,
    sql: "ALTER CONVERSION c SET SCHEMA s",
  },
  // Decision 5.5: a built-in conversion.
  {
    code: "UndeclaredConversion",
    limit: true,
    ours: 'conversion "iso_8859_1_to_utf8" is built in, which no schema file declares',
    sql: "ALTER CONVERSION iso_8859_1_to_utf8 RENAME TO mine",
  },
  {
    code: "UndeclaredConversion",
    limit: true,
    ours: 'conversion "iso_8859_1_to_utf8" is built in, which no schema file declares',
    sql: "ALTER CONVERSION pg_catalog.iso_8859_1_to_utf8 OWNER TO CURRENT_USER",
  },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop conversion iso_8859_1_to_utf8 because it is required by the database system",
    ],
    sql: "DROP CONVERSION iso_8859_1_to_utf8",
  },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop conversion iso_8859_1_to_utf8 because it is required by the database system",
    ],
    sql: "DROP CONVERSION IF EXISTS pg_catalog.iso_8859_1_to_utf8 CASCADE",
  },
  // DROP CONVERSION.
  { before: conversion, sql: "DROP CONVERSION c" },
  { before: conversion, sql: "DROP CONVERSION IF EXISTS public.c RESTRICT" },
  { before: conversion, sql: "DROP CONVERSION c CASCADE" },
  { sql: "DROP CONVERSION IF EXISTS c" },
  { sql: "DROP CONVERSION IF EXISTS nosch.c" },
  {
    code: "UndeclaredConversion",
    refused: ["42704", 'conversion "c" does not exist'],
    sql: "DROP CONVERSION c",
  },
  {
    code: "UndeclaredNamespace",
    refused: ["3F000", 'schema "nosch" does not exist'],
    sql: "DROP CONVERSION nosch.c",
  },
  // The drops that cascade.
  {
    before: conversion,
    code: "DependentObject",
    ours: "conversion c depends on function",
    refused: [
      "2BP01",
      "cannot drop function cf(integer,integer,cstring,internal,integer,boolean) because other objects depend on it. conversion c depends on function cf(integer,integer,cstring,internal,integer,boolean)",
    ],
    sql: `DROP FUNCTION cf(${signature})`,
  },
  { before: conversion, sql: `DROP FUNCTION cf(${signature}) CASCADE` },
  { before: conversion, sql: `DROP CONVERSION c; DROP FUNCTION cf(${signature})` },
  {
    before: `CREATE SCHEMA s; ${fn} CREATE CONVERSION s.c FOR 'LATIN1' TO 'UTF8' FROM cf;`,
    code: "DependentObject",
    ours: "conversion s.c depends on schema s",
    refused: [
      "2BP01",
      "cannot drop schema s because other objects depend on it. conversion s.c depends on schema s",
    ],
    sql: "DROP SCHEMA s",
  },
  {
    before: `CREATE SCHEMA s; ${fn} CREATE CONVERSION s.c FOR 'LATIN1' TO 'UTF8' FROM cf;`,
    sql: "DROP SCHEMA s CASCADE",
  },
  {
    before: `CREATE SCHEMA s; ${make("s.cf")} CREATE CONVERSION c FOR 'LATIN1' TO 'UTF8' FROM s.cf;`,
    sql: "DROP SCHEMA s CASCADE",
  },
  // A function that moves or is renamed stays the conversion's function.
  {
    before: conversion,
    sql: `ALTER FUNCTION cf(${signature}) RENAME TO cf2; DROP FUNCTION cf2(${signature}) CASCADE`,
  },
  {
    before: `${conversion} CREATE SCHEMA s;`,
    sql: `ALTER FUNCTION cf(${signature}) SET SCHEMA s; DROP FUNCTION s.cf(${signature}) CASCADE`,
  },
  {
    before: `${conversion} CREATE SCHEMA s;`,
    code: "DependentObject",
    ours: "conversion c depends on function",
    refused: [
      "2BP01",
      "cannot drop function s.cf(integer,integer,cstring,internal,integer,boolean) because other objects depend on it. conversion c depends on function s.cf(integer,integer,cstring,internal,integer,boolean)",
    ],
    sql: `ALTER FUNCTION cf(${signature}) SET SCHEMA s; DROP FUNCTION s.cf(${signature})`,
  },
];

/** The conversions of the catalog, as `schema.name for default`. */
const stored = async (
  client: Parameters<Parameters<NativeServer["withDatabase"]>[0]>[0],
): Promise<readonly (readonly unknown[])[]> =>
  values(
    client,
    `SELECT n.nspname || '.' || c.conname, pg_encoding_to_char(c.conforencoding), pg_encoding_to_char(c.contoencoding), c.condefault
     FROM pg_conversion c JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname NOT IN ('pg_catalog') ORDER BY 1`,
  );

export const conversionTests = (native: Native, server: NativeServer): void => {
  native("conversions: acceptance and messages match the engine", async () => {
    const failures: string[] = [];
    for (const item of cases) {
      try {
        const before = item.before === undefined ? "" : `${item.before};`;
        await server.withDatabase(async (client) => {
          if (before !== "") {
            await client.query(before);
          }
          const engine = await outcome(client, item.sql);
          const ours = diagnosticsOf(`${before}${item.sql}`);
          if (item.limit === true) {
            assert.equal(engine, undefined, `engine accepts ${item.sql}`);
            const [first] = ours.refusals;
            assert.ok(first !== undefined, `model refuses ${item.sql}`);
            assert.equal(first[0], item.code, item.sql);
            assert.ok(first[1]!.includes(item.ours!), `${item.sql}: ${first[1]}`);
            return;
          }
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
      } catch (error) {
        failures.push(
          String((error as Error).message)
            .split("\n")
            .slice(0, 6)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });

  native("encodings are stored canonically, whatever alias the statement uses", async () => {
    const sql = `${fn} CREATE DEFAULT CONVERSION c FOR 'latin1' TO 'unicode' FROM cf;`;
    await server.withDatabase(async (client) => {
      await client.query(sql);
      assert.deepEqual(await stored(client), [["public.c", "LATIN1", "UTF8", true]]);
      const [item] = modelOf(sql).conversions ?? [];
      assert.deepEqual(item?.definition, {
        "postgresql:default": true,
        "postgresql:for": "LATIN1",
        "postgresql:function": { name: "cf", schema: "public" },
        "postgresql:to": "UTF8",
      });
    });
  });

  native("SET SCHEMA can leave two defaults for one pair in a schema (Decision 5.6)", async () => {
    const sql = `${defaultConversion} CREATE SCHEMA s; CREATE DEFAULT CONVERSION s.d FOR 'LATIN1' TO 'UTF8' FROM cf; ALTER CONVERSION c SET SCHEMA s;`;
    await server.withDatabase(async (client) => {
      await client.query(sql);
      assert.deepEqual(await stored(client), [
        ["s.c", "LATIN1", "UTF8", true],
        ["s.d", "LATIN1", "UTF8", true],
      ]);
      assert.deepEqual(
        (modelOf(sql).conversions ?? []).map((item) => [item.identity.schema, item.name]),
        [
          ["s", "c"],
          ["s", "d"],
        ],
      );
    });
  });
};
