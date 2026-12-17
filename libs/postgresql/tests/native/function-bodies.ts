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

// `BEGIN ATOMIC` bodies (ADR 0061 Decision 7.6): a function and a procedure that read a table.
const atomicSetup = `CREATE TABLE r (a integer, b integer);
  CREATE FUNCTION fb(x integer) RETURNS integer BEGIN ATOMIC SELECT a FROM r WHERE b = x; END;
  CREATE PROCEDURE pb(x integer) BEGIN ATOMIC SELECT a FROM r WHERE b = x; END;`;

// Data statements in bodies (PGO-06-4-c): each kind, the arguments by name, qualified and by position.
const writeSetup = `CREATE TABLE r (a integer PRIMARY KEY, b integer, c integer);
  CREATE FUNCTION wi(x integer) RETURNS integer BEGIN ATOMIC INSERT INTO r (a, b) VALUES (x, 1) ON CONFLICT (a) DO UPDATE SET b = excluded.b + wi.x RETURNING a; END;
  CREATE FUNCTION wu(x integer) RETURNS integer BEGIN ATOMIC UPDATE r SET b = x WHERE a = $1 RETURNING r.c; END;
  CREATE FUNCTION wd(x integer) RETURNS integer BEGIN ATOMIC DELETE FROM r WHERE b = wd.x RETURNING a; END;
  CREATE FUNCTION wm(x integer) RETURNS integer BEGIN ATOMIC MERGE INTO r USING (SELECT x AS k) AS s ON r.a = s.k WHEN MATCHED THEN UPDATE SET b = s.k WHEN NOT MATCHED THEN INSERT (a, b) VALUES (s.k, x) RETURNING r.a; END;
  CREATE FUNCTION ww(x integer) RETURNS integer BEGIN ATOMIC WITH q AS (DELETE FROM r WHERE a = x RETURNING a) SELECT a FROM q; END;
  CREATE PROCEDURE wp(x integer) BEGIN ATOMIC INSERT INTO r (a) VALUES (x); UPDATE r SET c = x; END;
  CREATE PROCEDURE wn(x integer) BEGIN ATOMIC INSERT INTO r VALUES (x, x) ON CONFLICT DO NOTHING; END;`;

// A column that only a MERGE action writes is no dependency in PostgreSQL 18.7: DROP COLUMN and a new
// type run, and the function keeps its stored body (`"........pg.dropped.2........"`, and a later call
// fails with "table row type and query-specified row type do not match"). The replay refuses both.
// A column of the statement's relation wins over an argument of the same name.
const mergeOnlySetup = `CREATE TABLE r (a integer PRIMARY KEY, b integer);
  CREATE FUNCTION mm(x integer) RETURNS void BEGIN ATOMIC MERGE INTO r USING (SELECT x AS k) AS s ON r.a = s.k WHEN MATCHED THEN UPDATE SET b = s.k WHEN NOT MATCHED THEN INSERT (a, b) VALUES (s.k, x); END;`;

const precedenceSetup = `CREATE TABLE p (a integer, b integer);
  CREATE FUNCTION pf(a integer) RETURNS void BEGIN ATOMIC UPDATE p SET b = a WHERE p.a = pf.a; INSERT INTO p (a, b) VALUES (a, pf.a); END;`;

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
    contains: "cannot drop table r because other objects depend on it",
    replayed: "depends on table public.r",
    sql: `${atomicSetup} DROP TABLE r;`,
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop column b of table r because other objects depend on it",
    replayed: "depends on column b",
    sql: `${atomicSetup} ALTER TABLE r DROP COLUMN b;`,
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop table r because other objects depend on it",
    replayed: "depends on table public.r",
    sql: `${writeSetup} DROP TABLE r;`,
    state: "2BP01",
  },
  ...(
    [
      ["CREATE TABLE z (a integer)", "CREATE TABLE"],
      ["CREATE TABLE z AS SELECT 1", "CREATE TABLE AS"],
      ["CREATE VIEW z AS SELECT 1", "CREATE VIEW"],
      ["CREATE INDEX z ON r (a)", "CREATE INDEX"],
      ["ALTER TABLE r ADD COLUMN c integer", "ALTER TABLE"],
      ["DROP TABLE r", "DROP TABLE"],
      ["TRUNCATE TABLE r", "TRUNCATE TABLE"],
      ["LOCK TABLE r IN ACCESS EXCLUSIVE MODE", "LOCK TABLE"],
      ["COMMENT ON TABLE r IS 'x'", "COMMENT"],
      ["COMMIT", "COMMIT"],
      ["CREATE FUNCTION h() RETURNS integer LANGUAGE sql RETURN 1", "CREATE FUNCTION"],
    ] as const
  ).map(([body, tag]) => ({
    code: "IncompatibleChange",
    contains: `${tag} is not yet supported in unquoted SQL function body`,
    sql: `CREATE TABLE r (a integer); CREATE FUNCTION g() RETURNS void BEGIN ATOMIC ${body}; END;`,
    state: "0A000",
  })),
  {
    code: "IncompatibleChange",
    contains: "CREATE PROCEDURE is not yet supported in unquoted SQL function body",
    sql: "CREATE PROCEDURE g() BEGIN ATOMIC CREATE PROCEDURE h() LANGUAGE sql AS 'select 1'; END;",
    state: "0A000",
  },
  {
    code: "IncompatibleChange",
    contains: "SELECT ... INTO is not allowed here",
    sql: "CREATE FUNCTION g() RETURNS void BEGIN ATOMIC SELECT 1 INTO z; END;",
    state: "42601",
  },
  ...[
    "SELECT 'a'::text",
    "SELECT 1; SELECT 'a'::text",
    "RETURN 1; SELECT 'a'::text",
    "SELECT 1, 2",
    "",
  ].map((body) => ({
    code: "IncompatibleChange",
    contains: "return type mismatch in function declared to return integer",
    sql: `CREATE FUNCTION g() RETURNS integer BEGIN ATOMIC ${body}; END;`,
    state: "42P13",
  })),
  {
    code: "UndeclaredColumn",
    contains: 'column "nope" does not exist',
    sql: "CREATE FUNCTION g(x integer) RETURNS integer BEGIN ATOMIC SELECT nope; END;",
    state: "42703",
  },
  {
    code: "UndeclaredTable",
    contains: 'relation "nope" does not exist',
    replayed: 'relation "public.nope" in the body of function public.g does not exist',
    sql: "CREATE FUNCTION g() RETURNS integer BEGIN ATOMIC SELECT 1 FROM nope; END;",
    state: "42P01",
  },
  {
    code: "DependentObject",
    contains: "cannot alter type of a column used by a function or procedure",
    replayed: "function public.fa depends on column a",
    sql: `${columnSetup} ALTER TABLE r ALTER COLUMN a TYPE bigint;`,
    state: "0A000",
  },
];

/** Every routine of the user schemas with its definition and what it depends on (PostgreSQL's pg_depend). */
const routines = (client: { query: (sql: string) => Promise<{ rows: unknown[] }> }) =>
  client
    .query(
      `SELECT p.proname, p.prokind, pg_get_functiondef(p.oid) AS definition,
        (SELECT coalesce(array_agg(pg_describe_object(d.refclassid, d.refobjid, d.refobjsubid) || ' ' || d.deptype::text
           ORDER BY pg_describe_object(d.refclassid, d.refobjid, d.refobjsubid), d.deptype::text), '{}')
         FROM pg_depend d
         WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid
           AND d.refclassid <> 'pg_namespace'::regclass) AS dependencies
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY p.proname`,
    )
    .then((result) => result.rows);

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

  for (const change of [
    "ALTER TABLE r RENAME TO q",
    "ALTER TABLE r RENAME COLUMN a TO z",
    "ALTER TABLE r RENAME COLUMN b TO y",
    "CREATE SCHEMA other; ALTER TABLE r SET SCHEMA other",
    "ALTER TABLE r DROP COLUMN a CASCADE",
    "DROP TABLE r CASCADE",
    "",
  ]) {
    native(
      `BEGIN ATOMIC bodies of a function and a procedure after ${change || "no change"}: the routine definitions and pg_depend equal PostgreSQL's`,
      () =>
        server.withDatabase(async (client) => {
          await client.query(`${atomicSetup} ${change};`);
          const expected = await routines(client);
          assert.equal(expected.length, change.includes("CASCADE") ? 0 : 2);
          await server.withDatabase(async (other) => {
            await other.query(fromModel(`${atomicSetup}\n${change};`));
            assert.deepEqual(await routines(other), expected);
          });
        }),
    );
  }

  for (const [setup_, changes] of [
    [
      writeSetup,
      [
        "ALTER TABLE r RENAME TO q",
        "ALTER TABLE r RENAME COLUMN a TO z",
        "ALTER TABLE r RENAME COLUMN b TO y",
        "ALTER TABLE r RENAME COLUMN c TO w",
        "CREATE SCHEMA other; ALTER TABLE r SET SCHEMA other",
        "ALTER TABLE r DROP COLUMN c CASCADE",
        "ALTER TABLE r DROP COLUMN a CASCADE",
        "DROP TABLE r CASCADE",
        "",
      ],
    ],
    [
      precedenceSetup,
      [
        "ALTER TABLE p RENAME COLUMN a TO z",
        "ALTER TABLE p RENAME COLUMN b TO y",
        "ALTER TABLE p RENAME TO q",
        "",
      ],
    ],
  ] as const) {
    for (const change of changes) {
      native(
        `data statements of BEGIN ATOMIC bodies after ${change || "no change"}: the routine definitions and pg_depend equal PostgreSQL's`,
        () =>
          server.withDatabase(async (client) => {
            await client.query(`${setup_} ${change};`);
            const expected = await routines(client);
            await server.withDatabase(async (other) => {
              await other.query(fromModel(`${setup_}\n${change};`));
              assert.deepEqual(await routines(other), expected);
            });
          }),
      );
    }
  }

  for (const [change, after] of [
    ["ALTER TABLE r DROP COLUMN b", "dropping it"],
    ["ALTER TABLE r ALTER COLUMN b TYPE bigint", "changing its type"],
  ] as const) {
    native(
      `${change} is accepted by PostgreSQL where a MERGE action alone writes the column, and refused by the replay as a limit`,
      () =>
        server.withDatabase(async (client) => {
          // PostgreSQL records no dependency: the change runs and the function keeps its stored body.
          await client.query(`${mergeOnlySetup} ${change};`);
          const found = await diagnosticsOf(`${mergeOnlySetup}\n${change};`);
          assert.deepEqual(
            found.map((item) => item.code),
            ["NotModelledYet"],
          );
          assert.ok(
            found[0]!.message.includes(`function public.mm writes column b`),
            found[0]!.message,
          );
          assert.ok(found[0]!.message.includes(after), found[0]!.message);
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
