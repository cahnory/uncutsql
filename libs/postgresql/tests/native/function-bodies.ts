// SQL-standard `RETURN` bodies and VARIADIC parameters (ADR 0057 Settled question 1): the refusals
// carry PostgreSQL's messages, what a body reads is a dependent that blocks a drop or goes with
// `CASCADE`, and the model writes back to the same catalog. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { catalogSnapshot } from "./catalog.ts";
import { fromModel } from "./drop-cascade.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { diagnosticsOf, refusalOf } from "./types.ts";

const setup = `CREATE TYPE c AS (a integer, b text);
  CREATE TABLE s (i integer);
  CREATE FUNCTION f(a integer, b integer DEFAULT 0) RETURNS integer LANGUAGE sql RETURN a + b;
  CREATE FUNCTION fv(VARIADIC v integer[]) RETURNS integer LANGUAGE sql RETURN cardinality(v);
  CREATE FUNCTION fc() RETURNS c LANGUAGE sql RETURN ROW(1, 'a')::c;
  CREATE FUNCTION fs() RETURNS bigint LANGUAGE sql RETURN (SELECT count(*) FROM s);
  CREATE FUNCTION fcall() RETURNS integer LANGUAGE sql RETURN f(1, 2);`;

const columnSetup = `CREATE TABLE r (a integer, b integer);
  CREATE FUNCTION fa() RETURNS integer LANGUAGE sql RETURN (SELECT max(a) FROM r);
  CREATE FUNCTION fn() RETURNS bigint LANGUAGE sql RETURN (SELECT count(*) FROM r);`;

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
    contains: "VARIADIC parameter must be the last input parameter",
    sql: "CREATE FUNCTION g(VARIADIC v integer[], b integer) RETURNS integer LANGUAGE sql RETURN 1;",
    state: "42P13",
  },
  {
    code: "IncompatibleChange",
    contains: "VARIADIC parameter must be an array",
    sql: "CREATE FUNCTION g(VARIADIC v integer) RETURNS integer LANGUAGE sql RETURN 1;",
    state: "42P13",
  },
  {
    code: "UndeclaredColumn",
    contains: 'column "b" does not exist',
    sql: "CREATE FUNCTION g(a integer) RETURNS integer LANGUAGE sql RETURN b;",
    state: "42703",
  },
  {
    code: "UndeclaredTable",
    contains: 'relation "nope" does not exist',
    replayed: 'relation "public.nope" in the body of function public.g does not exist',
    sql: "CREATE FUNCTION g() RETURNS bigint LANGUAGE sql RETURN (SELECT count(*) FROM nope);",
    state: "42P01",
  },
  {
    code: "UndeclaredFunction",
    contains: "function h() does not exist",
    replayed: "no earlier CREATE FUNCTION declares public.h",
    sql: "CREATE FUNCTION g() RETURNS integer LANGUAGE sql RETURN h();",
    state: "42883",
  },
  {
    code: "UndeclaredFunction",
    contains: "function fv() does not exist",
    replayed: "no earlier CREATE FUNCTION declares public.fv with that arity",
    sql: `${setup} CREATE FUNCTION g() RETURNS integer LANGUAGE sql RETURN fv();`,
    state: "42883",
  },
  {
    code: "DependentObject",
    contains: "cannot drop table s because other objects depend on it",
    replayed: "function public.fs depends on table public.s",
    sql: `${setup} DROP TABLE s;`,
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop function f(integer,integer) because other objects depend on it",
    replayed: "function public.fcall depends on function public.f",
    sql: `${setup} DROP FUNCTION f(integer, integer) RESTRICT;`,
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop type c because other objects depend on it",
    replayed: "function public.fc depends on type public.c",
    sql: `${setup} DROP TYPE c;`,
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop column a of table r because other objects depend on it",
    replayed: "function public.fa depends on column a",
    sql: `${columnSetup} ALTER TABLE r DROP COLUMN a;`,
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot alter type of a column used by a function or procedure",
    replayed: "function public.fa depends on column a",
    sql: `${columnSetup} ALTER TABLE r ALTER COLUMN a TYPE bigint;`,
    state: "0A000",
  },
];

const names = (snapshot: Awaited<ReturnType<typeof catalogSnapshot>>) =>
  (snapshot.functions as readonly { name: string }[]).map((item) => item.name);

export const functionBodiesTests = (native: Native, server: NativeServer): void => {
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

  for (const [drop, gone] of [
    ["DROP TABLE s CASCADE", ["fs"]],
    ["DROP TYPE c CASCADE", ["fc"]],
    ["DROP FUNCTION f(integer, integer) CASCADE", ["f", "fcall"]],
  ] as const) {
    native(
      `${drop} drops the functions whose body reads the object, as PostgreSQL does`,
      async () => {
        const remaining = await server.withDatabase(async (client) => {
          await client.query(setup);
          await client.query(drop);
          return catalogSnapshot(client);
        });
        assert.deepEqual(
          names(remaining),
          ["f", "fc", "fcall", "fs", "fv"].filter((name) => !gone.includes(name as never)),
        );
        // The replay of a cascading drop is written as the same catalog.
        if (!drop.startsWith("DROP FUNCTION")) {
          const rebuilt = await server.withDatabase(async (client) => {
            await client.query(fromModel(`${setup}\n${drop};`));
            return catalogSnapshot(client);
          });
          assert.deepEqual(rebuilt, remaining);
        }
      },
    );
  }

  for (const change of [
    "ALTER TABLE r RENAME TO q",
    "ALTER TABLE r RENAME COLUMN a TO z",
    "CREATE SCHEMA other; ALTER TABLE r SET SCHEMA other",
  ]) {
    native(`${change} carries into the bodies as PostgreSQL does`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${columnSetup} ${change};`);
        const expected = await catalogSnapshot(client);
        await server.withDatabase(async (other) => {
          await other.query(fromModel(`${columnSetup}\n${change};`));
          assert.deepEqual(await catalogSnapshot(other), expected);
        });
      }),
    );
  }

  native("the shared setup is written as the same catalog", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      const expected = await catalogSnapshot(client);
      await server.withDatabase(async (other) => {
        await other.query(fromModel(setup));
        assert.deepEqual(await catalogSnapshot(other), expected);
      });
    }),
  );
};
