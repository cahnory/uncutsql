// Shell and composite types (ADR 0057 Decisions 5.1 to 5.4 and 5.9): the refusals carry
// PostgreSQL's messages, a composite column replays and writes back to the same catalog, and
// `DROP TYPE … CASCADE` leaves the catalog that the replayed model gives. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { catalogSnapshot } from "./catalog.ts";
import { fromModel } from "./drop-cascade.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

export const diagnosticsOf = (sql: string) =>
  Effect.runPromise(
    Effect.flip(
      Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast, "after")),
    ),
  ).then((error) => (error as SchemaDiffError).diagnostics);

const modelOf = (sql: string) =>
  Effect.runPromise(
    Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast, "after")),
  );

export const refusalOf = (client: { query: (sql: string) => Promise<unknown> }, sql: string) =>
  client.query(sql).then(
    () => assert.fail(`${sql} was accepted`),
    (error: unknown) => error as { code: string; detail?: string; message: string },
  );

/** What PostgreSQL refuses, with the code and the text of the diagnostic that the replay gives. */
const refusals: readonly {
  readonly code: string;
  /** What the message of the replay contains: PostgreSQL's message, or a part of it. */
  readonly contains: string;
  /** What the replay says instead, where its message is not PostgreSQL's. */
  readonly replayed?: string;
  readonly sql: string;
  /** The SQLSTATE of PostgreSQL. */
  readonly state: string;
}[] = [
  {
    code: "DuplicateType",
    contains: 'type "c" already exists',
    sql: "CREATE TYPE c AS (a integer); CREATE TYPE c AS (b integer);",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "c" already exists',
    sql: "CREATE TYPE c; CREATE TYPE c;",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "c" already exists',
    sql: "CREATE TYPE c AS ENUM ('a'); CREATE TYPE c AS (a integer);",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "c" already exists',
    sql: "CREATE TABLE c (a integer); CREATE TYPE c AS (a integer);",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "c" already exists',
    sql: "CREATE TABLE c (a integer); CREATE TYPE c;",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'relation "c" already exists',
    sql: "CREATE TYPE c AS (a integer); CREATE TABLE c (a integer);",
    state: "42P07",
  },
  {
    code: "DuplicateType",
    contains: 'relation "c" already exists',
    sql: "CREATE TYPE c AS (a integer); CREATE SEQUENCE c;",
    state: "42P07",
  },
  {
    code: "DuplicateColumn",
    contains: 'column "a" specified more than once',
    sql: "CREATE TYPE c AS (a integer, a text);",
    state: "42701",
  },
  {
    code: "UndeclaredType",
    contains: 'type "nothing" does not exist',
    replayed: "Type public.nothing is not declared",
    sql: "CREATE TYPE c AS (a nothing);",
    state: "42704",
  },
  {
    code: "UndeclaredType",
    contains: 'type "c" does not exist',
    replayed: "Type public.c is declared later",
    sql: "CREATE TYPE c AS (a c);",
    state: "42704",
  },
  {
    code: "UndeclaredType",
    contains: 'type "s" is only a shell',
    sql: "CREATE TYPE s; CREATE TABLE t (a s);",
    state: "42704",
  },
  {
    code: "UndeclaredType",
    contains: 'type "s" is only a shell',
    sql: "CREATE TYPE s; CREATE TYPE c AS (a s);",
    state: "42704",
  },
  {
    code: "UndeclaredType",
    contains: 'type "s[]" does not exist',
    sql: "CREATE TYPE s; CREATE TABLE t (a s[]);",
    state: "42704",
  },
  {
    code: "WrongObjectKind",
    contains: "c is not an enum",
    sql: "CREATE TYPE c AS (a integer); ALTER TYPE c ADD VALUE 'x';",
    state: "42809",
  },
];

/** A `DROP TYPE` that PostgreSQL refuses for a dependent, and the object the replay names. */
const dependents: readonly { readonly names: string; readonly sql: string }[] = [
  { names: "column x of table public.t", sql: "CREATE TABLE t (x c)" },
  { names: "column x of table public.t", sql: "CREATE TABLE t (x c[])" },
  { names: "column b of composite type public.d", sql: "CREATE TYPE d AS (b c)" },
  {
    names: "function public.f",
    sql: "CREATE FUNCTION f(x c) RETURNS integer LANGUAGE sql AS 'select 1'",
  },
  {
    names: "function public.f",
    sql: "CREATE FUNCTION f() RETURNS c LANGUAGE sql AS 'select null::c'",
  },
];

/** `DROP TYPE … CASCADE` with what the model drops with the type. */
const cascades: readonly { readonly name: string; readonly setup: string }[] = [
  {
    name: "columns of the type, with the views that read them",
    setup: `CREATE TYPE c AS (a integer);
      CREATE TABLE t (x c, y integer, z c[]); CREATE VIEW v AS SELECT x, y FROM t;
      CREATE VIEW w AS SELECT y FROM t;`,
  },
  {
    name: "functions that name the type",
    setup: `CREATE TYPE c AS (a integer);
      CREATE FUNCTION f(c) RETURNS integer LANGUAGE sql AS 'select 1';
      CREATE FUNCTION g() RETURNS c LANGUAGE sql AS 'select null::c';
      CREATE FUNCTION h(integer) RETURNS integer LANGUAGE sql AS 'select 1';`,
  },
  {
    name: "attributes of other composite types",
    setup: `CREATE TYPE c AS (a integer);
      CREATE TYPE d AS (b c, e integer, f c[]); CREATE TYPE k AS (z c);`,
  },
  {
    name: "columns that other tables inherit",
    setup: `CREATE TYPE c AS (a integer);
      CREATE TABLE t (x c, y integer); CREATE TABLE u (z integer) INHERITS (t);`,
  },
];

export const typesTests = (native: Native, server: NativeServer): void => {
  for (const { code, contains, replayed, sql, state } of refusals) {
    native(`${sql} is refused with PostgreSQL's ${state}`, () =>
      server.withDatabase(async (client) => {
        const refusal = await refusalOf(client, sql);
        assert.equal(refusal.code, state);
        assert.match(refusal.message, new RegExp(contains.replace(/[[\]]/g, "\\$&")));
        const found = await diagnosticsOf(sql);
        assert.deepEqual(
          found.map((item) => item.code),
          [code],
        );
        assert.ok(found[0]!.message.includes(replayed ?? contains), found[0]!.message);
      }),
    );
  }

  native("a shell type is completed by the table that comes after it, as PostgreSQL does", () =>
    server.withDatabase(async (client) => {
      const sql = "CREATE TYPE s; CREATE TABLE s (a integer);";
      await client.query(sql);
      const remaining = await catalogSnapshot(client);
      assert.deepEqual(remaining.types, []);
      assert.equal((await modelOf(sql)).types, undefined);
      // A sequence has no row type, so a shell type of its name stays.
      await server.withDatabase(async (other) => {
        await other.query("CREATE TYPE q; CREATE SEQUENCE q;");
        assert.equal((await catalogSnapshot(other)).types.length, 1);
      });
    }),
  );

  for (const sql of [
    "CREATE TYPE s; CREATE TYPE s AS (a integer);",
    "CREATE TYPE s; CREATE TYPE s AS ENUM ('x');",
  ]) {
    native(`${sql} completes the shell type, as PostgreSQL does`, () =>
      server.withDatabase(async (client) => {
        await client.query(sql);
        const expected = await catalogSnapshot(client);
        await server.withDatabase(async (other) => {
          await other.query(fromModel(sql));
          assert.deepEqual(await catalogSnapshot(other), expected);
        });
      }),
    );
  }

  native("a composite column and the types round-trip to the same catalog", () =>
    server.withDatabase(async (client) => {
      const sql = `CREATE SCHEMA app;
        CREATE TYPE pair AS (a integer, b text COLLATE "C");
        CREATE TYPE app.wide AS (p pair, q pair[], n numeric(10, 2), e integer[]);
        CREATE TYPE empty AS ();
        CREATE TYPE pending;
        COMMENT ON TYPE pair IS 'a pair';
        CREATE TABLE t (id integer PRIMARY KEY, p pair, w app.wide[], z empty);`;
      await client.query(sql);
      const expected = await catalogSnapshot(client);
      assert.equal(expected.types.length, 4);
      const written = fromModel(sql);
      await server.withDatabase(async (other) => {
        await other.query(written);
        assert.deepEqual(await catalogSnapshot(other), expected);
      });
    }),
  );

  for (const { names, sql } of dependents) {
    native(`DROP TYPE of a type that ${sql} uses is refused by both`, () =>
      server.withDatabase(async (client) => {
        const setup = `CREATE TYPE c AS (a integer); ${sql};`;
        await client.query(setup);
        assert.equal((await refusalOf(client, "DROP TYPE c")).code, "2BP01");
        const found = await diagnosticsOf(`${setup} DROP TYPE c;`);
        assert.deepEqual(
          found.map((item) => item.code),
          ["DependentObject"],
        );
        assert.ok(found[0]!.message.includes(names), found[0]!.message);
      }),
    );
  }

  for (const { name, setup } of cascades) {
    native(`DROP TYPE … CASCADE drops ${name}: the remaining catalog is PostgreSQL's`, async () => {
      const drop = "DROP TYPE c CASCADE";
      const remaining = await server.withDatabase(async (client) => {
        await client.query(setup);
        await client.query(drop);
        return catalogSnapshot(client);
      });
      const rebuilt = await server.withDatabase(async (client) => {
        await client.query(fromModel(`${setup}\n${drop};`));
        return catalogSnapshot(client);
      });
      assert.deepEqual(rebuilt, remaining);
    });
  }

  native("DROP TYPE lists and IF EXISTS skip and drop as PostgreSQL does", () =>
    server.withDatabase(async (client) => {
      const setup = `CREATE TYPE a AS (x integer); CREATE TYPE b AS (y a); CREATE TYPE s;
        CREATE TYPE e AS ENUM ('x');`;
      const drop = "DROP TYPE IF EXISTS nothing, b, a, s, s, e";
      await client.query(setup);
      await client.query(drop);
      const remaining = await catalogSnapshot(client);
      assert.deepEqual(remaining.types, []);
      assert.deepEqual(remaining.enums, []);
      assert.deepEqual(
        await diagnosticsOf(`${setup} ${drop}; DROP TYPE a;`).then((found) =>
          found.map((item) => item.code),
        ),
        ["UndeclaredType"],
      );
      assert.equal((await refusalOf(client, "DROP TYPE nothing")).code, "42704");
      // A list is dropped whole or not at all.
      await client.query(setup);
      assert.equal((await refusalOf(client, "DROP TYPE a, s")).code, "2BP01");
      assert.equal((await catalogSnapshot(client)).types.length, 3);
    }),
  );
};
