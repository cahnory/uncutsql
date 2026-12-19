// Routines in the driver (ADR 0061 Decision 7, PGO-06-8): `inspectDatabase` reads procedures and
// every new routine property as replay records them, the fingerprint covers them, a migration runs
// every new form, and `extract` writes the routines back. The environment variables of
// `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, diffStructures } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { setUpTransaction } from "../src/connection.ts";
import { applyMigrations, extract, inspectDatabase } from "../src/index.ts";
import { listUserNamespaces } from "../src/inspect.ts";
import { applyExtracted } from "./first-migration.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const inspectedModel = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const read = await inspectDatabase(client, scope).pipe(Effect.runPromise);
  await client.query("COMMIT");
  return read;
};

const replayedModel = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const source = (id: number, ...statements: readonly string[]): MigrationSource =>
  migrationSource({
    down: { reason: "Fixture has no rollback SQL." },
    id,
    up: ["BEGIN", ...statements, "COMMIT"].map((statement) => `${statement};\n`).join(""),
  });

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(
          new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
        )
      : Effect.void,
  );

const cases: readonly (readonly [name: string, sql: string])[] = [
  [
    "a procedure with OUT and defaults",
    `CREATE TABLE log (n integer);
     CREATE PROCEDURE add_log(IN v integer DEFAULT 1, INOUT total integer DEFAULT 0) LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$ INSERT INTO log VALUES (v); SELECT total + v $$`,
  ],
  [
    "a window function",
    `CREATE FUNCTION w(integer) RETURNS integer LANGUAGE internal WINDOW AS 'window_row_number'`,
  ],
  [
    "a LEAKPROOF function",
    `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql IMMUTABLE LEAKPROOF AS $$ SELECT $1 $$`,
  ],
  [
    "a SUPPORT function",
    `CREATE FUNCTION gs_support(internal) RETURNS internal LANGUAGE internal AS 'generate_series_int4_support';
     CREATE FUNCTION gs(integer, integer) RETURNS SETOF integer LANGUAGE internal IMMUTABLE STRICT SUPPORT gs_support ROWS 1000 AS 'generate_series_int4'`,
  ],
  [
    "SET of any parameter",
    `CREATE FUNCTION f() RETURNS integer LANGUAGE sql SET search_path = public, pg_temp SET work_mem = '1MB' SET statement_timeout = 5 SET DateStyle = 'ISO, DMY' AS $$ SELECT 1 $$`,
  ],
  [
    "LANGUAGE internal with a non-default cost",
    `CREATE FUNCTION my_abs(integer) RETURNS integer LANGUAGE internal IMMUTABLE STRICT COST 2 AS 'int4abs'`,
  ],
  [
    "LANGUAGE internal with the default cost",
    `CREATE FUNCTION my_abs(integer) RETURNS integer LANGUAGE internal IMMUTABLE STRICT COST 1 AS 'int4abs'`,
  ],
  [
    "a RETURN body",
    `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql IMMUTABLE RETURN $1 * 2`,
  ],
  [
    "BEGIN ATOMIC bodies",
    `CREATE TABLE item (id integer PRIMARY KEY, price integer);
     CREATE TABLE sale (id integer, item_id integer REFERENCES item);
     CREATE FUNCTION total() RETURNS bigint LANGUAGE sql BEGIN ATOMIC SELECT coalesce(sum(price), 0) FROM item JOIN sale ON sale.item_id = item.id; END;
     CREATE PROCEDURE sell(i integer) LANGUAGE sql BEGIN ATOMIC INSERT INTO sale (item_id) VALUES (i); DELETE FROM sale WHERE id IS NULL; END`,
  ],
  [
    "VARIADIC arguments",
    `CREATE FUNCTION add_up(VARIADIC nums integer[]) RETURNS integer LANGUAGE sql RETURN cardinality(nums)`,
  ],
  [
    "a routine altered in place",
    `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql AS $$ SELECT $1 $$;
     CREATE PROCEDURE p(integer) LANGUAGE sql AS $$ SELECT $1 $$;
     ALTER FUNCTION f(integer) STABLE LEAKPROOF SET work_mem = '2MB' COST 7;
     ALTER ROUTINE p(integer) SECURITY DEFINER SET search_path = public`,
  ],
  [
    "a C function linking its own name, one string",
    `CREATE FUNCTION plpgsql_call_handler() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql'`,
  ],
  [
    "a C function with an explicit link equal to its name",
    `CREATE FUNCTION plpgsql_call_handler() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_call_handler'`,
  ],
  [
    "a C function renamed",
    `CREATE FUNCTION plpgsql_call_handler() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql';
     ALTER FUNCTION public.plpgsql_call_handler() RENAME TO other_handler`,
  ],
  [
    "a routine owned by another role",
    `CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$; ALTER FUNCTION f() OWNER TO pg_monitor`,
  ],
];

for (const [name, sql] of cases) {
  native(`inspect reads like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await Effect.runPromise(canonicalDatabaseSchema(await replayedModel(sql)));
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
    }),
  );
}

native("the fingerprint covers every routine property", () =>
  server.withDatabase(async (client) => {
    const fingerprintOf = async () => {
      await client.query("BEGIN; SET LOCAL search_path = public");
      const scope = await Effect.runPromise(listUserNamespaces(client));
      const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
      await client.query("COMMIT");
      return JSON.stringify(fingerprint);
    };
    await client.query(`
      CREATE FUNCTION gs_support(internal) RETURNS internal LANGUAGE internal
        AS 'generate_series_int4_support';
      CREATE FUNCTION f(integer, integer) RETURNS SETOF integer LANGUAGE internal
        AS 'generate_series_int4'`);
    const seen = new Set([await fingerprintOf()]);
    for (const statement of [
      "ALTER FUNCTION f(integer, integer) SUPPORT gs_support",
      "ALTER FUNCTION f(integer, integer) SET work_mem = '1MB'",
      "ALTER FUNCTION f(integer, integer) LEAKPROOF",
      "ALTER FUNCTION f(integer, integer) OWNER TO pg_monitor",
      "CREATE PROCEDURE p() LANGUAGE sql BEGIN ATOMIC SELECT 1; END",
      "CREATE OR REPLACE PROCEDURE p() LANGUAGE sql BEGIN ATOMIC SELECT 2; END",
    ]) {
      await client.query(statement);
      seen.add(await fingerprintOf());
    }
    assert.equal(seen.size, 7);
  }),
);

native("apply runs every routine form of PGO-06, with BEGIN ATOMIC bodies", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const statements = [
      "CREATE TABLE log (n integer)",
      "CREATE PROCEDURE add_log(v integer) LANGUAGE sql BEGIN ATOMIC INSERT INTO log VALUES (v); SELECT v; END",
      "CREATE OR REPLACE PROCEDURE clear_log() LANGUAGE sql BEGIN ATOMIC DELETE FROM log; END",
      "CREATE FUNCTION w(integer) RETURNS integer LANGUAGE internal WINDOW AS 'window_row_number'",
      "CREATE FUNCTION g(integer) RETURNS integer LANGUAGE sql IMMUTABLE LEAKPROOF PARALLEL SAFE SET search_path = public AS $$ SELECT $1 $$",
      "CREATE FUNCTION h(integer) RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN $1 > 0 THEN $1 ELSE 0 END; END",
      "CREATE FUNCTION my_abs(integer) RETURNS integer LANGUAGE internal STRICT AS 'int4abs'",
      "ALTER FUNCTION g(integer) VOLATILE RESET ALL",
      "ALTER PROCEDURE add_log(integer) SECURITY DEFINER",
      "ALTER ROUTINE clear_log() RENAME TO reset_log",
      "ALTER ROUTINE my_abs(integer) SET work_mem = '1MB'",
      "DROP FUNCTION IF EXISTS h(integer), missing(integer)",
      "DROP PROCEDURE reset_log",
      "DROP ROUTINE add_log(integer)",
    ];
    const model = await replayedModel(statements.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
    const { rows } = await client.query(
      "SELECT proname, prokind::text AS kind FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY 1",
    );
    assert.deepEqual(rows, [
      { kind: "f", proname: "g" },
      { kind: "f", proname: "my_abs" },
      { kind: "w", proname: "w" },
    ]);
  }),
);

native("apply accepts SET FROM CURRENT as desired, on create and alter", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const statements = [
      "CREATE FUNCTION f() RETURNS integer LANGUAGE sql SET work_mem FROM CURRENT AS $$ SELECT 1 $$",
      "ALTER FUNCTION f() SET statement_timeout FROM CURRENT",
    ];
    const model = await replayedModel(statements.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
    const { rows } = await client.query(
      "SELECT proconfig FROM pg_proc WHERE proname = 'f' AND pronamespace = 'public'::regnamespace",
    );
    assert.equal(rows.length, 1);
    assert.deepEqual([...rows[0].proconfig].map((entry: string) => entry.split("=")[0]).sort(), [
      "statement_timeout",
      "work_mem",
    ]);
  }),
);

native("apply still refuses CALL, DO and EXECUTE", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    for (const statement of ["CALL p()", "DO $$ BEGIN NULL; END $$", "EXECUTE p"]) {
      await assert.rejects(
        Effect.runPromise(
          applyMigrations(
            url,
            [source(1, "CREATE PROCEDURE p() LANGUAGE sql AS $$ SELECT 1 $$", statement)],
            await replayedModel("SELECT 1;"),
            verify,
          ),
        ),
        /statement 3 is not allowed in a migration/,
        statement,
      );
    }
  }),
);

const extracted: readonly (readonly [name: string, sql: string, written: RegExp])[] = [
  [
    "a RETURN body",
    `CREATE FUNCTION helper(integer) RETURNS integer LANGUAGE sql IMMUTABLE RETURN $1 * 2`,
    /RETURN/,
  ],
  [
    "a BEGIN ATOMIC function",
    `CREATE TABLE item (id integer PRIMARY KEY, price integer);
     CREATE FUNCTION total() RETURNS bigint LANGUAGE sql
       BEGIN ATOMIC SELECT coalesce(sum(price), 0) FROM item; END`,
    /BEGIN ATOMIC/,
  ],
  [
    "a procedure with a BEGIN ATOMIC body, defaults and options",
    `CREATE TABLE item (id integer PRIMARY KEY, price integer);
     CREATE PROCEDURE sell(i integer, INOUT n integer DEFAULT 0) LANGUAGE sql SECURITY DEFINER
       SET work_mem = '1MB' BEGIN ATOMIC INSERT INTO item (id) VALUES (i); SELECT n; END`,
    /CREATE PROCEDURE/,
  ],
  [
    "SUPPORT, LEAKPROOF, PARALLEL and COST of an internal function",
    `CREATE FUNCTION gs_support(internal) RETURNS internal LANGUAGE internal
       AS 'generate_series_int4_support';
     CREATE FUNCTION gs(integer, integer) RETURNS SETOF integer LANGUAGE internal IMMUTABLE STRICT
       SUPPORT gs_support LEAKPROOF PARALLEL SAFE COST 2 AS 'generate_series_int4'`,
    /SUPPORT/,
  ],
  [
    "a window function",
    `CREATE FUNCTION w(integer) RETURNS integer LANGUAGE internal WINDOW AS 'window_row_number'`,
    /WINDOW/,
  ],
];

for (const [name, sql, written] of extracted) {
  native(`extract writes back ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const url = (await server.cluster()).url(client.database!);
      const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
      assert.deepEqual(result.omitted, []);
      assert.match(result.parts.map((part) => part.sql).join("\n"), written);
      await server.withDatabase(async (empty) => {
        await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
      });
    }),
  );
}
