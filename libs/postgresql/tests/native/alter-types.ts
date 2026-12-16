// `ALTER TYPE` and `DROP TYPE` (ADR 0057 Decisions 5.8, 5.9 and 6.1): the refusals carry
// PostgreSQL's code and message, `CASCADE` carries attribute changes to typed tables, and what the
// engine holds after a script equals what the replayed model writes. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { declarations, engine, functions, io, strip } from "./base-types.ts";
import { catalogSnapshot } from "./catalog.ts";
import { fromModel } from "./drop-cascade.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { diagnosticsOf, refusalOf } from "./types.ts";

const pair = "CREATE TYPE c AS (a integer, b text);";

/** What PostgreSQL refuses, with the code and a part of the message the replay shares. */
const refusals: readonly {
  readonly code: string;
  readonly contains: string;
  /** What the replay says instead, where its message is not PostgreSQL's. */
  readonly replayed?: string;
  readonly sql: string;
  readonly state: string;
}[] = [
  {
    code: "DuplicateColumn",
    contains: 'column "a" of relation "c" already exists',
    sql: `${pair} ALTER TYPE c ADD ATTRIBUTE a integer`,
    state: "42701",
  },
  {
    code: "DuplicateColumn",
    contains: 'column "b" of relation "c" already exists',
    sql: `${pair} ALTER TYPE c RENAME ATTRIBUTE a TO b`,
    state: "42701",
  },
  {
    code: "DuplicateColumn",
    contains: 'column "d" of relation "c" already exists',
    sql: `${pair} ALTER TYPE c ADD ATTRIBUTE d integer, ADD ATTRIBUTE d integer`,
    state: "42701",
  },
  {
    code: "UndeclaredColumn",
    contains: 'column "x" of relation "c" does not exist',
    sql: `${pair} ALTER TYPE c DROP ATTRIBUTE x`,
    state: "42703",
  },
  {
    code: "UndeclaredColumn",
    contains: 'column "x" of relation "c" does not exist',
    sql: `${pair} ALTER TYPE c ALTER ATTRIBUTE x TYPE integer`,
    state: "42703",
  },
  {
    code: "UndeclaredColumn",
    contains: 'column "x" does not exist',
    sql: `${pair} ALTER TYPE c RENAME ATTRIBUTE x TO y`,
    state: "42703",
  },
  {
    code: "UndeclaredColumn",
    contains: 'column "a" of relation "c" does not exist',
    sql: `${pair} ALTER TYPE c DROP ATTRIBUTE a, DROP ATTRIBUTE a`,
    state: "42703",
  },
  {
    code: "InvalidDataType",
    contains: "composite type c cannot be made a member of itself",
    sql: `${pair} ALTER TYPE c ADD ATTRIBUTE d c[]`,
    state: "42P16",
  },
  {
    code: "InvalidDataType",
    contains: "collations are not supported by type integer",
    sql: `${pair} ALTER TYPE c ADD ATTRIBUTE d integer COLLATE "C"`,
    state: "42804",
  },
  {
    code: "UndeclaredType",
    contains: 'type "nothing" does not exist',
    replayed: "nothing",
    sql: `${pair} ALTER TYPE c ADD ATTRIBUTE d nothing`,
    state: "42704",
  },
  {
    code: "WrongObjectKind",
    contains: 'relation "e" does not exist',
    sql: "CREATE TYPE e AS ENUM ('a'); ALTER TYPE e ADD ATTRIBUTE x integer",
    state: "42P01",
  },
  {
    code: "WrongObjectKind",
    contains: 'relation "r" does not exist',
    sql: "CREATE TYPE r AS RANGE (subtype = integer); ALTER TYPE r DROP ATTRIBUTE x",
    state: "42P01",
  },
  {
    code: "WrongObjectKind",
    contains: "c is not an enum",
    sql: `${pair} ALTER TYPE c ADD VALUE 'x'`,
    state: "42809",
  },
  {
    code: "WrongObjectKind",
    contains: "e is not a base type",
    sql: "CREATE TYPE e AS ENUM ('a'); ALTER TYPE e SET (SEND = NONE)",
    state: "42809",
  },
  {
    code: "IncompatibleChange",
    contains: "fixed-size types must have storage PLAIN",
    sql: "CREATE TYPE e AS ENUM ('a'); ALTER TYPE e SET (STORAGE = main)",
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "cannot change type's storage to PLAIN",
    sql: `${pair} ALTER TYPE c SET (STORAGE = plain)`,
    state: "42P17",
  },
  {
    code: "DependentObject",
    contains: 'cannot alter type "c" because it is the type of a typed table',
    sql: `${pair} CREATE TABLE t OF c; ALTER TYPE c ADD ATTRIBUTE d integer`,
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: 'cannot alter type "c" because it is the type of a typed table',
    sql: `${pair} CREATE TABLE t OF c; ALTER TYPE c RENAME ATTRIBUTE a TO z RESTRICT`,
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: 'cannot alter type "c" because it is the type of a typed table',
    sql: `${pair} CREATE TABLE t OF c; ALTER TYPE c ADD ATTRIBUTE d integer CASCADE, ADD ATTRIBUTE e integer`,
    state: "2BP01",
  },
  {
    code: "IncompatibleChange",
    contains: 'cannot alter type "c" because column "t.v" uses it',
    sql: `${pair} CREATE TABLE t (v c); ALTER TYPE c ALTER ATTRIBUTE a TYPE bigint CASCADE`,
    state: "0A000",
  },
  {
    code: "IncompatibleChange",
    contains: 'cannot alter type "c" because column "t.v" uses it',
    sql: `${pair} CREATE TABLE t (v c[]); ALTER TYPE c ALTER ATTRIBUTE a TYPE bigint`,
    state: "0A000",
  },
  {
    code: "UndeclaredType",
    contains: 'type "s" is only a shell',
    sql: "CREATE TYPE s; ALTER TYPE s RENAME TO s2",
    state: "42704",
  },
  {
    code: "DuplicateType",
    contains: 'relation "d" already exists',
    replayed: "the name is taken by a type",
    sql: `${pair} CREATE TYPE d AS (a integer); ALTER TYPE c RENAME TO d`,
    state: "42P07",
  },
  {
    code: "DuplicateType",
    contains: 'type "c" already exists in schema "z"',
    sql: `${pair} CREATE SCHEMA z; CREATE TYPE z.c AS (a integer); ALTER TYPE c SET SCHEMA z`,
    state: "42710",
  },
  {
    code: "UndeclaredNamespace",
    contains: 'schema "nothing" does not exist',
    replayed: "schema nothing is not declared",
    sql: `${pair} ALTER TYPE c SET SCHEMA nothing`,
    state: "3F000",
  },
  {
    code: "WrongObjectKind",
    contains: "t is a table's row type",
    replayed: "t is a table's row type",
    sql: "CREATE TABLE t (x integer); ALTER TYPE t RENAME TO u",
    state: "42809",
  },
  {
    code: "WrongObjectKind",
    contains: '"t" is not a composite type',
    sql: "CREATE TABLE t (x integer); ALTER TYPE t ADD ATTRIBUTE y integer",
    state: "42809",
  },
  {
    code: "DependentObject",
    contains: "cannot drop type t because table t requires it",
    replayed: "table t requires it",
    sql: "CREATE TABLE t (x integer); DROP TYPE t",
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop type c because other objects depend on it",
    replayed: "depends on type public.c",
    sql: `${pair} CREATE TYPE d AS (x c); DROP TYPE c`,
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop type r_multirange because type r requires it",
    replayed: "requires it",
    sql: "CREATE TYPE r AS RANGE (subtype = integer); DROP TYPE r_multirange",
    state: "2BP01",
  },
];

/** Scripts whose catalog is the same when PostgreSQL runs them and when the replayed model is written. */
const roundTrips: readonly { readonly name: string; readonly sql: string }[] = [
  {
    name: "attribute actions in one statement, with a collation",
    sql: `${pair} ALTER TYPE c ADD ATTRIBUTE d text COLLATE "C", DROP ATTRIBUTE a, ALTER ATTRIBUTE b TYPE varchar(20) COLLATE "C";`,
  },
  {
    name: "attribute changes with a type that holds the composite type",
    sql: `${pair} CREATE TYPE d AS (x c); ALTER TYPE c ALTER ATTRIBUTE a TYPE bigint;
      CREATE TABLE t (v d); ALTER TYPE c ADD ATTRIBUTE e integer; ALTER TYPE c DROP ATTRIBUTE b;`,
  },
  {
    name: "CASCADE carries add, retype, rename and drop to the typed tables",
    sql: `${pair} CREATE TABLE t OF c; CREATE TABLE u OF c;
      ALTER TYPE c ADD ATTRIBUTE d integer CASCADE; ALTER TYPE c ALTER ATTRIBUTE a TYPE bigint CASCADE;
      ALTER TYPE c RENAME ATTRIBUTE b TO z CASCADE; ALTER TYPE c DROP ATTRIBUTE d CASCADE;`,
  },
  {
    name: "a composite type renamed and moved with its users",
    sql: `${pair} CREATE SCHEMA z; CREATE TABLE t (v c, w c[]); CREATE TYPE d AS (x c);
      CREATE TABLE o OF c; ALTER TYPE c RENAME TO k; ALTER TYPE k SET SCHEMA z;`,
  },
  {
    name: "an enum renamed, moved and extended",
    sql: `CREATE SCHEMA z; CREATE TYPE e AS ENUM ('a', 'b'); CREATE TABLE t (v e DEFAULT 'a');
      ALTER TYPE e ADD VALUE IF NOT EXISTS 'a'; ALTER TYPE e ADD VALUE IF NOT EXISTS 'c' BEFORE 'b';
      ALTER TYPE e RENAME TO f; ALTER TYPE f SET SCHEMA z;`,
  },
  {
    name: "the owner, as the running role",
    sql: `${pair} ALTER TYPE c OWNER TO CURRENT_USER; CREATE TYPE s; ALTER TYPE s OWNER TO SESSION_USER;`,
  },
  {
    name: "DROP TYPE of every kind, with a list",
    sql: `${pair} CREATE TYPE e AS ENUM ('a'); CREATE TYPE s; CREATE TYPE r AS RANGE (subtype = integer);
      CREATE TYPE keep AS (a integer); DROP TYPE c, e, s, r;`,
  },
  {
    name: "DROP TYPE CASCADE drops the columns, the typed tables and the attributes of the type",
    sql: `${pair} CREATE TYPE d AS (x c, y integer); CREATE TABLE t (v c, k integer); CREATE TABLE o OF c;
      CREATE TYPE r AS RANGE (subtype = integer); CREATE TABLE q (w r_multirange, n integer);
      DROP TYPE c CASCADE; DROP TYPE r CASCADE;`,
  },
];

export const alterTypesTests = (native: Native, server: NativeServer): void => {
  for (const { code, contains, replayed, sql, state } of refusals) {
    native(`${sql} is refused with PostgreSQL's ${state}`, () =>
      server.withDatabase(async (client) => {
        const refusal = await refusalOf(client, sql);
        assert.equal(refusal.code, state);
        assert.ok(refusal.message.includes(contains), refusal.message);
        const found = await diagnosticsOf(sql);
        assert.deepEqual(
          found.map((item) => item.code),
          [code],
        );
        assert.ok(found[0]!.message.includes(replayed ?? contains), found[0]!.message);
      }),
    );
  }

  for (const { name, sql } of roundTrips) {
    native(`${name} round-trips to the same catalog`, () =>
      server.withDatabase(async (client) => {
        await client.query(sql);
        const expected = await catalogSnapshot(client);
        const written = fromModel(sql);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), expected);
        });
      }),
    );
  }

  native(
    "a renamed range type keeps its multirange type and its constructors, as PostgreSQL does",
    () =>
      server.withDatabase(async (client) => {
        const setup =
          "CREATE SCHEMA z; CREATE TYPE r AS RANGE (subtype = integer); ALTER TYPE r RENAME TO s; ALTER TYPE s SET SCHEMA z;";
        await client.query(setup);
        const names = await client.query(
          "SELECT n.nspname || '.' || t.typname AS name FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname IN ('public', 'z') AND t.typtype IN ('r', 'm') ORDER BY 1",
        );
        assert.deepEqual(
          names.rows.map((row: { name: string }) => row.name),
          ["public.r_multirange", "z.s"],
        );
        // The constructors keep their name and schema.
        await client.query("SELECT public.r(1, 2)");
        await refusalOf(client, "SELECT z.s(1, 2)");
      }),
  );

  native("ALTER TYPE … SET changes a base type as the replay says", () =>
    server.withDatabase(async (client) => {
      const change = `CREATE TYPE bt (${io}); ALTER TYPE bt SET (RECEIVE = ext.bt_recv, SEND = ext.bt_send,
        TYPMOD_IN = ext.bt_tin, STORAGE = main); ALTER TYPE bt SET (SEND = NONE, ANALYZE);`;
      const table = "CREATE TABLE t (a bt);";
      await client.query(`${engine}${change}${table}`);
      const expected = await catalogSnapshot(client);
      const written = fromModel(`${declarations}${change}${table}`);
      const [head, rest] = written.split(/^(?=CREATE TYPE public\.bt \()/m);
      assert.ok(rest !== undefined, written);
      await server.withDatabase(async (other) => {
        await other.query(`CREATE SCHEMA ext;\n${strip(head!)}\n${functions}\n${strip(rest)}`);
        assert.deepEqual(await catalogSnapshot(other), expected);
      });
    }),
  );

  for (const { code, contains, sql, state } of [
    {
      code: "UndeclaredFunction",
      contains: "function ext.bt_recv(bt) does not exist",
      sql: `CREATE TYPE bt (${io}); ALTER TYPE bt SET (SEND = ext.bt_recv)`,
      state: "42883",
    },
    {
      code: "IncompatibleChange",
      contains: 'storage "nope" not recognized',
      sql: `CREATE TYPE bt (${io}); ALTER TYPE bt SET (STORAGE = nope)`,
      state: "22023",
    },
    {
      code: "IncompatibleChange",
      contains: "fixed-size types must have storage PLAIN",
      sql: `CREATE TYPE bt (${io}, INTERNALLENGTH = 4, PASSEDBYVALUE); ALTER TYPE bt SET (STORAGE = main)`,
      state: "42P17",
    },
    {
      code: "IncompatibleChange",
      contains: "user-defined types cannot use subscripting function array_subscript_handler",
      sql: `CREATE TYPE bt (${io}); ALTER TYPE bt SET (SUBSCRIPT = array_subscript_handler)`,
      state: "42P17",
    },
  ]) {
    native(`${sql} is refused with PostgreSQL's ${state}`, () =>
      server.withDatabase(async (client) => {
        await client.query(engine);
        const refusal = await refusalOf(client, sql);
        assert.equal(refusal.code, state);
        assert.ok(refusal.message.includes(contains), refusal.message);
        const found = await diagnosticsOf(`${declarations}${sql};`);
        assert.deepEqual(
          found.map((item) => item.code),
          [code],
        );
        assert.ok(found[0]!.message.includes(contains), found[0]!.message);
      }),
    );
  }
};
