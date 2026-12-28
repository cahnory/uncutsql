// Function languages and pseudo-types on PostgreSQL 18.7 (ADR 0061 Decisions 7.4 and 7.5,
// PGO-06-2): the `internal` lookup, the default cost per language, the two-string `AS`, and the
// rules on pseudo-types in a signature, each with the engine's message, SQLSTATE and our code.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";
import type pg from "pg";

import { document } from "@uncutsql/codec";
import type { DatabaseFunction, SchemaDiffError } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../../src/index.ts";
import { builtinInternalNames } from "../../src/model/builtin-catalog.ts";
import { trivia } from "../../src/tokens.ts";
import { withRoles } from "../declared-roles.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const schemaDocument = document(schema, trivia);

export const diagnosticsOf = (
  sql: string,
): { readonly functions: readonly DatabaseFunction[]; readonly refusals: readonly string[][] } => {
  const parsed = Effect.runSync(Effect.result(schemaDocument.decode(withRoles(sql))));
  if (Result.isFailure(parsed)) {
    return { functions: [], refusals: [["InvalidFunctionDefinition", String(parsed.failure)]] };
  }
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parsed.success)));
  return Result.isSuccess(result)
    ? { functions: result.success.functions ?? [], refusals: [] }
    : {
        functions: [],
        refusals: (result.failure as SchemaDiffError).diagnostics.map((item) => [
          item.code,
          item.message,
        ]),
      };
};

/** What the engine says about `sql`: nothing when it runs. */
export const outcome = async (client: pg.Client, sql: string) => {
  try {
    await client.query(sql);
    return undefined;
  } catch (error) {
    const { code, detail, message } = error as { code: string; detail?: string; message: string };
    return { code, text: detail === undefined ? message : `${message}. ${detail}` };
  }
};

interface Case {
  /** Statements run before the function. */
  readonly before?: string;
  /** Our diagnostic code, when the engine refuses. */
  readonly code?: string;
  /** The engine's SQLSTATE and message (with its detail), when it refuses. */
  readonly refused?: readonly [string, string];
  readonly sql: string;
}

const polymorphicOne = "anyelement, anyarray, anynonarray, anyenum, anyrange, or anymultirange.";

const cases: readonly Case[] = [
  // internal: the body names a built-in function.
  { sql: "CREATE FUNCTION f(int) RETURNS int LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f() RETURNS bigint LANGUAGE internal WINDOW AS 'window_row_number'" },
  {
    code: "UndeclaredFunction",
    refused: ["42883", 'there is no built-in function named "nosuch"'],
    sql: "CREATE FUNCTION f(int) RETURNS int LANGUAGE internal AS 'nosuch'",
  },
  {
    // A name of `pg_proc` that is no C name.
    code: "UndeclaredFunction",
    refused: ["42883", 'there is no built-in function named "abs"'],
    sql: "CREATE FUNCTION f(int) RETURNS int LANGUAGE internal AS 'abs'",
  },
  // The second string is the C form's.
  {
    code: "InvalidFunctionDefinition",
    refused: ["42P13", 'only one AS item needed for language "sql"'],
    sql: "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 1', 'sym'",
  },
  {
    code: "InvalidFunctionDefinition",
    refused: ["42P13", 'only one AS item needed for language "internal"'],
    sql: "CREATE FUNCTION f(int) RETURNS int LANGUAGE internal AS 'int4abs', 'sym'",
  },
  // Pseudo-types: polymorphic results need a polymorphic input.
  {
    code: "InvalidFunctionResult",
    refused: [
      "42P13",
      `cannot determine result data type. A result of type anyelement requires at least one input of type ${polymorphicOne}`,
    ],
    sql: "CREATE FUNCTION f() RETURNS anyelement LANGUAGE sql AS 'select 1'",
  },
  {
    code: "InvalidFunctionResult",
    refused: [
      "42P13",
      `cannot determine result data type. A result of type anyarray requires at least one input of type ${polymorphicOne}`,
    ],
    sql: "CREATE FUNCTION f(int) RETURNS anyarray LANGUAGE internal AS 'int4abs'",
  },
  {
    code: "InvalidFunctionResult",
    refused: [
      "42P13",
      "cannot determine result data type. A result of type anyrange requires at least one input of type anyrange or anymultirange.",
    ],
    sql: "CREATE FUNCTION f(anyelement) RETURNS anyrange LANGUAGE internal AS 'int4abs'",
  },
  {
    code: "InvalidFunctionResult",
    refused: [
      "42P13",
      "cannot determine result data type. A result of type anycompatible requires at least one input of type anycompatible, anycompatiblearray, anycompatiblenonarray, anycompatiblerange, or anycompatiblemultirange.",
    ],
    sql: "CREATE FUNCTION f(anyelement) RETURNS anycompatible LANGUAGE internal AS 'int4abs'",
  },
  {
    code: "InvalidFunctionResult",
    refused: [
      "42P13",
      "cannot determine result data type. A result of type anycompatiblerange requires at least one input of type anycompatiblerange or anycompatiblemultirange.",
    ],
    sql: "CREATE FUNCTION f(anycompatible) RETURNS anycompatiblerange LANGUAGE internal AS 'int4abs'",
  },
  {
    code: "InvalidFunctionResult",
    refused: [
      "42P13",
      `cannot determine result data type. A result of type anyelement requires at least one input of type ${polymorphicOne}`,
    ],
    sql: "CREATE FUNCTION f(OUT a anyelement) LANGUAGE internal AS 'int4abs'",
  },
  { sql: "CREATE FUNCTION f(anyelement) RETURNS anyarray LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f(anymultirange) RETURNS anyrange LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f(anyenum) RETURNS anyelement LANGUAGE sql AS 'select $1'" },
  { sql: "CREATE FUNCTION f(VARIADIC anyarray) RETURNS int LANGUAGE sql AS 'select 1'" },
  // An internal result needs an internal input.
  {
    code: "InvalidFunctionResult",
    refused: [
      "42P13",
      'unsafe use of pseudo-type "internal". A result of type internal requires at least one input of type internal.',
    ],
    sql: "CREATE FUNCTION f(int) RETURNS internal LANGUAGE internal AS 'int4abs'",
  },
  {
    code: "InvalidFunctionResult",
    refused: [
      "42P13",
      'unsafe use of pseudo-type "internal". A result of type internal requires at least one input of type internal.',
    ],
    sql: "CREATE FUNCTION f(OUT a internal) LANGUAGE internal AS 'int4abs'",
  },
  { sql: "CREATE FUNCTION f(internal) RETURNS internal LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f(cstring) RETURNS cstring LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f(\"any\") RETURNS void LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f(record, trigger) RETURNS record LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f() RETURNS event_trigger LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f() RETURNS language_handler LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f() RETURNS fdw_handler LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f() RETURNS table_am_handler LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f() RETURNS index_am_handler LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f() RETURNS tsm_handler LANGUAGE internal AS 'int4abs'" },
  { sql: "CREATE FUNCTION f() RETURNS pg_ddl_command LANGUAGE internal AS 'int4abs'" },
  // The validators of sql and plpgsql.
  {
    code: "InvalidFunctionResult",
    refused: ["42P13", "SQL functions cannot return type cstring"],
    sql: "CREATE FUNCTION f() RETURNS cstring LANGUAGE sql AS 'select 1'",
  },
  {
    code: "InvalidFunctionArguments",
    refused: ["42P13", "SQL functions cannot have arguments of type cstring"],
    sql: "CREATE FUNCTION f(cstring) RETURNS int LANGUAGE sql AS 'select 1'",
  },
  {
    code: "InvalidFunctionArguments",
    refused: ["42P13", "SQL functions cannot have arguments of type record"],
    sql: "CREATE FUNCTION f(record) RETURNS int LANGUAGE sql AS 'select 1'",
  },
  {
    code: "IncompatibleChange",
    refused: ["0A000", "PL/pgSQL functions cannot return type cstring"],
    sql: "CREATE FUNCTION f() RETURNS cstring LANGUAGE plpgsql AS 'begin return 1; end'",
  },
  {
    code: "IncompatibleChange",
    refused: ["0A000", "PL/pgSQL functions cannot accept type cstring"],
    sql: "CREATE FUNCTION f(cstring) RETURNS int LANGUAGE plpgsql AS 'begin return 1; end'",
  },
  {
    code: "IncompatibleChange",
    refused: ["0A000", "PL/pgSQL functions cannot accept type cstring"],
    sql: "CREATE FUNCTION f(OUT a cstring, OUT b int) LANGUAGE plpgsql AS 'begin return; end'",
  },
  { sql: "CREATE FUNCTION f(record) RETURNS void LANGUAGE plpgsql AS 'begin return; end'" },
  { sql: "CREATE FUNCTION f() RETURNS event_trigger LANGUAGE plpgsql AS 'begin return; end'" },
  {
    sql: "CREATE FUNCTION f(anyelement) RETURNS anyelement LANGUAGE plpgsql AS 'begin return $1; end'",
  },
  // A shell type in the signature of a function that is not SQL.
  {
    before: "CREATE TYPE s",
    sql: "CREATE FUNCTION f(s) RETURNS s LANGUAGE internal AS 'int4abs'",
  },
];

/** `procost` of a function written with `options`, and the cost of the model. */
const costs: readonly (readonly [string, string | undefined])[] = [
  ["LANGUAGE sql AS 'select 1'", undefined],
  ["LANGUAGE sql COST 1 AS 'select 1'", "1"],
  ["LANGUAGE sql COST 100 AS 'select 1'", undefined],
  ["LANGUAGE plpgsql AS 'begin return 1; end'", undefined],
  ["LANGUAGE internal AS 'int4abs'", undefined],
  ["LANGUAGE internal COST 1 AS 'int4abs'", undefined],
  ["COST 100 LANGUAGE internal AS 'int4abs'", "100"],
  ["LANGUAGE internal COST 2.5 AS 'int4abs'", "2.5"],
];

interface LanguageCase {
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

const handler = "CREATE LANGUAGE pl2 HANDLER plpgsql_call_handler";
const routine = "CREATE FUNCTION f() RETURNS int LANGUAGE pl2 AS 'x'";
const redeclared = `DROP EXTENSION plpgsql;
  CREATE FUNCTION plpgsql_call_handler() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql';
  CREATE LANGUAGE plpgsql HANDLER plpgsql_call_handler`;

/** ADR 0073 Decisions 6.1, 6.2 and 6.5: each refusal and acceptance of a language statement. */
const languageCases: readonly LanguageCase[] = [
  // (a) The handlers of plpgsql, internal-argument inline handler included.
  {
    sql: "CREATE LANGUAGE pl2 HANDLER plpgsql_call_handler INLINE plpgsql_inline_handler VALIDATOR plpgsql_validator",
  },
  { sql: "CREATE LANGUAGE pl2 HANDLER pg_catalog.plpgsql_call_handler NO VALIDATOR" },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch() does not exist"],
    sql: "CREATE LANGUAGE pl2 HANDLER nosuch",
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch(internal) does not exist"],
    sql: "CREATE LANGUAGE pl2 HANDLER plpgsql_call_handler INLINE nosuch",
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch(oid) does not exist"],
    sql: "CREATE LANGUAGE pl2 HANDLER plpgsql_call_handler VALIDATOR nosuch",
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function plpgsql_validator(internal) does not exist"],
    sql: "CREATE LANGUAGE pl2 HANDLER plpgsql_call_handler INLINE plpgsql_validator",
  },
  {
    before: "CREATE FUNCTION h() RETURNS int LANGUAGE sql AS 'select 1'",
    code: "IncompatibleChange",
    refused: ["42809", "function h must return type language_handler"],
    sql: "CREATE LANGUAGE pl2 HANDLER h",
  },
  {
    before: "DROP EXTENSION plpgsql",
    code: "UndeclaredFunction",
    refused: ["42883", "function plpgsql_call_handler() does not exist"],
    sql: "CREATE LANGUAGE pl2 HANDLER plpgsql_call_handler",
  },
  // Names.
  {
    before: handler,
    code: "DuplicateLanguage",
    refused: ["42710", 'language "pl2" already exists'],
    sql: handler,
  },
  {
    code: "DuplicateLanguage",
    refused: ["42710", 'language "sql" already exists'],
    sql: "CREATE LANGUAGE sql HANDLER plpgsql_call_handler",
  },
  {
    code: "DuplicateLanguage",
    refused: ["42710", 'language "plpgsql" already exists'],
    sql: "CREATE LANGUAGE plpgsql HANDLER plpgsql_call_handler",
  },
  { before: handler, sql: "CREATE OR REPLACE TRUSTED LANGUAGE pl2 HANDLER plpgsql_call_handler" },
  // Without a handler, as CREATE EXTENSION.
  {
    code: "DuplicateExtension",
    refused: ["42710", 'extension "plpgsql" already exists'],
    sql: "CREATE LANGUAGE plpgsql",
  },
  { sql: "CREATE OR REPLACE LANGUAGE plpgsql" },
  { before: "DROP EXTENSION plpgsql", sql: "CREATE LANGUAGE plpgsql" },
  // ALTER and DROP.
  { before: handler, sql: "ALTER PROCEDURAL LANGUAGE pl2 RENAME TO pl3" },
  { before: handler, sql: "ALTER LANGUAGE pl2 OWNER TO CURRENT_USER" },
  {
    code: "UndeclaredLanguage",
    refused: ["42704", 'language "nosuch" does not exist'],
    sql: "ALTER LANGUAGE nosuch RENAME TO x",
  },
  {
    before: handler,
    code: "DuplicateLanguage",
    refused: ["42710", 'language "sql" already exists'],
    sql: "ALTER LANGUAGE pl2 RENAME TO sql",
  },
  {
    before: handler,
    code: "DuplicateLanguage",
    refused: ["42710", 'language "pl2" already exists'],
    sql: "ALTER LANGUAGE pl2 RENAME TO pl2",
  },
  { before: handler, sql: "DROP PROCEDURAL LANGUAGE pl2 RESTRICT" },
  { sql: "DROP LANGUAGE IF EXISTS nosuch" },
  {
    code: "UndeclaredLanguage",
    refused: ["42704", 'language "nosuch" does not exist'],
    sql: "DROP LANGUAGE nosuch",
  },
  {
    code: "DependentObject",
    refused: ["2BP01", "cannot drop language plpgsql because extension plpgsql requires it"],
    sql: "DROP LANGUAGE plpgsql",
  },
  {
    code: "DependentObject",
    refused: ["2BP01", "cannot drop language sql because it is required by the database system"],
    sql: "DROP LANGUAGE sql",
  },
  {
    code: "DependentObject",
    refused: ["2BP01", "cannot drop language c because it is required by the database system"],
    sql: "DROP LANGUAGE IF EXISTS c",
  },
  {
    before: `${handler};${routine}`,
    code: "DependentObject",
    ours: "function f() depends on language pl2",
    refused: [
      "2BP01",
      "cannot drop language pl2 because other objects depend on it. function f() depends on language pl2",
    ],
    sql: "DROP LANGUAGE pl2",
  },
  { before: `${handler};${routine}`, sql: "DROP LANGUAGE pl2 CASCADE" },
  // The language of a routine.
  {
    code: "UndeclaredLanguage",
    refused: ["42704", 'language "nosuch" does not exist'],
    sql: "CREATE FUNCTION f() RETURNS int LANGUAGE nosuch AS 'x'",
  },
  {
    code: "UndeclaredLanguage",
    refused: ["42704", 'language "SQL" does not exist'],
    sql: "CREATE FUNCTION f() RETURNS int LANGUAGE 'SQL' AS 'select 1'",
  },
  {
    code: "UndeclaredLanguage",
    refused: ["42704", 'language "SQL" does not exist'],
    sql: "CREATE FUNCTION f() RETURNS int LANGUAGE \"SQL\" AS 'select 1'",
  },
  { sql: "CREATE FUNCTION f() RETURNS int LANGUAGE SQL AS 'select 1'" },
  { before: handler, sql: routine },
  {
    before: `${handler};DROP LANGUAGE pl2`,
    code: "UndeclaredLanguage",
    refused: ["42704", 'language "pl2" does not exist'],
    sql: routine,
  },
  {
    before: `${handler};ALTER LANGUAGE pl2 RENAME TO pl3`,
    code: "UndeclaredLanguage",
    refused: ["42704", 'language "pl2" does not exist'],
    sql: routine,
  },
  // (d) plpgsql after DROP EXTENSION alone keeps its code; the engine's hint is in the message.
  {
    before: "DROP EXTENSION plpgsql",
    code: "UndeclaredExtension",
    refused: ["42704", 'language "plpgsql" does not exist'],
    sql: "CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS 'begin return 1; end'",
  },
  // (c) A declared plpgsql resolves first.
  {
    before: redeclared,
    sql: "CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$BEGIN RETURN 1; END$$",
  },
  {
    before: redeclared,
    code: "DependentObject",
    ours: "DROP LANGUAGE plpgsql",
    refused: ["2BP01", "cannot drop language plpgsql because other objects depend on it"],
    sql: "CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$BEGIN RETURN 1; END$$; DROP LANGUAGE plpgsql",
  },
  // DROP EXTENSION of the extension a routine's language belongs to.
  {
    before: "CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS 'begin return 1; end'",
    code: "DependentObject",
    ours: "function f() depends on language plpgsql",
    refused: [
      "2BP01",
      "cannot drop extension plpgsql because other objects depend on it. function f() depends on language plpgsql",
    ],
    sql: "DROP EXTENSION plpgsql",
  },
];

export const functionLanguageTests = (native: Native, server: NativeServer): void => {
  native(
    "function languages and pseudo-types: acceptance and messages match the engine",
    async () => {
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
          // The codec refuses what it can tell from the statement alone (a parse error).
          const [first] = ours.refusals;
          assert.ok(first !== undefined, `model refuses ${item.sql}`);
          assert.equal(first[0], item.code, item.sql);
          assert.ok(first[1]!.includes(item.refused[1]), `${item.sql}: ${first[1]}`);
        });
      }
    },
  );

  native("the default cost of a function follows its language", async () => {
    for (const [options, written] of costs) {
      await server.withDatabase(async (client) => {
        await client.query(`CREATE FUNCTION f(int) RETURNS int ${options}`);
        const row = (
          await client.query<{ cost: number; lang: string }>(
            "SELECT procost::float8 AS cost, lanname::text AS lang FROM pg_proc JOIN pg_language ON pg_language.oid = prolang WHERE proname = 'f'",
          )
        ).rows[0]!;
        const model = diagnosticsOf(`CREATE FUNCTION f(int) RETURNS int ${options}`).functions[0]!;
        assert.equal(model.definition["cost"], written, options);
        const expected =
          written === undefined ? (row.lang === "internal" ? 1 : 100) : Number(written);
        assert.equal(row.cost, expected, options);
      });
    }
  });

  native("the built-in names of LANGUAGE internal are the C names of pg_proc", async () => {
    const found = await server.withDatabase(async (client) =>
      (
        await client.query<{ name: string }>(
          "SELECT prosrc AS name FROM pg_proc WHERE prolang = 12 AND prosrc IN ('int4abs', 'window_row_number', 'abs')",
        )
      ).rows.map((row) => row.name),
    );
    assert.deepEqual([...new Set(found)].toSorted(), ["int4abs", "window_row_number"]);
    assert.ok(builtinInternalNames().includes("window_row_number"));
    assert.ok(!builtinInternalNames().includes("abs"));
  });

  native("the C form keeps the object file and the link symbol", async () => {
    await server.withDatabase(async (client) => {
      const sql =
        "CREATE FUNCTION f() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_call_handler'";
      assert.equal(await outcome(client, sql), undefined);
      const row = (
        await client.query<{ probin: string; prosrc: string }>(
          "SELECT probin, prosrc FROM pg_proc WHERE proname = 'f'",
        )
      ).rows[0]!;
      assert.deepEqual(row, { probin: "$libdir/plpgsql", prosrc: "plpgsql_call_handler" });
      const model = diagnosticsOf(sql).functions[0]!;
      assert.equal(model.definition["language"], "c");
      assert.equal(model.definition["body"], row.probin);
      assert.equal(model.definition["linkSymbol"], row.prosrc);
    });
  });

  native("the one-string C form stores the function name as the link symbol", async () => {
    await server.withDatabase(async (client) => {
      const sql =
        "CREATE FUNCTION plpgsql_call_handler() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql'";
      assert.equal(await outcome(client, sql), undefined);
      const row = (
        await client.query<{ proname: string; prosrc: string }>(
          "SELECT proname, prosrc FROM pg_proc WHERE proname = 'plpgsql_call_handler' AND prolang = 13",
        )
      ).rows[0]!;
      assert.equal(row.prosrc, row.proname);
      assert.equal(diagnosticsOf(sql).functions[0]!.definition["linkSymbol"], undefined);
    });
  });

  native("language statements and routine languages match the engine", async () => {
    for (const item of languageCases) {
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
        assert.ok(engine !== undefined, `engine refuses ${item.sql}`);
        assert.equal(engine.code, item.refused[0], item.sql);
        assert.ok(engine.text.startsWith(item.refused[1]), `${item.sql}: ${engine.text}`);
        const [first] = ours.refusals;
        assert.ok(first !== undefined, `model refuses ${item.sql}`);
        assert.equal(first[0], item.code, item.sql);
        assert.ok(first[1]!.includes(item.ours ?? item.refused[1]), `${item.sql}: ${first[1]}`);
      });
    }
  });
};
