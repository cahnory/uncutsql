// Typed tables (ADR 0057 Decision 5.8): the refusals carry PostgreSQL's messages, a typed table and
// its `ALTER TABLE … OF | NOT OF` write back to the same catalog, and `DROP TYPE` treats the typed
// tables as dependents. Registered by `native.test.ts`.
import assert from "node:assert/strict";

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
    code: "IncompatibleChange",
    contains: 'table has extra column "c"',
    sql: `${pair} CREATE TABLE t (a integer, b text, c integer); ALTER TABLE t OF c;`,
    state: "42804",
  },
  {
    code: "IncompatibleChange",
    contains: 'table is missing column "b"',
    sql: `${pair} CREATE TABLE t (a integer); ALTER TABLE t OF c;`,
    state: "42804",
  },
  {
    code: "IncompatibleChange",
    contains: 'table has column "x" where type requires "b"',
    sql: `${pair} CREATE TABLE t (a integer, x text); ALTER TABLE t OF c;`,
    state: "42804",
  },
  {
    code: "IncompatibleChange",
    contains: 'table "t" has different type for column "b"',
    sql: `${pair} CREATE TABLE t (a integer, b integer); ALTER TABLE t OF c;`,
    state: "42804",
  },
  {
    code: "IncompatibleChange",
    contains: 'table "t" has different type for column "b"',
    sql: `${pair} CREATE TABLE t (a integer, b text COLLATE "C"); ALTER TABLE t OF c;`,
    state: "42804",
  },
  {
    code: "IncompatibleChange",
    contains: "typed tables cannot inherit",
    sql: `${pair} CREATE TABLE p (a integer); CREATE TABLE t (a integer, b text) INHERITS (p); ALTER TABLE t OF c;`,
    state: "42809",
  },
  {
    code: "WrongObjectKind",
    contains: '"t" is not a typed table',
    sql: "CREATE TABLE t (a integer); ALTER TABLE t NOT OF;",
    state: "42809",
  },
  {
    code: "UndeclaredType",
    contains: 'type "nothing" does not exist',
    sql: "CREATE TABLE t OF nothing;",
    state: "42704",
  },
  {
    code: "UndeclaredType",
    contains: 'type "s" is only a shell',
    sql: "CREATE TYPE s; CREATE TABLE t OF s;",
    state: "42704",
  },
  {
    code: "WrongObjectKind",
    contains: "type e is not a composite type",
    sql: "CREATE TYPE e AS ENUM ('a'); CREATE TABLE t OF e;",
    state: "42809",
  },
  {
    code: "WrongObjectKind",
    contains: "type r is the row type of another table",
    sql: "CREATE TABLE r (a integer); CREATE TABLE t OF r;",
    state: "42809",
  },
  {
    code: "UndeclaredColumn",
    contains: 'column "x" does not exist',
    sql: `${pair} CREATE TABLE t OF c (x WITH OPTIONS NOT NULL);`,
    state: "42703",
  },
  {
    code: "DuplicateColumn",
    contains: 'column "a" specified more than once',
    sql: `${pair} CREATE TABLE t OF c (a WITH OPTIONS, a WITH OPTIONS);`,
    state: "42701",
  },
  {
    code: "WrongObjectKind",
    contains: "cannot add column to typed table",
    sql: `${pair} CREATE TABLE t OF c; ALTER TABLE t ADD COLUMN x integer;`,
    state: "42809",
  },
  {
    code: "WrongObjectKind",
    contains: "cannot drop column from typed table",
    sql: `${pair} CREATE TABLE t OF c; ALTER TABLE t DROP COLUMN a;`,
    state: "42809",
  },
  {
    code: "WrongObjectKind",
    contains: "cannot alter column type of typed table",
    sql: `${pair} CREATE TABLE t OF c; ALTER TABLE t ALTER COLUMN a TYPE bigint;`,
    state: "42809",
  },
  {
    code: "WrongObjectKind",
    contains: "cannot rename column of typed table",
    sql: `${pair} CREATE TABLE t OF c; ALTER TABLE t RENAME COLUMN a TO z;`,
    state: "42809",
  },
  {
    code: "WrongObjectKind",
    contains: "cannot change inheritance of typed table",
    sql: `${pair} CREATE TABLE t OF c; CREATE TABLE p (a integer, b text); ALTER TABLE t INHERIT p;`,
    state: "42809",
  },
  {
    code: "DependentObject",
    contains: "cannot drop type c because other objects depend on it",
    replayed: "table public.t depends on type public.c",
    sql: `${pair} CREATE TABLE t OF c; DROP TYPE c;`,
    state: "2BP01",
  },
];

/** Scripts whose catalog is the same when PostgreSQL runs them and when the replayed model is written. */
const roundTrips: readonly { readonly name: string; readonly sql: string }[] = [
  {
    name: "a typed table with column options, a table constraint and trailing clauses",
    sql: `${pair} CREATE TABLE t OF c (a WITH OPTIONS PRIMARY KEY, b WITH OPTIONS DEFAULT 'x' NOT NULL,
      CONSTRAINT k CHECK (a > 0)) WITH (fillfactor = 70);`,
  },
  {
    name: "a typed table with a composite and an enum attribute, partitioned",
    sql: `CREATE TYPE k AS ENUM ('x', 'y'); CREATE TYPE inner_t AS (z integer);
      CREATE TYPE c AS (a integer, e k, i inner_t, n numeric(10, 2)[]);
      CREATE TABLE t OF c PARTITION BY RANGE (a);`,
  },
  {
    name: "ALTER TABLE … OF on a table that matches the type, then NOT OF",
    sql: `${pair} CREATE TABLE t (a integer, b text); CREATE TABLE u (a integer DEFAULT 1, b text);
      ALTER TABLE t OF c; ALTER TABLE u OF c; ALTER TABLE u NOT OF;`,
  },
  {
    name: "a typed table with a collated attribute",
    sql: `CREATE TYPE c AS (a text COLLATE "C"); CREATE TABLE t OF c;
      CREATE TABLE u (a text COLLATE "C"); ALTER TABLE u OF c;`,
  },
];

export const typedTablesTests = (native: Native, server: NativeServer): void => {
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

  native("DROP TYPE … CASCADE drops the typed tables of the type, as PostgreSQL does", async () => {
    const setup = `${pair} CREATE TABLE t OF c (a WITH OPTIONS NOT NULL); CREATE TABLE u OF c;
      CREATE TABLE keep (x integer); CREATE VIEW v AS SELECT a FROM t;`;
    const drop = "DROP TYPE c CASCADE";
    const remaining = await server.withDatabase(async (client) => {
      await client.query(setup);
      await client.query(drop);
      return catalogSnapshot(client);
    });
    assert.deepEqual(
      (remaining.tables as readonly { name: string }[]).map((item) => item.name),
      ["keep"],
    );
    const rebuilt = await server.withDatabase(async (client) => {
      await client.query(fromModel(`${setup}\n${drop};`));
      return catalogSnapshot(client);
    });
    assert.deepEqual(rebuilt, remaining);
  });

  native("a typed table records its type in the catalog snapshot", () =>
    server.withDatabase(async (client) => {
      await client.query(`${pair} CREATE TABLE t OF c; CREATE TABLE p (a integer);`);
      const { typedTables } = await catalogSnapshot(client);
      assert.deepEqual(typedTables, [{ name: "t", schema: "public", type: "c" }]);
    }),
  );
};
