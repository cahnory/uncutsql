// ADR 0061 Decision 14.2 against PostgreSQL 18.7: CREATE, ALTER and DROP STATISTICS. The replay of
// each script, written back as SQL, gives the `pg_statistic_ext` rows the engine gives the script
// itself; each refusal carries PostgreSQL's SQLSTATE and message. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";
import pg from "pg";

import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const base = `CREATE SCHEMA s; CREATE TABLE t (a int, b int, c text, d int); CREATE TABLE s.u (a int, b int);
CREATE VIEW v AS SELECT a, b FROM t; CREATE SEQUENCE sq; CREATE INDEX ix ON t (a, b);
CREATE MATERIALIZED VIEW m AS SELECT a, b FROM t;
`;

/** Scripts whose statistics the written-back replay must reproduce. */
const scripts: readonly (readonly [name: string, sql: string])[] = [
  [
    "names given, derived and numbered, in the schema PostgreSQL chooses",
    `CREATE STATISTICS g1 ON a, b FROM t; CREATE STATISTICS s.g2 ON a, b FROM t; CREATE STATISTICS g3 ON a, b FROM s.u;
     CREATE STATISTICS ON a, b FROM t; CREATE STATISTICS ON a, b FROM t; CREATE STATISTICS ON b, a FROM t;
     CREATE STATISTICS ON a, (a + b) FROM t; CREATE STATISTICS ON (a + b) FROM t; CREATE STATISTICS ON (a), b FROM t;
     CREATE STATISTICS ON lower(c), a FROM t; CREATE STATISTICS ON a, b FROM s.u; CREATE STATISTICS ON a, b FROM s.u;
     CREATE STATISTICS ON (a), (b) FROM t; CREATE STATISTICS ON a, (b + 1), (d + 1) FROM t;`,
  ],
  [
    "kinds, and every kind being the default",
    `CREATE STATISTICS k1 (ndistinct) ON a, b FROM t; CREATE STATISTICS k2 (mcv, dependencies) ON a, b FROM t;
     CREATE STATISTICS k3 (mcv, dependencies, ndistinct) ON a, b FROM t; CREATE STATISTICS k4 (mcv, mcv) ON a, b, d FROM t;
     CREATE STATISTICS k5 (ndistinct) ON a, (b + 1) FROM t; CREATE STATISTICS k6 (ndistinct, mcv) ON (a + 1), (b + 1) FROM t;`,
  ],
  [
    "expressions, qualified columns and the spellings of one expression",
    `CREATE STATISTICS e1 ON (t.a + public.t.b), c FROM t; CREATE STATISTICS e2 ON (a::int8), (CAST(b AS text)) FROM t;
     CREATE STATISTICS e3 ON (lower(c) || 'x'), (a * 2) FROM t; CREATE STATISTICS e4 ON a, now() FROM t;
     CREATE STATISTICS e5 ON (a + 1), (1 + a) FROM t; CREATE STATISTICS e6 ON a, b, c, d, (a + 1), (b + 1), (c || 'x'), (d + 1) FROM t;`,
  ],
  [
    "types with a default btree class, and a single expression of a type without one",
    `CREATE TYPE color AS ENUM ('r', 'g'); CREATE DOMAIN di AS int; CREATE TYPE rg AS RANGE (subtype = int);
     CREATE TABLE x (e color, dm di, r rg, ar int[], ci cidr, rc regclass, vc varchar(5), a int, b int, j json, p point);
     CREATE STATISTICS x1 ON e, dm, r, ar, ci, rc, vc FROM x; CREATE STATISTICS x2 ON (to_json(a)) FROM x;
     CREATE STATISTICS x3 ON (point(a, b)) FROM x; CREATE STATISTICS x4 ON a, b, (a + b) FROM x;`,
  ],
  [
    "bare terms: calls without parentheses",
    `CREATE TABLE x (a int, b int, c text);
     CREATE STATISTICS b1 ON a, COALESCE(a, b), CAST(b AS text), CURRENT_DATE, GREATEST(a, b), NULLIF(a, b), lower(c), random() FROM x;
     CREATE STATISTICS b2 ON a, LEAST(a, b), POSITION('a' IN c), SUBSTRING(c FROM 1 FOR 1), TRIM(c), OVERLAY(c PLACING 'x' FROM 2), EXTRACT(year FROM CURRENT_DATE), CURRENT_USER FROM x;
     CREATE STATISTICS b3 ON JSON_OBJECT('k': a) FROM x; CREATE STATISTICS b4 ON XMLFOREST(a AS q) FROM x;
     CREATE STATISTICS b5 ON JSON_ARRAY(a, b) FROM x; CREATE STATISTICS b6 ON XMLELEMENT(NAME e, a) FROM x;
     CREATE STATISTICS b7 ON COLLATION FOR (c) FROM x; CREATE STATISTICS b8 ON JSON_SCALAR(a) FROM x;
     CREATE STATISTICS b9 ON XMLCONCAT(XMLELEMENT(NAME e, a)) FROM x; CREATE STATISTICS b10 ON JSON_SERIALIZE(c) FROM x;`,
  ],
  [
    "ALTER STATISTICS: target, owner, rename and schema",
    `CREATE STATISTICS a1 ON a, b FROM t; CREATE STATISTICS a2 ON a, b FROM t; CREATE STATISTICS a3 ON a, b FROM t;
     CREATE STATISTICS a4 ON a, b FROM t;
     ALTER STATISTICS a1 SET STATISTICS 100; ALTER STATISTICS a2 SET STATISTICS 0; ALTER STATISTICS a3 SET STATISTICS 10001;
     ALTER STATISTICS a4 SET STATISTICS 7; ALTER STATISTICS a4 SET STATISTICS DEFAULT; ALTER STATISTICS IF EXISTS nope SET STATISTICS 7;
     ALTER STATISTICS a1 OWNER TO CURRENT_USER; ALTER STATISTICS a2 RENAME TO a5; ALTER STATISTICS a3 SET SCHEMA s;
     ALTER STATISTICS s.a3 SET SCHEMA public; ALTER STATISTICS a5 SET STATISTICS -1;`,
  ],
  [
    "DROP STATISTICS: lists, IF EXISTS, a missing schema",
    `CREATE STATISTICS d1 ON a, b FROM t; CREATE STATISTICS s.d2 ON a, b FROM t; CREATE STATISTICS d3 ON a, b FROM t;
     CREATE STATISTICS d4 ON a, b FROM t; DROP STATISTICS d1, s.d2; DROP STATISTICS IF EXISTS d1, nope, d3;
     DROP STATISTICS IF EXISTS nosuch.x; DROP STATISTICS d4 CASCADE;`,
  ],
  [
    "statistics on a partitioned table, a partition, an inherited table and a materialized view",
    `CREATE TABLE pt (a int, b int) PARTITION BY RANGE (a); CREATE TABLE pt1 PARTITION OF pt FOR VALUES FROM (0) TO (10);
     CREATE TABLE ch (z int) INHERITS (t);
     CREATE STATISTICS p1 ON a, b FROM pt; CREATE STATISTICS p2 ON a, b FROM pt1; CREATE STATISTICS p3 ON a, b FROM ch;
     CREATE STATISTICS p4 ON a, b FROM m; CREATE STATISTICS p5 ON a, b FROM ONLY t;`,
  ],
  [
    "a dropped table or column, a renamed table or column, a moved table",
    `CREATE TABLE x (a int, b int, c int); CREATE TABLE y (a int, b int); CREATE TABLE z (a int, b int);
     CREATE STATISTICS l1 ON a, b FROM x; CREATE STATISTICS l2 ON a, b, c FROM x; CREATE STATISTICS l3 ON a, (c + 1) FROM x;
     CREATE STATISTICS l4 ON a, b FROM y; CREATE STATISTICS l5 ON a, (b + 1) FROM z; CREATE STATISTICS l6 ON a, b FROM s.u;
     ALTER TABLE x DROP COLUMN c; DROP TABLE y; ALTER TABLE z RENAME COLUMN b TO bb; ALTER TABLE z RENAME TO z2;
     ALTER TABLE z2 SET SCHEMA s; ALTER TABLE x RENAME COLUMN a TO aa; ALTER TABLE x ALTER COLUMN aa TYPE bigint;`,
  ],
  [
    "schema renames and DROP SCHEMA CASCADE",
    `CREATE SCHEMA r; CREATE TABLE r.x (a int, b int); CREATE STATISTICS r.inr ON a, b FROM r.x;
     CREATE STATISTICS r.ont ON a, b FROM t; CREATE STATISTICS outr ON a, b FROM r.x;
     CREATE SCHEMA q; CREATE STATISTICS q.gone ON a, b FROM t;
     ALTER SCHEMA r RENAME TO r2; DROP SCHEMA q CASCADE;`,
  ],
  [
    "DROP SCHEMA CASCADE takes the statistics of its tables, wherever they live",
    `CREATE SCHEMA r; CREATE TABLE r.x (a int, b int); CREATE STATISTICS inr ON a, b FROM r.x;
     CREATE STATISTICS r.keep ON a, b FROM t; DROP SCHEMA r CASCADE;`,
  ],
  [
    "functions of expressions renamed and moved",
    `CREATE FUNCTION f(int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select $1';
     CREATE FUNCTION g(int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select $1';
     CREATE STATISTICS fs ON a, f(b) FROM t; CREATE STATISTICS gs ON (g(a) + 1), b FROM t;
     ALTER FUNCTION f(int) RENAME TO f2; ALTER FUNCTION g(int) SET SCHEMA s; ALTER ROUTINE s.g(int) RENAME TO g2;`,
  ],
  [
    "types and labels of expressions renamed and moved",
    `CREATE TYPE color AS ENUM ('r', 'g'); CREATE TABLE x (e color, a int, b int);
     CREATE STATISTICS ts ON a, (e = 'r'), (e = 'g') FROM x; CREATE STATISTICS us ON (e::text), b FROM x;
     ALTER TYPE color RENAME VALUE 'r' TO 'red'; ALTER TYPE color RENAME TO colour; ALTER TYPE colour SET SCHEMA s;
     ALTER TYPE s.colour RENAME VALUE 'g' TO 'green';`,
  ],
  [
    "a schema of a function renamed",
    `CREATE SCHEMA r; CREATE FUNCTION r.f(int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select $1';
     CREATE STATISTICS rs ON a, r.f(b) FROM t; ALTER SCHEMA r RENAME TO r2;`,
  ],
  [
    "DROP FUNCTION, DROP TYPE, DROP SCHEMA and DROP EXTENSION with CASCADE drop the statistics",
    `CREATE FUNCTION f(int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select $1'; CREATE FUNCTION g(int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select $1';
     CREATE TYPE color AS ENUM ('r', 'g'); CREATE TABLE x (e color, a int, b int);
     CREATE SCHEMA r; CREATE FUNCTION r.h(int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select $1';
     CREATE EXTENSION citext; CREATE TYPE pair AS (p int);
     CREATE STATISTICS k1 ON a, f(b) FROM t; CREATE STATISTICS k2 ON a, g(b) FROM t; CREATE STATISTICS k3 ON a, (e = 'r') FROM x;
     CREATE STATISTICS k4 ON a, r.h(b) FROM t; CREATE STATISTICS k5 ON a, (c::citext) FROM t; CREATE STATISTICS k6 ON a, b FROM t;
     DROP FUNCTION f(int) CASCADE; DROP ROUTINE g(int) CASCADE; DROP TYPE color CASCADE; DROP SCHEMA r CASCADE;
     DROP EXTENSION citext CASCADE;`,
  ],
  [
    "LIKE … INCLUDING STATISTICS and ALL copy each object with its derived name, kinds and expressions; EXCLUDING copies none",
    `CREATE STATISTICS g1 ON a, b FROM t; CREATE STATISTICS ON a, (a + b) FROM t; CREATE STATISTICS (ndistinct) ON lower(c), a FROM t;
     ALTER STATISTICS g1 SET STATISTICS 100; CREATE TABLE x (LIKE t INCLUDING STATISTICS); CREATE TABLE y (LIKE t INCLUDING ALL);
     CREATE TABLE z (LIKE t EXCLUDING STATISTICS); CREATE TABLE w (LIKE t INCLUDING ALL EXCLUDING STATISTICS);`,
  ],
  [
    "LIKE … INCLUDING STATISTICS into another schema, past a name another object has",
    `CREATE STATISTICS x_a_b_stat ON c, d FROM t; CREATE STATISTICS ON a, b FROM t;
     CREATE TABLE x (LIKE t INCLUDING STATISTICS); CREATE TABLE s.x (LIKE t INCLUDING STATISTICS);`,
  ],
  [
    "LIKE … INCLUDING STATISTICS from a materialized view",
    `CREATE STATISTICS ON a, b FROM m; CREATE TABLE x (LIKE m INCLUDING STATISTICS);`,
  ],
];

/** The statistics as the catalog shows them, by names and definitions PostgreSQL prints. */
const rows = `SELECT n.nspname AS schema, e.stxname AS name, e.stxrelid::regclass::text AS "table",
  e.stxkeys::text AS keys, e.stxkind::text AS kinds, e.stxstattarget AS target,
  pg_get_statisticsobjdef(e.oid) AS definition, e.stxowner::regrole::text AS owner
  FROM pg_statistic_ext e JOIN pg_namespace n ON n.oid = e.stxnamespace ORDER BY 1, 2`;

/** Scripts the engine refuses at their last statement, with the code and message of the refusal. */
const refusals: readonly (readonly [
  name: string,
  sql: string,
  code: string,
  sqlstate: string,
  message: string,
  /** What the diagnostic says when it words the refusal otherwise. */
  ours?: string,
])[] = [
  [
    "one column",
    "CREATE STATISTICS st ON a FROM t;",
    "IncompatibleChange",
    "42P17",
    "extended statistics require at least 2 columns",
  ],
  [
    "one column in parentheses",
    "CREATE STATISTICS st ON (a) FROM t;",
    "IncompatibleChange",
    "42P17",
    "extended statistics require at least 2 columns",
  ],
  [
    "kinds on a single expression",
    "CREATE STATISTICS st (mcv) ON (a + b) FROM t;",
    "IncompatibleChange",
    "0A000",
    "when building statistics on a single expression, statistics kinds may not be specified",
  ],
  [
    "a repeated column",
    "CREATE STATISTICS st ON a, a FROM t;",
    "DuplicateColumn",
    "42701",
    "duplicate column name in statistics definition",
  ],
  [
    "a column repeated in parentheses",
    "CREATE STATISTICS st ON a, (a) FROM t;",
    "DuplicateColumn",
    "42701",
    "duplicate column name in statistics definition",
  ],
  [
    "a repeated expression",
    "CREATE STATISTICS st ON (a + 1), (t.a + 1) FROM t;",
    "DuplicateColumn",
    "42701",
    "duplicate expression in statistics definition",
  ],
  [
    "an unknown column",
    "CREATE STATISTICS st ON a, zz FROM t;",
    "UndeclaredColumn",
    "42703",
    'column "zz" does not exist',
  ],
  [
    "an unknown column in an expression",
    "CREATE STATISTICS st ON a, (zz + 1) FROM t;",
    "UndeclaredColumn",
    "42703",
    'column "zz" does not exist',
  ],
  [
    "a system column",
    "CREATE STATISTICS st ON xmin, a FROM t;",
    "IncompatibleChange",
    "0A000",
    "statistics creation on system columns is not supported",
  ],
  [
    "a subquery",
    "CREATE STATISTICS st ON a, (b IN (SELECT 1)) FROM t;",
    "IncompatibleChange",
    "0A000",
    "cannot use subquery in statistics expression",
  ],
  [
    "an aggregate",
    "CREATE STATISTICS st ON a, (count(*)) FROM t;",
    "IncompatibleChange",
    "42803",
    "aggregate functions are not allowed in statistics expressions",
  ],
  [
    "a set-returning function",
    "CREATE STATISTICS st ON a, (generate_series(1, 2)) FROM t;",
    "SetReturningFunctionCall",
    "0A000",
    "set-returning functions are not allowed in statistics expressions",
  ],
  [
    "more than 8 terms",
    "CREATE STATISTICS st ON a, b, c, d, (a + 1), (b + 1), (c || 'x'), (d + 1), (a + 2) FROM t;",
    "IncompatibleChange",
    "54011",
    "cannot have more than 8 columns in statistics",
  ],
  [
    "a json column",
    "CREATE TABLE x (j json, a int); CREATE STATISTICS st ON j, a FROM x;",
    "IncompatibleChange",
    "0A000",
    'column "j" cannot be used in statistics because its type json has no default btree operator class',
  ],
  [
    "a point column",
    "CREATE TABLE x (p point, a int); CREATE STATISTICS st ON a, p FROM x;",
    "IncompatibleChange",
    "0A000",
    'column "p" cannot be used in statistics because its type point has no default btree operator class',
  ],
  [
    "a column of a domain over json",
    "CREATE DOMAIN dj AS json; CREATE TABLE x (j dj, a int); CREATE STATISTICS st ON j, a FROM x;",
    "IncompatibleChange",
    "0A000",
    'column "j" cannot be used in statistics because its type dj has no default btree operator class',
  ],
  [
    "a column of a domain over a domain over json",
    "CREATE DOMAIN dj AS json; CREATE DOMAIN dk AS dj; CREATE TABLE x (j dk, a int); CREATE STATISTICS st ON j, a FROM x;",
    "IncompatibleChange",
    "0A000",
    'column "j" cannot be used in statistics because its type dk has no default btree operator class',
  ],
  [
    "an array of json",
    "CREATE TABLE x (j json[], a int); CREATE STATISTICS st ON j, a FROM x;",
    "IncompatibleChange",
    "0A000",
    'column "j" cannot be used in statistics because its type json[] has no default btree operator class',
  ],
  [
    "an expression of a type with no btree class",
    "CREATE STATISTICS st ON a, (to_json(a)) FROM t;",
    "IncompatibleChange",
    "0A000",
    "expression cannot be used in multivariate statistics because its type json has no default btree operator class",
  ],
  [
    "a point expression",
    "CREATE STATISTICS st ON a, (point(a, b)) FROM t;",
    "IncompatibleChange",
    "0A000",
    "expression cannot be used in multivariate statistics because its type point has no default btree operator class",
  ],
  [
    "a window function",
    "CREATE STATISTICS st ON a, (sum(a) OVER ()) FROM t;",
    "IncompatibleChange",
    "42P20",
    "window functions are not allowed in statistics expressions",
  ],
  [
    "a view",
    "CREATE STATISTICS st ON a, b FROM v;",
    "WrongObjectKind",
    "42809",
    'cannot define statistics for relation "v"',
  ],
  [
    "a sequence",
    "CREATE STATISTICS st ON a, b FROM sq;",
    "WrongObjectKind",
    "42809",
    'cannot define statistics for relation "sq"',
  ],
  [
    "an index",
    "CREATE STATISTICS st ON a, b FROM ix;",
    "WrongObjectKind",
    "42809",
    'cannot define statistics for relation "ix"',
  ],
  [
    "a missing table",
    "CREATE STATISTICS st ON a, b FROM nope;",
    "UndeclaredTable",
    "42P01",
    'relation "nope" does not exist',
    "no earlier CREATE TABLE declares public.nope",
  ],
  [
    "a missing schema",
    "CREATE STATISTICS nope.st ON a, b FROM t;",
    "UndeclaredNamespace",
    "3F000",
    'schema "nope" does not exist',
    "nope",
  ],
  [
    "a duplicate",
    "CREATE STATISTICS st ON a, b FROM t; CREATE STATISTICS st ON a, c FROM t;",
    "DuplicateStatistics",
    "42710",
    'statistics object "st" already exists',
  ],
  [
    "a duplicate in another table",
    "CREATE STATISTICS st ON a, b FROM t; CREATE STATISTICS st ON a, b FROM s.u;",
    "DuplicateStatistics",
    "42710",
    'statistics object "st" already exists',
  ],
  [
    "ALTER STATISTICS of a missing object",
    "ALTER STATISTICS nope SET STATISTICS 5;",
    "UndeclaredStatistics",
    "42704",
    'statistics object "nope" does not exist',
  ],
  [
    "a rename of a missing object",
    "ALTER STATISTICS s.nope RENAME TO x;",
    "UndeclaredStatistics",
    "42704",
    'statistics object "s.nope" does not exist',
  ],
  [
    "an owner of a missing object",
    "ALTER STATISTICS nope OWNER TO CURRENT_USER;",
    "UndeclaredStatistics",
    "42704",
    'statistics object "nope" does not exist',
  ],
  [
    "a move of a missing object",
    "ALTER STATISTICS nope SET SCHEMA s;",
    "UndeclaredStatistics",
    "42704",
    'statistics object "nope" does not exist',
  ],
  [
    "ALTER STATISTICS in a missing schema",
    "ALTER STATISTICS nosuch.x RENAME TO y;",
    "UndeclaredNamespace",
    "3F000",
    'schema "nosuch" does not exist',
  ],
  [
    "a target too low",
    "CREATE STATISTICS st ON a, b FROM t; ALTER STATISTICS st SET STATISTICS -2;",
    "IncompatibleChange",
    "22023",
    "statistics target -2 is too low",
  ],
  [
    "a rename onto a taken name",
    "CREATE STATISTICS st ON a, b FROM t; CREATE STATISTICS st2 ON a, b FROM t; ALTER STATISTICS st RENAME TO st2;",
    "DuplicateStatistics",
    "42710",
    'statistics object "st2" already exists in schema "public"',
  ],
  [
    "a rename onto its own name",
    "CREATE STATISTICS st ON a, b FROM t; ALTER STATISTICS st RENAME TO st;",
    "DuplicateStatistics",
    "42710",
    'statistics object "st" already exists in schema "public"',
  ],
  [
    "a move onto a taken name",
    "CREATE STATISTICS st ON a, b FROM t; CREATE STATISTICS s.st ON a, b FROM t; ALTER STATISTICS st SET SCHEMA s;",
    "DuplicateStatistics",
    "42710",
    'statistics object "st" already exists in schema "s"',
  ],
  [
    "a move to a missing schema",
    "CREATE STATISTICS st ON a, b FROM t; ALTER STATISTICS st SET SCHEMA nope;",
    "UndeclaredNamespace",
    "3F000",
    'schema "nope" does not exist',
  ],
  [
    "DROP STATISTICS of a missing object",
    "DROP STATISTICS nope;",
    "UndeclaredStatistics",
    "42704",
    'statistics object "nope" does not exist',
  ],
  [
    "DROP STATISTICS in a missing schema",
    "DROP STATISTICS nosuch.nope;",
    "UndeclaredNamespace",
    "3F000",
    'schema "nosuch" does not exist',
  ],
  [
    "DROP SCHEMA of a schema that holds statistics",
    "CREATE SCHEMA r; CREATE STATISTICS r.st ON a, b FROM t; DROP SCHEMA r;",
    "DependentObject",
    "2BP01",
    "cannot drop schema r because other objects depend on it",
    "statistics object r.st",
  ],
];

/**
 * What an expression names, how to drop it, and the object the engine's detail names (the
 * statistics object unqualified, as it is on the search path; the diagnostic qualifies it).
 */
const dependencies: readonly (readonly [
  name: string,
  setup: string,
  drop: string,
  what: string,
])[] = [
  [
    "a function",
    "CREATE FUNCTION f(int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select $1'; CREATE STATISTICS st ON a, f(b) FROM t;",
    "DROP FUNCTION f(int)",
    "function f(integer)",
  ],
  [
    "a function dropped as a routine",
    "CREATE FUNCTION f(int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select $1'; CREATE STATISTICS st ON a, (f(b) + 1) FROM t;",
    "DROP ROUTINE f(int)",
    "function f(integer)",
  ],
  [
    "a type",
    "CREATE TYPE pair AS (p int, q int); CREATE STATISTICS st ON ((a, b)::pair) FROM t;",
    "DROP TYPE pair",
    "type pair",
  ],
];

export const statisticsTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql] of scripts) {
    native(`statistics: ${name}, replayed and written back, match the catalog`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${base}${sql}`);
        await Effect.runPromise(replay(`${base}${sql}`));
        const written = await throughModel(`${base}${sql}`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          // Expressions and names compare as the engine prints them; the owner is the session's.
          const wanted = (await client.query(rows)).rows;
          const found = (await other.query(rows)).rows;
          assert.deepEqual(found, wanted, written);
        });
      }),
    );
  }

  for (const [name, sql, code, sqlstate, message, ours = message] of refusals) {
    native(`statistics: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        const error = await client.query(`${base}${sql}`).then(
          () => undefined,
          (failure: unknown) => failure,
        );
        assert.ok(error instanceof pg.DatabaseError, sql);
        assert.equal(error.code, sqlstate);
        assert.ok(error.message.includes(message), error.message);
        const diagnostics = (
          (await Effect.runPromise(Effect.flip(replay(`${base}${sql}`)))) as unknown as {
            diagnostics: readonly { code: string; message: string }[];
          }
        ).diagnostics;
        assert.ok(
          diagnostics.some((item) => item.code === code && item.message.includes(ours)),
          JSON.stringify(diagnostics),
        );
      }),
    );
  }

  native(
    "statistics: IF NOT EXISTS skips what exists, and a different object would be skipped",
    () =>
      server.withDatabase(async (client) => {
        const same = `${base}CREATE STATISTICS st ON a, b FROM t; CREATE STATISTICS IF NOT EXISTS st ON b, a FROM t;`;
        await client.query(same);
        assert.equal((await Effect.runPromise(replay(same))).statistics?.length, 1);
        const different = `${base}CREATE STATISTICS st ON a, b FROM t; CREATE STATISTICS IF NOT EXISTS st ON b, c FROM t;`;
        await client.query("DROP STATISTICS st; CREATE STATISTICS IF NOT EXISTS st ON b, c FROM t");
        const diagnostics = (
          (await Effect.runPromise(Effect.flip(replay(different)))) as unknown as {
            diagnostics: readonly { code: string }[];
          }
        ).diagnostics;
        assert.ok(diagnostics.some((item) => item.code === "IgnoredIfNotExists"));
      }),
  );

  for (const [name, setup, drop, what] of dependencies) {
    native(
      `statistics: ${name} holds back its drop and CASCADE drops the statistics, as in PostgreSQL`,
      () =>
        server.withDatabase(async (client) => {
          const script = `${base}${setup}`;
          await client.query(script);
          const error = await client.query(drop).then(
            () => undefined,
            (failure: unknown) => failure,
          );
          assert.ok(error instanceof pg.DatabaseError, drop);
          assert.equal(error.code, "2BP01", drop);
          assert.ok(
            error.detail?.includes(`statistics object st depends on ${what}`),
            error.detail,
          );
          const diagnostics = (
            (await Effect.runPromise(Effect.flip(replay(`${script} ${drop};`)))) as unknown as {
              diagnostics: readonly { code: string; message: string }[];
            }
          ).diagnostics;
          assert.ok(
            diagnostics.some(
              (item) =>
                item.code === "DependentObject" &&
                item.message.includes("statistics object public.st depends on"),
            ),
            JSON.stringify(diagnostics),
          );
          await client.query(`${drop} CASCADE`);
          const left = await client.query("SELECT count(*)::int AS n FROM pg_statistic_ext");
          assert.equal(left.rows[0].n, 0, drop);
          const model = await Effect.runPromise(replay(`${script} ${drop} CASCADE;`));
          assert.equal(model.statistics, undefined, drop);
        }),
    );
  }

  native("statistics: a DROP list drops all or none", () =>
    server.withDatabase(async (client) => {
      await client.query(`${base}CREATE STATISTICS st ON a, b FROM t;`);
      const error = await client.query("DROP STATISTICS st, nope").then(
        () => undefined,
        (failure: unknown) => failure,
      );
      assert.ok(error instanceof pg.DatabaseError);
      assert.equal(error.code, "42704");
      assert.equal((await client.query("SELECT 1 FROM pg_statistic_ext")).rowCount, 1);
      const model = await Effect.runPromise(
        replay(`${base}CREATE STATISTICS st ON a, b FROM t; DROP STATISTICS IF EXISTS st, nope;`),
      );
      assert.equal(model.statistics, undefined);
    }),
  );

  native("statistics: the keys follow the order of the table, and expressions keep theirs", () =>
    server.withDatabase(async (client) => {
      await client.query(`${base}CREATE STATISTICS st ON d, (a + 1), b, (c || 'x') FROM t;`);
      const found = (await client.query("SELECT stxkeys::text AS keys FROM pg_statistic_ext")).rows;
      assert.deepEqual(found, [{ keys: "2 4" }]);
      const model = await Effect.runPromise(
        replay(`${base}CREATE STATISTICS st ON d, (a + 1), b, (c || 'x') FROM t;`),
      );
      const definition = model.statistics![0]!.definition as { columns: string[] };
      assert.deepEqual(definition.columns, ["b", "d"]);
    }),
  );
};
