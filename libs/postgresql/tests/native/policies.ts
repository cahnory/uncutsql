// ADR 0061 Decision 12 against PostgreSQL 18.7: CREATE POLICY, ALTER POLICY and DROP POLICY. The
// replay of each script, written back as SQL, gives the `pg_policy` rows and dependencies the
// engine gives the script itself; each refusal carries PostgreSQL's SQLSTATE and message.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";
import pg from "pg";

import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

/** Roles are cluster-wide: created once, kept by the cluster. */
const roles = ["pol_a", "pol_b", "pol_c"]
  .map(
    (role) => `DO $$ BEGIN CREATE ROLE ${role}; EXCEPTION WHEN duplicate_object THEN NULL; END $$;`,
  )
  .join(" ");

const base = `CREATE TABLE t (a int, b text); CREATE TABLE u (a int, c int);
CREATE TABLE src (a int); CREATE VIEW v AS SELECT a FROM src; CREATE SEQUENCE sq;
CREATE FUNCTION f(int) RETURNS int LANGUAGE sql IMMUTABLE RETURN $1;
`;

/** Scripts whose policies the written-back replay must reproduce. */
const scripts: readonly (readonly [name: string, sql: string])[] = [
  [
    "every command, kind, role list and expression",
    `CREATE POLICY p1 ON t;
     CREATE POLICY p2 ON t AS RESTRICTIVE FOR SELECT TO pol_b, pol_a USING (a > 1);
     CREATE POLICY p3 ON t FOR INSERT TO pol_a WITH CHECK (b = 'x');
     CREATE POLICY p4 ON t AS PERMISSIVE FOR UPDATE USING (f(a) > 0) WITH CHECK (t.a IN (SELECT a FROM u));
     CREATE POLICY p5 ON t FOR DELETE TO PUBLIC USING (public.t.a > 0);
     CREATE POLICY p6 ON t FOR ALL TO pol_a, pol_a, PUBLIC USING (true) WITH CHECK (true);
     CREATE POLICY p7 ON u TO current_role, current_user, session_user;
     CREATE POLICY p8 ON u TO CURRENT_USER, pol_c, "public";
     CREATE POLICY p9 ON u TO "pol_c", POL_B;`,
  ],
  [
    "ALTER POLICY replaces only the parts it names",
    `CREATE POLICY p ON t AS RESTRICTIVE FOR UPDATE TO pol_a USING (a > 1) WITH CHECK (a > 0);
     ALTER POLICY p ON t USING (a > 2);
     ALTER POLICY p ON t WITH CHECK (b = 'y');
     ALTER POLICY p ON t TO pol_b, pol_c;
     ALTER POLICY p ON t;
     CREATE POLICY q ON t TO pol_a;
     ALTER POLICY q ON t TO PUBLIC;
     CREATE POLICY r ON t TO pol_a;
     ALTER POLICY r ON t TO pol_b, PUBLIC;
     CREATE POLICY s ON t FOR INSERT;
     ALTER POLICY s ON t WITH CHECK (a > 1);
     CREATE POLICY w ON t FOR DELETE;
     ALTER POLICY w ON t USING (a > 1);`,
  ],
  [
    "rename and DROP POLICY",
    `CREATE POLICY a ON t; CREATE POLICY b ON t; CREATE POLICY c ON t; CREATE POLICY a ON u;
     ALTER POLICY a ON t RENAME TO z; DROP POLICY b ON t; DROP POLICY IF EXISTS b ON t;
     DROP POLICY IF EXISTS x ON nope; DROP POLICY c ON t CASCADE; DROP POLICY a ON u RESTRICT;`,
  ],
  [
    "a table dropped, renamed or moved takes its policies along",
    `CREATE SCHEMA s; CREATE TABLE s.x (a int); CREATE TABLE y (a int);
     CREATE POLICY p1 ON t USING (a > 0); CREATE POLICY p2 ON s.x USING (x.a > 0);
     CREATE POLICY p3 ON y USING (a > 0);
     ALTER TABLE t RENAME TO t2; ALTER TABLE t2 RENAME COLUMN a TO a2; ALTER TABLE s.x SET SCHEMA public;
     DROP TABLE y; ALTER SCHEMA s RENAME TO s2;`,
  ],
  [
    "a schema rename moves its policies",
    `CREATE SCHEMA s; CREATE TABLE s.x (a int); CREATE POLICY p ON s.x USING (a IN (SELECT a FROM s.x));
     ALTER SCHEMA s RENAME TO s2;`,
  ],
  [
    "renames and moves of what an expression reads rewrite the stored policy",
    `CREATE SCHEMA s; CREATE TABLE x (a int, b int); CREATE VIEW w AS SELECT a FROM u;
     CREATE TYPE mood AS ENUM ('a', 'b'); CREATE DOMAIN dom AS int;
     CREATE POLICY p1 ON t USING (t.a IN (SELECT x.a FROM x) AND f(a) > 0 AND a IN (SELECT a FROM w)
       AND NULL::mood IS NULL AND NULL::dom IS NULL AND (SELECT last_value FROM sq) > 0);
     ALTER TABLE x RENAME TO x2; ALTER TABLE x2 RENAME COLUMN a TO c; ALTER TABLE x2 SET SCHEMA s;
     ALTER VIEW w RENAME TO w2; ALTER VIEW w2 SET SCHEMA s; ALTER VIEW s.w2 RENAME COLUMN a TO c;
     ALTER SEQUENCE sq RENAME TO sq2; ALTER SEQUENCE sq2 SET SCHEMA s;
     ALTER FUNCTION f(int) RENAME TO g; ALTER FUNCTION g(int) SET SCHEMA s;
     ALTER TYPE mood RENAME TO feel; ALTER TYPE feel SET SCHEMA s;
     ALTER DOMAIN dom RENAME TO d2; ALTER DOMAIN d2 SET SCHEMA s;
     ALTER TABLE t RENAME COLUMN a TO a3; ALTER TABLE t RENAME TO t2; ALTER SCHEMA s RENAME TO s2;`,
  ],
  [
    "an enum label renamed in an expression",
    `CREATE TYPE mood AS ENUM ('a', 'b'); CREATE TABLE m (x mood);
     CREATE POLICY p ON m USING (x = 'a'); ALTER TYPE mood RENAME VALUE 'a' TO 'c';`,
  ],
  [
    "CASCADE drops the policies that read what goes",
    `CREATE TABLE x (a int, b int); CREATE TABLE y (a int, b int); CREATE SCHEMA s; CREATE TABLE s.z (a int);
     CREATE TYPE mood AS ENUM ('a'); CREATE DOMAIN dom AS int;
     CREATE POLICY p1 ON t USING (a IN (SELECT a FROM x));
     CREATE POLICY p2 ON t USING ((SELECT last_value FROM sq) > 0);
     CREATE POLICY p3 ON t USING (a IN (SELECT a FROM v));
     CREATE POLICY p4 ON t USING (f(a) > 0);
     CREATE POLICY p5 ON t USING (NULL::mood IS NULL);
     CREATE POLICY p6 ON t USING (NULL::dom IS NULL);
     CREATE POLICY p7 ON u USING (c IN (SELECT a FROM y));
     CREATE POLICY p8 ON u USING (c IN (SELECT a FROM s.z));
     CREATE POLICY keep ON u;
     DROP TABLE x CASCADE; DROP SEQUENCE sq CASCADE; DROP VIEW v CASCADE; DROP FUNCTION f(int) CASCADE;
     DROP TYPE mood CASCADE; DROP DOMAIN dom CASCADE; ALTER TABLE y DROP COLUMN a CASCADE; DROP SCHEMA s CASCADE;`,
  ],
];

/** The policies, with their roles as a sorted set, and the expressions as PostgreSQL prints them. */
const rows = `SELECT c.relnamespace::regnamespace::text AS schema, c.relname AS "table", p.polname,
  p.polcmd, p.polpermissive,
  (SELECT array_agg(DISTINCT r ORDER BY r) FROM unnest(p.polroles::regrole[]::text[]) r) AS roles,
  pg_get_expr(p.polqual, p.polrelid) AS using, pg_get_expr(p.polwithcheck, p.polrelid) AS check
  FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid ORDER BY 1, 2, 3`;
/** What each policy depends on (`pg_depend`), described by name so that OIDs do not matter. */
const depends = `SELECT c.relnamespace::regnamespace::text AS schema, c.relname AS "table", p.polname,
  pg_describe_object(d.refclassid, d.refobjid, d.refobjsubid) AS referenced, d.deptype
  FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
  JOIN pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid
  WHERE c.relnamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema')
  ORDER BY 1, 2, 3, 4, 5`;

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
  ["a view", "CREATE POLICY p ON v;", "WrongObjectKind", "42809", '"v" is not a table'],
  [
    "a materialized view",
    "CREATE MATERIALIZED VIEW m AS SELECT a FROM t; CREATE POLICY p ON m;",
    "WrongObjectKind",
    "42809",
    '"m" is not a table',
  ],
  ["a sequence", "CREATE POLICY p ON sq;", "WrongObjectKind", "42809", '"sq" is not a table'],
  [
    "a missing table",
    "CREATE POLICY p ON nope;",
    "UndeclaredTable",
    "42P01",
    'relation "nope" does not exist',
    "no earlier CREATE TABLE declares public.nope",
  ],
  [
    "a missing table in ALTER POLICY",
    "ALTER POLICY p ON nope RENAME TO q;",
    "UndeclaredTable",
    "42P01",
    'relation "nope" does not exist',
    "no earlier CREATE TABLE declares public.nope",
  ],
  [
    "a missing table in DROP POLICY",
    "DROP POLICY p ON nope;",
    "UndeclaredTable",
    "42P01",
    'relation "nope" does not exist',
    "no earlier CREATE TABLE declares public.nope",
  ],
  [
    "a duplicate",
    "CREATE POLICY p ON t; CREATE POLICY p ON t;",
    "DuplicatePolicy",
    "42710",
    'policy "p" for table "t" already exists',
  ],
  [
    "a rename onto a taken name",
    "CREATE POLICY p ON t; CREATE POLICY q ON t; ALTER POLICY p ON t RENAME TO q;",
    "DuplicatePolicy",
    "42710",
    'policy "q" for table "t" already exists',
  ],
  [
    "a rename onto its own name",
    "CREATE POLICY p ON t; ALTER POLICY p ON t RENAME TO p;",
    "DuplicatePolicy",
    "42710",
    'policy "p" for table "t" already exists',
  ],
  [
    "ALTER POLICY of a missing policy",
    "ALTER POLICY p ON t RENAME TO q;",
    "UndeclaredPolicy",
    "42704",
    'policy "p" for table "t" does not exist',
  ],
  [
    "ALTER POLICY of a missing policy, with a clause",
    "ALTER POLICY p ON t USING (true);",
    "UndeclaredPolicy",
    "42704",
    'policy "p" for table "t" does not exist',
  ],
  [
    "DROP POLICY of a missing policy",
    "DROP POLICY p ON t;",
    "UndeclaredPolicy",
    "42704",
    'policy "p" for table "t" does not exist',
  ],
  [
    "USING added to an INSERT policy",
    "CREATE POLICY p ON t FOR INSERT; ALTER POLICY p ON t USING (true);",
    "IncompatibleChange",
    "42601",
    "only WITH CHECK expression allowed for INSERT",
  ],
  [
    "WITH CHECK added to a SELECT policy",
    "CREATE POLICY p ON t FOR SELECT; ALTER POLICY p ON t WITH CHECK (true);",
    "IncompatibleChange",
    "42601",
    "only USING expression allowed for SELECT, DELETE",
  ],
  [
    "WITH CHECK added to a DELETE policy",
    "CREATE POLICY p ON t FOR DELETE; ALTER POLICY p ON t WITH CHECK (true);",
    "IncompatibleChange",
    "42601",
    "only USING expression allowed for SELECT, DELETE",
  ],
  [
    "an aggregate",
    "CREATE POLICY p ON t USING (sum(a) > 1);",
    "IncompatibleChange",
    "42803",
    "aggregate functions are not allowed in policy expressions",
  ],
  [
    "a window function",
    "CREATE POLICY p ON t USING (row_number() OVER () > 1);",
    "IncompatibleChange",
    "42P20",
    "window functions are not allowed in policy expressions",
  ],
  [
    "a set-returning function",
    "CREATE POLICY p ON t USING (generate_series(1, 2) > 1);",
    "SetReturningFunctionCall",
    "0A000",
    "set-returning functions are not allowed in policy expressions",
  ],
  [
    "an unknown column",
    "CREATE POLICY p ON t USING (zz > 1);",
    "UndeclaredColumn",
    "42703",
    'column "zz" does not exist',
    "zz",
  ],
  [
    "a missing role is not checked, but a missing table in a subquery is",
    "CREATE POLICY p ON t USING (a IN (SELECT a FROM nope));",
    "UndeclaredTable",
    "42P01",
    'relation "nope" does not exist',
    "nope",
  ],
  [
    "OLD in an expression",
    "CREATE POLICY p ON t USING (old.a > 1);",
    "UndeclaredColumn",
    "42P01",
    'missing FROM-clause entry for table "old"',
    "old.a",
  ],
];

/** What an expression reads and the drop that PostgreSQL refuses because of it. */
const dependents: readonly (readonly [name: string, using: string, drop: string, what: string])[] =
  [
    ["a table read", "a IN (SELECT a FROM u)", "DROP TABLE u", "table u"],
    ["a view read", "a IN (SELECT a FROM v)", "DROP VIEW v", "view v"],
    ["a sequence read", "(SELECT last_value FROM sq) > 0", "DROP SEQUENCE sq", "sequence sq"],
    ["a function called", "f(a) > 0", "DROP FUNCTION f(int)", "function f(integer)"],
    [
      "a column of another table",
      "a IN (SELECT c FROM u)",
      "ALTER TABLE u DROP COLUMN c",
      "column c of table u",
    ],
    ["a column of its own table", "b > 'x'", "ALTER TABLE t DROP COLUMN b", "column b of table t"],
  ];

export const policyTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql] of scripts) {
    native(`policies: ${name}, replayed and written back, match the catalog`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${roles} ${base}${sql}`);
        await Effect.runPromise(replay(`${base}${sql}`));
        const written = await throughModel(`${base}${sql}`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          for (const query of [rows, depends]) {
            assert.deepEqual(
              (await other.query(query)).rows,
              (await client.query(query)).rows,
              written,
            );
          }
        });
      }),
    );
  }

  for (const [name, sql, code, sqlstate, message, ours = message] of refusals) {
    native(`policies: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        const error = await client.query(`${roles} ${base}${sql}`).then(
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
    "policies: USING on INSERT and WITH CHECK on SELECT and DELETE fail to parse as in PostgreSQL",
    () =>
      server.withDatabase(async (client) => {
        await client.query(`${roles} ${base}`);
        for (const [sql, message] of [
          [
            "CREATE POLICY p ON t FOR INSERT USING (true)",
            "only WITH CHECK expression allowed for INSERT",
          ],
          [
            "CREATE POLICY p ON t FOR SELECT WITH CHECK (true)",
            "WITH CHECK cannot be applied to SELECT or DELETE",
          ],
          [
            "CREATE POLICY p ON t FOR DELETE WITH CHECK (true)",
            "WITH CHECK cannot be applied to SELECT or DELETE",
          ],
        ] as const) {
          const error = await client.query(sql).then(
            () => undefined,
            (failure: unknown) => failure,
          );
          assert.ok(error instanceof pg.DatabaseError, sql);
          assert.equal(error.code, "42601");
          assert.equal(error.message, message);
          const ours = await Effect.runPromise(Effect.flip(replay(`${base}${sql}`)));
          assert.ok(JSON.stringify(ours).includes(message), JSON.stringify(ours));
        }
      }),
  );

  for (const [name, using, drop, what] of dependents) {
    native(
      `policies: ${name} holds back its drop and CASCADE drops the policy, as in PostgreSQL`,
      () =>
        server.withDatabase(async (client) => {
          const script = `${base}ALTER TABLE u ADD COLUMN d int; CREATE POLICY p ON t USING (${using});`;
          await client.query(`${roles} ${script}`);
          const error = await client.query(drop).then(
            () => undefined,
            (failure: unknown) => failure,
          );
          assert.ok(error instanceof pg.DatabaseError, drop);
          assert.equal(error.code, "2BP01", drop);
          assert.ok(error.detail?.includes(`policy p on table t depends on ${what}`), error.detail);
          const diagnostics = (
            (await Effect.runPromise(Effect.flip(replay(`${script} ${drop};`)))) as unknown as {
              diagnostics: readonly { code: string; message: string }[];
            }
          ).diagnostics;
          assert.ok(
            diagnostics.some(
              (item) =>
                item.code === "DependentObject" &&
                item.message.includes("policy p on table public.t depends on"),
            ),
            JSON.stringify(diagnostics),
          );
          await client.query(`${drop} CASCADE`);
          const left = await client.query("SELECT count(*)::int AS n FROM pg_policy");
          assert.equal(left.rows[0].n, 0, drop);
        }),
    );
  }

  native("policies: dropping the table drops its policies", () =>
    server.withDatabase(async (client) => {
      const sql = `${base}CREATE POLICY p ON u USING (c > 1); CREATE POLICY q ON t; DROP TABLE u;`;
      await client.query(`${roles} ${sql}`);
      assert.deepEqual(
        (await client.query("SELECT polname FROM pg_policy")).rows.map((row) => row.polname),
        ["q"],
      );
      const model = await Effect.runPromise(replay(sql));
      assert.deepEqual(
        model.policies?.map((item) => item.name),
        ["q"],
      );
    }),
  );

  native("policies: a retype of a column a policy reads is refused as PostgreSQL refuses it", () =>
    server.withDatabase(async (client) => {
      const setup = `CREATE TABLE t (a int, b text); CREATE TABLE u (a int);
        CREATE POLICY p ON t USING (a > 0) WITH CHECK (b = 'x' AND a IN (SELECT a FROM u));`;
      await client.query(setup);
      for (const change of [
        "ALTER TABLE t ALTER COLUMN a TYPE bigint",
        "ALTER TABLE t ALTER COLUMN b TYPE varchar",
        "ALTER TABLE u ALTER COLUMN a TYPE bigint",
      ]) {
        const error = await client.query(change).then(
          () => undefined,
          (failure: unknown) => failure,
        );
        assert.ok(error instanceof pg.DatabaseError, change);
        assert.equal(error.code, "0A000", change);
        assert.ok(
          error.message.includes("cannot alter type of a column used in a policy definition"),
          error.message,
        );
        const diagnostics = (
          (await Effect.runPromise(Effect.flip(replay(`${setup} ${change};`)))) as unknown as {
            diagnostics: readonly { code: string; message: string }[];
          }
        ).diagnostics;
        assert.ok(
          diagnostics.some(
            (item) =>
              item.code === "IncompatibleChange" &&
              item.message.includes("cannot alter type of a column used in a policy definition"),
          ),
          JSON.stringify(diagnostics),
        );
      }
    }),
  );

  native('policies: a list of roles with PUBLIC is PUBLIC, and a quoted "public" too', () =>
    server.withDatabase(async (client) => {
      await client.query(
        `${roles} ${base}CREATE POLICY a ON t TO pol_a, PUBLIC; CREATE POLICY b ON t TO "public"; CREATE POLICY c ON t TO pol_a, pol_a;`,
      );
      const found = (
        await client.query(
          "SELECT polname, polroles::regrole[]::text AS roles FROM pg_policy ORDER BY 1",
        )
      ).rows;
      assert.deepEqual(
        found.map((row) => row.roles),
        ["{-}", "{-}", "{pol_a,pol_a}"],
      );
      const model = await Effect.runPromise(
        replay(
          `${base}CREATE POLICY a ON t TO pol_a, PUBLIC; CREATE POLICY b ON t TO "public"; CREATE POLICY c ON t TO pol_a, pol_a;`,
        ),
      );
      assert.deepEqual(
        model.policies?.map((item) => (item.definition as { roles?: unknown }).roles),
        [undefined, undefined, ["pol_a"]],
      );
    }),
  );
};
