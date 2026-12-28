// ALTER AGGREGATE and DROP AGGREGATE on PostgreSQL 18.7 (ADR 0061 Decisions 9.3 and 2.6, PGO-07-3):
// the lookup by signature, the refusals of a kind mismatch, and the dependencies of an aggregate on
// its support functions and state type, with and without `CASCADE`. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";
import type pg from "pg";

import { document } from "@uncutsql/codec";

import { schema, toDatabaseSchema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import { withRoles } from "../declared-roles.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const schemaDocument = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(toDatabaseSchema(Effect.runSync(schemaDocument.decode(withRoles(sql))))),
  );

/** What a statement of the script gives on the engine: nothing, or its error with its hint. */
const outcome = async (client: pg.Client, sql: string) => {
  try {
    await client.query(sql);
    return undefined;
  } catch (error) {
    const { code, hint, message } = error as { code: string; hint?: string; message: string };
    return { code, message, ...(hint === undefined ? {} : { hint }) };
  }
};

/** The functions and aggregates of `public` in the engine: what the replayed model must list. */
const catalog = async (client: pg.Client) =>
  (
    await client.query<{ name: string }>(
      "SELECT proname || '(' || pg_get_function_identity_arguments(oid) || ')' AS name FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY 1",
    )
  ).rows.map((row) => row.name);

const modelNames = (sql: string): string[] => {
  const result = replay(sql);
  assert.ok(Result.isSuccess(result), `${sql} replays`);
  return (result.success.functions ?? []).map((fn) => fn.name).toSorted();
};

const catalogNames = async (client: pg.Client) =>
  (await catalog(client)).map((name) => name.slice(0, name.indexOf("("))).toSorted();

const setup = `
CREATE FUNCTION f(a int) RETURNS int LANGUAGE sql AS 'select a';
CREATE PROCEDURE p(a int) LANGUAGE sql AS 'select 1';
CREATE FUNCTION add2(s int, a int) RETURNS int LANGUAGE sql AS 'select s + a';
CREATE FUNCTION fin(s int) RETURNS int LANGUAGE sql AS 'select s';
CREATE AGGREGATE ag(int) (SFUNC = add2, STYPE = int, FINALFUNC = fin);
CREATE AGGREGATE star(*) (SFUNC = int8inc, STYPE = int8, INITCOND = '0');
CREATE AGGREGATE oset(float8 ORDER BY anyelement) (SFUNC = ordered_set_transition, STYPE = internal, FINALFUNC = percentile_disc_final, FINALFUNC_EXTRA);
`;

interface Lookup {
  /** The model's diagnostic code, absent when the statement runs. */
  readonly code?: string;
  readonly engine?: { readonly code: string; readonly hint?: string; readonly message: string };
  readonly sql: string;
}

const dropHint = "Use DROP AGGREGATE to drop aggregate functions.";
const lookups: readonly Lookup[] = [
  {
    code: "WrongObjectKind",
    engine: { code: "42809", message: "function f(integer) is not an aggregate" },
    sql: "ALTER AGGREGATE f(int) RENAME TO g",
  },
  {
    code: "WrongObjectKind",
    engine: { code: "42809", message: "function p(integer) is not an aggregate" },
    sql: "DROP AGGREGATE p(int)",
  },
  {
    code: "WrongObjectKind",
    engine: { code: "42809", hint: dropHint, message: '"ag" is an aggregate function' },
    sql: "DROP FUNCTION ag(int)",
  },
  {
    code: "WrongObjectKind",
    engine: { code: "42809", hint: dropHint, message: '"ag" is an aggregate function' },
    sql: "DROP FUNCTION IF EXISTS ag(int)",
  },
  {
    code: "WrongObjectKind",
    engine: { code: "42809", hint: dropHint, message: '"ag" is an aggregate function' },
    sql: "DROP FUNCTION ag",
  },
  {
    code: "WrongObjectKind",
    engine: { code: "42809", message: "ag(integer) is not a procedure" },
    sql: "DROP PROCEDURE ag(int)",
  },
  {
    code: "WrongObjectKind",
    engine: { code: "42809", message: "ag(integer) is not a procedure" },
    sql: "ALTER PROCEDURE ag(int) RENAME TO g",
  },
  {
    code: "WrongObjectKind",
    engine: { code: "42809", message: '"ag" is an aggregate function' },
    sql: "ALTER FUNCTION ag(int) SECURITY DEFINER",
  },
  {
    code: "WrongObjectKind",
    engine: { code: "42809", message: '"ag" is an aggregate function' },
    sql: "ALTER ROUTINE ag SECURITY DEFINER",
  },
  {
    code: "UndeclaredFunction",
    engine: { code: "42883", message: "aggregate ag(text) does not exist" },
    sql: "DROP AGGREGATE ag(text)",
  },
  {
    code: "UndeclaredFunction",
    engine: { code: "42883", message: "aggregate ag(*) does not exist" },
    sql: "DROP AGGREGATE ag(*)",
  },
  {
    code: "UndeclaredFunction",
    engine: { code: "42883", message: "aggregate oset(anyelement) does not exist" },
    sql: "DROP AGGREGATE oset(ORDER BY anyelement)",
  },
  {
    code: "IncompatibleChange",
    engine: { code: "0A000", message: "aggregates cannot have output arguments" },
    sql: "DROP AGGREGATE ag(OUT x int)",
  },
  {
    code: "DuplicateFunction",
    engine: { code: "42723", message: 'function ag(integer) already exists in schema "public"' },
    sql: "CREATE AGGREGATE star2(int) (SFUNC = int4pl, STYPE = int); ALTER AGGREGATE star2(int) RENAME TO ag",
  },
  {
    code: "DependentObject",
    engine: {
      code: "2BP01",
      hint: "Use DROP ... CASCADE to drop the dependent objects too.",
      message: "cannot drop function add2(integer,integer) because other objects depend on it",
    },
    sql: "DROP FUNCTION add2(int, int)",
  },
  {
    code: "DependentObject",
    engine: {
      code: "2BP01",
      hint: "Use DROP ... CASCADE to drop the dependent objects too.",
      message: "cannot drop function fin(integer) because other objects depend on it",
    },
    sql: "DROP FUNCTION fin(int)",
  },
  { sql: "ALTER FUNCTION ag(int) RENAME TO g" },
  { sql: "ALTER FUNCTION ag RENAME TO g" },
  { sql: "ALTER ROUTINE ag(int) SET SCHEMA public" },
  { sql: "ALTER ROUTINE ag OWNER TO CURRENT_USER" },
  { sql: "DROP ROUTINE ag(int)" },
  { sql: "DROP ROUTINE ag" },
  { sql: "DROP AGGREGATE IF EXISTS ag(text)" },
  { sql: "DROP AGGREGATE oset(float8 ORDER BY anyelement)" },
  { sql: "DROP AGGREGATE oset(float8, anyelement)" },
  { sql: "DROP AGGREGATE ag(x int), star(*)" },
  { sql: "DROP AGGREGATE ag(int) RESTRICT" },
];

/** The state type of an aggregate is a dependency too. */
const typed = `CREATE TYPE st AS (n int);
CREATE FUNCTION tr(s st, a int) RETURNS st LANGUAGE sql AS 'select s';
CREATE AGGREGATE tg(int) (SFUNC = tr, STYPE = st);`;

export const aggregateChangeTests = (native: Native, server: NativeServer): void => {
  native("ALTER AGGREGATE and DROP AGGREGATE lookups and kind mismatches", async () => {
    for (const { code, engine, sql } of lookups) {
      await server.withDatabase(async (client: pg.Client) => {
        await client.query(setup);
        const found = await outcome(client, sql.split("; ").slice(0, -1).join("; ") || "SELECT 1");
        assert.equal(found, undefined, sql);
        const last = sql.split("; ").at(-1)!;
        assert.deepEqual(await outcome(client, last), engine, sql);
        const replayed = replay(`${setup}${sql};`);
        if (code === undefined) {
          assert.ok(Result.isSuccess(replayed), `${sql} replays`);
        } else {
          assert.ok(Result.isFailure(replayed), `${sql} is refused`);
          assert.ok(
            replayed.failure.diagnostics.some((item) => item.code === code),
            `${sql}: ${JSON.stringify(replayed.failure.diagnostics.map((item) => item.code))}`,
          );
        }
      });
    }
  });

  native("aggregates depend on their support functions and state types", async () => {
    const scripts = [
      `${setup}DROP FUNCTION add2(int, int) CASCADE`,
      `${setup}DROP FUNCTION fin(int) CASCADE`,
      `${setup}CREATE TABLE t (a int); CREATE VIEW v AS SELECT ag(a) AS x FROM t; DROP FUNCTION add2(int, int) CASCADE`,
      `${setup}CREATE TABLE t (a int); CREATE VIEW v AS SELECT ag(a) AS x FROM t; DROP AGGREGATE ag(int) CASCADE`,
      `${setup}DROP AGGREGATE ag(int), star(*)`,
      `${typed}DROP TYPE st CASCADE`,
      `${setup}ALTER AGGREGATE ag(int) RENAME TO ag2; ALTER AGGREGATE star(*) RENAME TO ag`,
    ];
    for (const script of scripts) {
      await server.withDatabase(async (client: pg.Client) => {
        await client.query(script);
        assert.deepEqual(await catalogNames(client), modelNames(`${script};`), script);
      });
    }
    await server.withDatabase(async (client: pg.Client) => {
      await client.query(typed);
      assert.equal((await outcome(client, "DROP TYPE st"))?.code, "2BP01");
      const result = replay(`${typed}DROP TYPE st;`);
      assert.ok(Result.isFailure(result));
      assert.ok(result.failure.diagnostics.some((item) => item.code === "DependentObject"));
    });
  });

  native("a renamed or moved support function stays the aggregate's", async () => {
    await server.withDatabase(async (client: pg.Client) => {
      const script = `${setup}CREATE SCHEMA s; ALTER FUNCTION add2(int, int) RENAME TO add3; ALTER FUNCTION fin(int) SET SCHEMA s`;
      await client.query(script);
      const row = (
        await client.query<{ fin: string; sfunc: string }>(
          "SELECT aggtransfn::regproc::text AS sfunc, aggfinalfn::regproc::text AS fin FROM pg_aggregate WHERE aggfnoid = 'ag(int)'::regprocedure",
        )
      ).rows[0]!;
      assert.deepEqual(row, { fin: "s.fin", sfunc: "add3" });
      const result = replay(`${script};`);
      assert.ok(Result.isSuccess(result));
      const definition = result.success.functions!.find((fn) => fn.name === "ag")!.definition;
      assert.deepEqual(definition["sfunc"], { name: "add3", schema: "public" });
      assert.deepEqual(definition["finalfunc"], { name: "fin", schema: "s" });
      assert.equal((await outcome(client, "DROP FUNCTION add3(int, int)"))?.code, "2BP01");
      assert.equal((await outcome(client, "DROP FUNCTION s.fin(int)"))?.code, "2BP01");
    });
  });
};
