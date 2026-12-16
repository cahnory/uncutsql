// Domains (ADR 0057 Decision 7) against PostgreSQL 18.7: what it refuses and with which message,
// the constraint names it derives, and the catalog of a schema that uses every form. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { dialect } from "../../src/index.ts";
import { catalogSnapshot } from "./catalog.ts";
import { fromModel } from "./drop-cascade.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { diagnosticsOf, refusalOf } from "./types.ts";

/** What PostgreSQL refuses, with the code and the text of the diagnostic that the replay gives. */
const refusals: readonly {
  readonly code: string;
  /** What PostgreSQL's message contains. */
  readonly contains: string;
  /** What the message of the replay contains instead, where it is not PostgreSQL's. */
  readonly replayed?: string;
  readonly sql: string;
  /** The SQLSTATE of PostgreSQL. */
  readonly state: string;
}[] = [
  {
    code: "IncompatibleChange",
    contains: "conflicting NULL/NOT NULL constraints",
    sql: "CREATE DOMAIN d AS integer NULL NOT NULL;",
    state: "42601",
  },
  {
    code: "IncompatibleChange",
    contains: "conflicting NULL/NOT NULL constraints",
    sql: "CREATE DOMAIN d AS integer CONSTRAINT x NOT NULL NULL;",
    state: "42601",
  },
  {
    code: "IncompatibleChange",
    contains: "redundant NOT NULL constraint definition",
    sql: "CREATE DOMAIN d AS integer NOT NULL NOT NULL;",
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "multiple default expressions",
    sql: "CREATE DOMAIN d AS integer DEFAULT 1 DEFAULT 2;",
    state: "42601",
  },
  {
    code: "IncompatibleChange",
    contains: "multiple COLLATE clauses not allowed",
    sql: 'CREATE DOMAIN d AS text COLLATE "C" COLLATE "C";',
    state: "42601",
  },
  {
    code: "IncompatibleChange",
    contains: "cannot use column reference in DEFAULT expression",
    sql: "CREATE DOMAIN d AS integer DEFAULT VALUE;",
    state: "0A000",
  },
  {
    code: "IncompatibleChange",
    contains: "cannot use column reference in DEFAULT expression",
    sql: "CREATE DOMAIN d AS integer; ALTER DOMAIN d SET DEFAULT VALUE;",
    state: "0A000",
  },
  {
    code: "IncompatibleChange",
    contains: 'column "other" does not exist',
    sql: "CREATE DOMAIN d AS integer CHECK (other > 0);",
    state: "42703",
  },
  {
    code: "IncompatibleChange",
    contains: 'missing FROM-clause entry for table "t"',
    sql: "CREATE DOMAIN d AS integer CHECK (t.value > 0);",
    state: "42P01",
  },
  {
    code: "DuplicateConstraintName",
    contains: 'constraint "a" for domain "d" already exists',
    sql: "CREATE DOMAIN d AS integer CONSTRAINT a CHECK (VALUE > 0) CONSTRAINT a CHECK (VALUE < 5);",
    state: "42710",
  },
  {
    code: "DuplicateConstraintName",
    contains: 'constraint "d_check" for domain "d" already exists',
    sql: "CREATE DOMAIN d AS integer CHECK (VALUE > 0); ALTER DOMAIN d ADD CONSTRAINT d_check CHECK (VALUE > 1);",
    state: "42710",
  },
  {
    code: "DuplicateConstraintName",
    contains: 'constraint "d_not_null" for domain "d" already exists',
    sql: "CREATE DOMAIN d AS integer NOT NULL; ALTER DOMAIN d ADD CONSTRAINT d_not_null CHECK (VALUE > 0);",
    state: "42710",
  },
  {
    code: "DuplicateConstraintName",
    contains: 'constraint "z" for domain d already exists',
    sql: "CREATE DOMAIN d AS integer CHECK (VALUE > 0) CONSTRAINT z CHECK (VALUE > 1); ALTER DOMAIN d RENAME CONSTRAINT d_check TO z;",
    state: "42710",
  },
  {
    code: "UndeclaredConstraint",
    contains: 'constraint "nope" of domain "d" does not exist',
    sql: "CREATE DOMAIN d AS integer; ALTER DOMAIN d DROP CONSTRAINT nope;",
    state: "42704",
  },
  {
    code: "UndeclaredConstraint",
    contains: 'constraint "nope" of domain "d" does not exist',
    sql: "CREATE DOMAIN d AS integer; ALTER DOMAIN d VALIDATE CONSTRAINT nope;",
    state: "42704",
  },
  {
    code: "UndeclaredConstraint",
    contains: 'constraint "nope" for domain d does not exist',
    sql: "CREATE DOMAIN d AS integer; ALTER DOMAIN d RENAME CONSTRAINT nope TO x;",
    state: "42704",
  },
  {
    code: "WrongObjectKind",
    contains: 'constraint "d_not_null" of domain "d" is not a check constraint',
    sql: "CREATE DOMAIN d AS integer NOT NULL; ALTER DOMAIN d VALIDATE CONSTRAINT d_not_null;",
    state: "42809",
  },
  {
    code: "DuplicateType",
    contains: 'type "d" already exists',
    sql: "CREATE DOMAIN d AS integer; CREATE DOMAIN d AS integer;",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "d" already exists',
    sql: "CREATE TABLE d (a integer); CREATE DOMAIN d AS integer;",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "d" already exists',
    replayed: 'has the name of a table: relation "d" already exists',
    sql: "CREATE DOMAIN d AS integer; CREATE TABLE d (a integer);",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "d" already exists',
    sql: "CREATE TYPE d AS (a integer); CREATE DOMAIN d AS integer;",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "d" already exists',
    sql: "CREATE DOMAIN d AS integer; CREATE TYPE d AS ENUM ('a');",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "e" already exists',
    sql: "CREATE DOMAIN d AS integer; CREATE DOMAIN e AS integer; ALTER DOMAIN d RENAME TO e;",
    state: "42710",
  },
  {
    code: "UndeclaredType",
    contains: 'type "nope" does not exist',
    replayed: "Type public.nope is not declared",
    sql: "CREATE DOMAIN d AS nope;",
    state: "42704",
  },
  {
    code: "UndeclaredType",
    contains: 'type "nope" does not exist',
    sql: "ALTER DOMAIN nope SET DEFAULT 1;",
    state: "42704",
  },
  {
    code: "UndeclaredType",
    contains: 'type "nope" does not exist',
    sql: "DROP DOMAIN nope;",
    state: "42704",
  },
  {
    code: "UndeclaredNamespace",
    contains: 'schema "nope" does not exist',
    replayed: "schema nope is not declared",
    sql: "CREATE DOMAIN d AS integer; ALTER DOMAIN d SET SCHEMA nope;",
    state: "3F000",
  },
  {
    code: "WrongObjectKind",
    contains: "t is not a domain",
    sql: "CREATE TABLE t (a integer); ALTER DOMAIN t SET DEFAULT 1;",
    state: "42809",
  },
  {
    code: "WrongObjectKind",
    contains: "t is not a domain",
    sql: "CREATE TYPE t AS (a integer); ALTER DOMAIN t SET DEFAULT 1;",
    state: "42809",
  },
  {
    code: "WrongObjectKind",
    contains: "is not a domain",
    sql: "CREATE TYPE t AS ENUM ('a'); DROP DOMAIN t;",
    state: "42809",
  },
  {
    code: "InvalidDataType",
    contains: "collations are not supported by type integer",
    sql: 'CREATE DOMAIN d AS integer COLLATE "C";',
    state: "42804",
  },
  {
    code: "UndeclaredFunction",
    contains: "function nope(integer) does not exist",
    replayed: "nope",
    sql: "CREATE DOMAIN d AS integer CHECK (nope(VALUE) > 0);",
    state: "42883",
  },
  {
    code: "UndeclaredFunction",
    contains: "function nope() does not exist",
    replayed: "nope",
    sql: "CREATE DOMAIN d AS integer; ALTER DOMAIN d SET DEFAULT nope();",
    state: "42883",
  },
  {
    code: "DependentObject",
    contains: "cannot drop function f(integer) because other objects depend on it",
    replayed: "check constraint d_check of domain public.d depends on function public.f",
    sql: "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1'; CREATE DOMAIN d AS integer CHECK (f(VALUE) > 0); DROP FUNCTION f(integer) RESTRICT;",
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop function f() because other objects depend on it",
    replayed: "the default of domain public.d depends on function public.f",
    sql: "CREATE FUNCTION f() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1'; CREATE DOMAIN d AS integer DEFAULT f(); DROP FUNCTION f() RESTRICT;",
    state: "2BP01",
  },
  {
    code: "InvalidDataType",
    contains: '"record" is not a valid base type for a domain',
    sql: "CREATE DOMAIN d AS record;",
    state: "42804",
  },
  {
    code: "UndeclaredCollation",
    contains: 'collation "s.nope" for encoding "UTF8" does not exist',
    sql: "CREATE SCHEMA s; CREATE DOMAIN d AS text COLLATE s.nope;",
    state: "42704",
  },
  {
    code: "DependentObject",
    contains: "cannot drop type d because other objects depend on it",
    replayed: "depends on type public.d",
    sql: "CREATE DOMAIN d AS integer; CREATE TABLE t (a d); DROP DOMAIN d;",
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop type d because other objects depend on it",
    replayed: "depends on type public.d",
    sql: "CREATE DOMAIN d AS integer; CREATE DOMAIN e AS d; DROP DOMAIN d;",
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop type d because other objects depend on it",
    replayed: "depends on type public.d",
    sql: "CREATE DOMAIN d AS integer; CREATE TYPE c AS (a d); DROP DOMAIN d;",
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop type d because other objects depend on it",
    replayed: "depends on type public.d",
    sql: "CREATE DOMAIN d AS integer; CREATE FUNCTION f(x d) RETURNS integer LANGUAGE sql AS 'SELECT 1'; DROP DOMAIN d;",
    state: "2BP01",
  },
];

/** What PostgreSQL's grammar or analysis refuses before the replay has a statement to model. */
const parseRefusals: readonly {
  readonly contains: string;
  readonly sql: string;
  readonly state: string;
}[] = [
  {
    contains: "cannot use subquery in check constraint",
    sql: "CREATE DOMAIN d AS integer CHECK (VALUE > (SELECT 1));",
    state: "0A000",
  },
  {
    contains: "cannot use subquery in DEFAULT expression",
    sql: "CREATE DOMAIN d AS integer DEFAULT (SELECT 1);",
    state: "0A000",
  },
  {
    contains: "cannot use subquery in DEFAULT expression",
    sql: "CREATE DOMAIN d AS integer; ALTER DOMAIN d SET DEFAULT (SELECT 1);",
    state: "0A000",
  },
  {
    contains: 'syntax error at or near "VALID"',
    sql: "CREATE DOMAIN d AS integer CHECK (VALUE > 0) NOT VALID;",
    state: "42601",
  },
  {
    contains: "NOT NULL constraints cannot be marked NOT VALID",
    sql: "CREATE DOMAIN d AS integer; ALTER DOMAIN d ADD NOT NULL NOT VALID;",
    state: "0A000",
  },
  {
    contains: "syntax error",
    sql: "CREATE DOMAIN d AS integer; ALTER DOMAIN d ADD NULL;",
    state: "42601",
  },
];

/** Unnamed constraints and the names PostgreSQL derives for them. */
const derivations: readonly string[] = [
  "CREATE DOMAIN d AS integer CHECK (VALUE > 0) CHECK (VALUE < 9) CHECK (VALUE <> 5) NOT NULL;",
  "CREATE TABLE t (a integer CONSTRAINT d_check CHECK (a > 0)); CREATE DOMAIN d AS integer CHECK (VALUE > 0); ALTER DOMAIN d ADD CHECK (VALUE > 5);",
  "CREATE DOMAIN d AS integer CONSTRAINT d_check CHECK (VALUE > 0) CHECK (VALUE > 5);",
  "CREATE DOMAIN d AS integer CHECK (VALUE > 0) CONSTRAINT d_check1 CHECK (VALUE > 1); ALTER DOMAIN d ADD CHECK (VALUE > 5);",
  "CREATE DOMAIN d AS integer NOT NULL; ALTER DOMAIN d DROP NOT NULL; ALTER DOMAIN d SET NOT NULL;",
  "CREATE DOMAIN d AS integer; ALTER DOMAIN d ADD CONSTRAINT x NOT NULL; ALTER DOMAIN d ADD CONSTRAINT y NOT NULL; ALTER DOMAIN d ADD NOT NULL;",
  "CREATE DOMAIN d AS integer NOT NULL; ALTER DOMAIN d DROP CONSTRAINT d_not_null; ALTER DOMAIN d SET NOT NULL; ALTER DOMAIN d RENAME CONSTRAINT d_not_null TO q;",
  "CREATE DOMAIN d AS integer CHECK (VALUE > 0) NOT NULL; ALTER DOMAIN d RENAME CONSTRAINT d_check TO d_check1; ALTER DOMAIN d ADD CHECK (VALUE > 5); ALTER DOMAIN d ADD CHECK (VALUE > 6);",
  `CREATE DOMAIN ${"very_long_domain_name_".repeat(3)}d AS integer CHECK (VALUE > 0) NOT NULL; ALTER DOMAIN ${"very_long_domain_name_".repeat(3)}d ADD CHECK (VALUE > 5);`,
];

/** A schema that uses every form of the statements, and the catalog it gives. */
const roundTrip = `CREATE SCHEMA app;
  CREATE TYPE mood AS ENUM ('a', 'b');
  CREATE DOMAIN positive AS integer CHECK (VALUE > 0);
  CREATE DOMAIN app.label AS text COLLATE "C" DEFAULT 'x' NOT NULL CHECK (VALUE <> '') CONSTRAINT short CHECK (length(VALUE) < 10);
  CREATE DOMAIN mood_d AS mood;
  CREATE DOMAIN layered AS positive DEFAULT 5;
  CREATE DOMAIN positives AS positive[];
  CREATE DOMAIN sized AS varchar(5) NULL;
  CREATE DOMAIN unsure AS integer;
  ALTER DOMAIN unsure ADD CONSTRAINT later CHECK (VALUE <> 3) NOT VALID;
  ALTER DOMAIN unsure ADD CHECK (VALUE <> 4);
  ALTER DOMAIN unsure SET DEFAULT 7;
  CREATE DOMAIN renamed_from AS integer;
  ALTER DOMAIN renamed_from RENAME TO renamed_to;
  CREATE DOMAIN moved AS integer;
  ALTER DOMAIN moved SET SCHEMA app;
  CREATE DOMAIN gone AS integer;
  DROP DOMAIN IF EXISTS gone, nothing;
  CREATE TABLE t (a positive DEFAULT 3, b app.label, c positives, d mood_d NOT NULL, e app.moved);
  CREATE TYPE pair AS (x positive, y app.label);
  CREATE FUNCTION f(v positive) RETURNS positive LANGUAGE sql AS 'SELECT v';`;

export const domainTests = (native: Native, server: NativeServer): void => {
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

  for (const { contains, sql, state } of parseRefusals) {
    native(`${sql} is refused with PostgreSQL's ${state}, and by the parser`, () =>
      server.withDatabase(async (client) => {
        const refusal = await refusalOf(client, sql);
        assert.equal(refusal.code, state);
        assert.ok(refusal.message.includes(contains), refusal.message);
        const parsed = await Effect.runPromise(Effect.result(dialect.parse(sql)));
        assert.equal(parsed._tag, "Failure", sql);
      }),
    );
  }

  for (const sql of derivations) {
    native(`${sql.slice(0, 90)} derives the constraint names of PostgreSQL`, () =>
      server.withDatabase(async (client) => {
        await client.query(sql);
        const expected = (await catalogSnapshot(client)).domains as {
          constraints: string[];
        }[];
        const names = (rows: typeof expected) =>
          rows.flatMap((row) => row.constraints.map((item) => JSON.parse(item).name as string));
        await server.withDatabase(async (other) => {
          await other.query(fromModel(sql));
          const regenerated = (await catalogSnapshot(other)).domains as typeof expected;
          assert.deepEqual(names(regenerated), names(expected));
          assert.deepEqual(regenerated, expected);
        });
      }),
    );
  }

  native(
    "domains round-trip to the same catalog, columns, attributes and signatures included",
    () =>
      server.withDatabase(async (client) => {
        await client.query(roundTrip);
        const expected = await catalogSnapshot(client);
        assert.equal(expected.domains.length, 9);
        await server.withDatabase(async (other) => {
          await other.query(fromModel(roundTrip));
          assert.deepEqual(await catalogSnapshot(other), expected);
        });
      }),
  );

  native("a column default takes precedence over the domain default", () =>
    server.withDatabase(async (client) => {
      await client.query(
        "CREATE DOMAIN d AS integer DEFAULT 1; CREATE TABLE t (a d DEFAULT 2, b d); INSERT INTO t DEFAULT VALUES;",
      );
      const { rows } = await client.query("SELECT a, b FROM t");
      assert.deepEqual(rows, [{ a: 2, b: 1 }]);
    }),
  );
};
