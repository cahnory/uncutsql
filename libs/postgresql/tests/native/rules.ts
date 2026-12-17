// ADR 0061 Decision 11 against PostgreSQL 18.7: CREATE [OR REPLACE] RULE, ALTER RULE, DROP RULE,
// ENABLE and DISABLE RULE and the "_RETURN" rule. The replay of each script, written back as SQL,
// gives the `pg_rewrite` rows and view definitions the engine gives the script itself; each
// refusal carries PostgreSQL's SQLSTATE and message. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";
import pg from "pg";

import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const base = `CREATE TABLE t (a int, b text); CREATE TABLE log (a int, b text); CREATE TABLE u (a int);
CREATE VIEW v AS SELECT a, b FROM t;
`;

/** Scripts whose rules and views the written-back replay must reproduce. */
const scripts: readonly (readonly [name: string, sql: string])[] = [
  [
    "every event, condition and action",
    `CREATE RULE r1 AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (NEW.a, NEW.b);
     CREATE RULE r2 AS ON UPDATE TO t WHERE NEW.a <> OLD.a DO INSTEAD (UPDATE log SET a = NEW.a WHERE a = OLD.a; DELETE FROM u WHERE a = OLD.a);
     CREATE RULE r3 AS ON DELETE TO t DO ALSO NOTIFY ch, 'x';
     CREATE RULE r9 AS ON DELETE TO u WHERE a > 1 DO ALSO INSERT INTO log VALUES (OLD.a, 'x');
     CREATE RULE r4 AS ON INSERT TO v DO INSTEAD INSERT INTO t VALUES (NEW.a, NEW.b);
     CREATE RULE r5 AS ON INSERT TO u DO INSTEAD NOTHING;
     CREATE RULE r6 AS ON INSERT TO log DO ALSO (SELECT 1; NOTIFY ch);
     CREATE RULE r7 AS ON INSERT TO t DO INSTEAD INSERT INTO log VALUES (1, 'x') RETURNING a, b;
     CREATE RULE r8 AS ON UPDATE TO u DO ALSO WITH x AS (SELECT 1 AS n) INSERT INTO log SELECT n, 'x' FROM x;`,
  ],
  [
    "OR REPLACE and rename",
    `CREATE RULE r AS ON INSERT TO t DO ALSO NOTHING;
     CREATE OR REPLACE RULE r AS ON DELETE TO t DO ALSO INSERT INTO log VALUES (OLD.a, OLD.b);
     CREATE OR REPLACE RULE fresh AS ON DELETE TO u DO INSTEAD NOTHING;
     ALTER RULE r ON t RENAME TO renamed;`,
  ],
  [
    "every state, kept by OR REPLACE",
    `CREATE RULE a AS ON INSERT TO t DO ALSO NOTHING; CREATE RULE b AS ON INSERT TO t DO ALSO NOTHING;
     CREATE RULE c AS ON INSERT TO t DO ALSO NOTHING; CREATE RULE d AS ON INSERT TO t DO ALSO NOTHING;
     ALTER TABLE t DISABLE RULE a; ALTER TABLE t ENABLE REPLICA RULE b; ALTER TABLE t ENABLE ALWAYS RULE c;
     ALTER TABLE t DISABLE RULE d; ALTER TABLE t ENABLE RULE d;
     CREATE OR REPLACE RULE a AS ON UPDATE TO t DO ALSO NOTHING;`,
  ],
  [
    "DROP RULE",
    `CREATE RULE a AS ON INSERT TO t DO NOTHING; CREATE RULE b AS ON INSERT TO t DO NOTHING; CREATE RULE c AS ON INSERT TO t DO NOTHING;
     DROP RULE a ON t; DROP RULE IF EXISTS a ON t; DROP RULE IF EXISTS x ON nope; DROP RULE b ON t CASCADE; DROP RULE c ON t RESTRICT;`,
  ],
  [
    'the "_RETURN" rule replaces a view\'s query and keeps its options',
    `CREATE VIEW w WITH (security_barrier = true) AS SELECT a, b FROM t;
     CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO w DO INSTEAD SELECT a, b FROM t WHERE a > 0;
     CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD SELECT a, b FROM t UNION SELECT a, b FROM log;`,
  ],
  [
    "a table or a view dropped, renamed or moved takes its rules along",
    `CREATE SCHEMA s; CREATE RULE r1 AS ON INSERT TO t DO NOTHING; CREATE RULE r2 AS ON INSERT TO u DO NOTHING;
     CREATE RULE r3 AS ON INSERT TO v DO NOTHING; CREATE RULE r4 AS ON INSERT TO log DO NOTHING;
     ALTER TABLE t RENAME TO t2; ALTER TABLE u SET SCHEMA s; ALTER VIEW v RENAME TO v2; DROP TABLE log;`,
  ],
  [
    "DROP VIEW and DROP SCHEMA … CASCADE drop their rules",
    `CREATE SCHEMA s; CREATE TABLE s.x (a int); CREATE RULE r1 AS ON INSERT TO s.x DO NOTHING;
     CREATE RULE r2 AS ON INSERT TO v DO NOTHING; DROP SCHEMA s CASCADE; DROP VIEW v;`,
  ],
  [
    "a schema rename moves its rules",
    `CREATE SCHEMA s; CREATE TABLE s.x (a int); CREATE RULE r AS ON INSERT TO s.x DO NOTHING; ALTER SCHEMA s RENAME TO s2;`,
  ],
];

const rows = `SELECT c.relnamespace::regnamespace::text AS schema, c.relname AS "table", r.rulename,
  r.ev_type, r.is_instead, r.ev_enabled, pg_get_ruledef(r.oid) AS definition
  FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class
  WHERE r.rulename <> '_RETURN' ORDER BY 1, 2, 3`;
const views = `SELECT c.relnamespace::regnamespace::text AS schema, c.relname, c.reloptions::text,
  regexp_replace(regexp_replace(pg_get_viewdef(c.oid), '\\m\\w+\\.(?=\\w)', '', 'g'), '\\s+', ' ', 'g') AS definition
  FROM pg_class c
  WHERE c.relkind = 'v' AND c.relnamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema')
  ORDER BY 1, 2`;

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
    "ON SELECT on a table",
    "CREATE RULE r AS ON SELECT TO t DO INSTEAD SELECT 1, 'x';",
    "WrongObjectKind",
    "42809",
    'relation "t" cannot have ON SELECT rules',
  ],
  [
    "a sequence",
    "CREATE SEQUENCE sq; CREATE RULE r AS ON INSERT TO sq DO NOTHING;",
    "WrongObjectKind",
    "42809",
    'relation "sq" cannot have rules',
  ],
  [
    "an index",
    "CREATE INDEX ix ON t (a); CREATE RULE r AS ON INSERT TO ix DO NOTHING;",
    "WrongObjectKind",
    "42809",
    'cannot open relation "ix"',
  ],
  [
    "a materialized view",
    "CREATE MATERIALIZED VIEW m AS SELECT a FROM t; CREATE RULE r AS ON INSERT TO m DO NOTHING;",
    "IncompatibleChange",
    "0A000",
    "rules on materialized views are not supported",
  ],
  [
    "a missing relation",
    "CREATE RULE r AS ON INSERT TO nope DO NOTHING;",
    "UndeclaredTable",
    "42P01",
    'relation "nope" does not exist',
    "no earlier CREATE TABLE or CREATE VIEW declares public.nope",
  ],
  [
    "a duplicate",
    "CREATE RULE r AS ON INSERT TO t DO NOTHING; CREATE RULE r AS ON UPDATE TO t DO NOTHING;",
    "DuplicateRule",
    "42710",
    'rule "r" for relation "t" already exists',
  ],
  [
    "a non-view rule named _RETURN",
    'CREATE RULE "_RETURN" AS ON INSERT TO t DO NOTHING;',
    "IncompatibleChange",
    "42P17",
    'non-view rule for "t" must not be named "_RETURN"',
  ],
  [
    "OLD in an INSERT rule",
    "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (OLD.a, 'x');",
    "IncompatibleChange",
    "42P17",
    "ON INSERT rule cannot use OLD",
  ],
  [
    "NEW in a DELETE rule",
    "CREATE RULE r AS ON DELETE TO t DO ALSO INSERT INTO log VALUES (NEW.a, 'x');",
    "IncompatibleChange",
    "42P17",
    "ON DELETE rule cannot use NEW",
  ],
  [
    "OLD in the condition of an INSERT rule",
    "CREATE RULE r AS ON INSERT TO t WHERE OLD.a > 1 DO NOTHING;",
    "UndeclaredColumn",
    "42P01",
    'invalid reference to FROM-clause entry for table "old"',
    "old.a",
  ],
  [
    "an ambiguous column in an UPDATE condition",
    "CREATE RULE r AS ON UPDATE TO t WHERE a > 1 DO NOTHING;",
    "IncompatibleChange",
    "42702",
    'column reference "a" is ambiguous',
  ],
  [
    "a missing column of NEW",
    "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (NEW.nope, 'x');",
    "UndeclaredColumn",
    "42703",
    "column new.nope does not exist",
    "nope",
  ],
  [
    "an unqualified column in an action",
    "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (a, 'x');",
    "UndeclaredColumn",
    "42703",
    'column "a" does not exist',
    "column a is not declared",
  ],
  [
    "NOTIFY with a condition",
    "CREATE RULE r AS ON INSERT TO t WHERE true DO ALSO NOTIFY ch;",
    "IncompatibleChange",
    "42P17",
    "rules with WHERE conditions can only have SELECT, INSERT, UPDATE, or DELETE actions",
  ],
  [
    "a conditional UNION",
    "CREATE RULE r AS ON INSERT TO t WHERE true DO ALSO SELECT 1 UNION SELECT 2;",
    "IncompatibleChange",
    "0A000",
    "conditional UNION/INTERSECT/EXCEPT statements are not implemented",
  ],
  [
    "NEW in a WITH query",
    "CREATE RULE r AS ON INSERT TO t DO ALSO WITH x AS (SELECT NEW.a AS n) INSERT INTO log SELECT n, 'x' FROM x;",
    "IncompatibleChange",
    "0A000",
    "cannot refer to NEW within WITH query",
  ],
  [
    "RETURNING in a non-INSTEAD rule",
    "CREATE RULE r AS ON INSERT TO t DO ALSO INSERT INTO log VALUES (1, 'x') RETURNING a;",
    "IncompatibleChange",
    "0A000",
    "RETURNING lists are not supported in non-INSTEAD rules",
  ],
  [
    "RETURNING in a conditional rule",
    "CREATE RULE r AS ON INSERT TO t WHERE NEW.a > 1 DO INSTEAD INSERT INTO log VALUES (1, 'x') RETURNING a, b;",
    "IncompatibleChange",
    "0A000",
    "RETURNING lists are not supported in conditional rules",
  ],
  [
    "two RETURNING lists",
    "CREATE RULE r AS ON INSERT TO t DO INSTEAD (INSERT INTO log VALUES (1, 'x') RETURNING a, b; INSERT INTO log VALUES (2, 'x') RETURNING a, b);",
    "IncompatibleChange",
    "0A000",
    "cannot have multiple RETURNING lists in a rule",
  ],
  [
    "a RETURNING list that is too short",
    "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO log VALUES (1, 'x') RETURNING a;",
    "IncompatibleChange",
    "42P17",
    "RETURNING list has too few entries",
  ],
  [
    "a RETURNING list that is too long",
    "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO log VALUES (1, 'x') RETURNING a, b, a;",
    "IncompatibleChange",
    "42P17",
    "RETURNING list has too many entries",
  ],
  [
    "a RETURNING entry of another type",
    "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO log VALUES (1, 'x') RETURNING b, a;",
    "IncompatibleChange",
    "42P17",
    `RETURNING list's entry 1 has different type from column "a"`,
  ],
  [
    "a RETURNING entry of another size",
    "CREATE TABLE tv (a varchar(5)); CREATE RULE r AS ON INSERT TO tv DO INSTEAD INSERT INTO tv VALUES ('x') RETURNING a::varchar(3);",
    "IncompatibleChange",
    "42P17",
    `RETURNING list's entry 1 has different size from column "a"`,
  ],
  [
    "a _RETURN list that is too short",
    'CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD SELECT a FROM t;',
    "IncompatibleChange",
    "42P17",
    "SELECT rule's target list has too few entries",
  ],
  [
    "a _RETURN list that is too long",
    'CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD SELECT a, b, a FROM t;',
    "IncompatibleChange",
    "42P17",
    "SELECT rule's target list has too many entries",
  ],
  [
    "a _RETURN column of another name",
    'CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD SELECT a AS c, b FROM t;',
    "IncompatibleChange",
    "42P17",
    `SELECT rule's target entry 1 has different column name from column "a"`,
  ],
  [
    "a _RETURN column of another type",
    'CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD SELECT a::bigint AS a, b FROM t;',
    "IncompatibleChange",
    "42P17",
    `SELECT rule's target entry 1 has different type from column "a"`,
  ],
  [
    "a _RETURN column of another size",
    `CREATE TABLE tv (a varchar(5)); CREATE VIEW w AS SELECT a FROM tv; CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO w DO INSTEAD SELECT a::varchar(3) AS a FROM tv;`,
    "IncompatibleChange",
    "42P17",
    `SELECT rule's target entry 1 has different size from column "a"`,
  ],
  [
    "ON SELECT that is not INSTEAD",
    'CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO ALSO SELECT a, b FROM t;',
    "IncompatibleChange",
    "0A000",
    "rules on SELECT must have action INSTEAD SELECT",
  ],
  [
    "ON SELECT with several actions",
    'CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD (SELECT a, b FROM t; SELECT a, b FROM t);',
    "IncompatibleChange",
    "0A000",
    "multiple actions for rules on SELECT are not implemented",
  ],
  [
    "ON SELECT with a condition",
    'CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v WHERE true DO INSTEAD SELECT a, b FROM t;',
    "IncompatibleChange",
    "0A000",
    "event qualifications are not implemented for rules on SELECT",
  ],
  [
    "ON SELECT with a data-modifying WITH",
    'CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD WITH x AS (DELETE FROM log RETURNING *) SELECT a, b FROM t;',
    "IncompatibleChange",
    "0A000",
    "rules on SELECT must not contain data-modifying statements in WITH",
  ],
  [
    "a second _RETURN without OR REPLACE",
    'CREATE RULE "_RETURN" AS ON SELECT TO v DO INSTEAD SELECT a, b FROM t;',
    "IncompatibleChange",
    "55000",
    '"v" is already a view',
  ],
  [
    "a view rule not named _RETURN",
    "CREATE OR REPLACE RULE r AS ON SELECT TO v DO INSTEAD SELECT a, b FROM t;",
    "IncompatibleChange",
    "42P17",
    'view rule for "v" must be named "_RETURN"',
  ],
  [
    "a rename of a missing rule",
    "ALTER RULE r ON t RENAME TO q;",
    "UndeclaredRule",
    "42704",
    'rule "r" for relation "t" does not exist',
  ],
  [
    "a rename to a taken name",
    "CREATE RULE a AS ON INSERT TO t DO NOTHING; CREATE RULE b AS ON INSERT TO t DO NOTHING; ALTER RULE a ON t RENAME TO b;",
    "DuplicateRule",
    "42710",
    'rule "b" for relation "t" already exists',
  ],
  [
    "a rename to its own name",
    "CREATE RULE a AS ON INSERT TO t DO NOTHING; ALTER RULE a ON t RENAME TO a;",
    "DuplicateRule",
    "42710",
    'rule "a" for relation "t" already exists',
  ],
  [
    "a rename of _RETURN",
    'ALTER RULE "_RETURN" ON v RENAME TO q;',
    "IncompatibleChange",
    "42P17",
    "renaming an ON SELECT rule is not allowed",
  ],
  [
    "a rename to _RETURN",
    'CREATE RULE a AS ON INSERT TO t DO NOTHING; ALTER RULE a ON t RENAME TO "_RETURN";',
    "IncompatibleChange",
    "42P17",
    'non-view rule for "t" must not be named "_RETURN"',
  ],
  [
    "a drop of a missing rule",
    "DROP RULE r ON t;",
    "UndeclaredRule",
    "42704",
    'rule "r" for relation "t" does not exist',
  ],
  [
    "a drop of a missing relation",
    "DROP RULE r ON nope;",
    "UndeclaredTable",
    "42P01",
    'relation "nope" does not exist',
    "no earlier CREATE TABLE or CREATE VIEW declares public.nope",
  ],
  [
    "a drop of _RETURN",
    'DROP RULE "_RETURN" ON v;',
    "DependentObject",
    "2BP01",
    "cannot drop rule _RETURN on view v because view v requires it",
  ],
  [
    "a drop of _RETURN with IF EXISTS and CASCADE",
    'DROP RULE IF EXISTS "_RETURN" ON v CASCADE;',
    "DependentObject",
    "2BP01",
    "cannot drop rule _RETURN on view v because view v requires it",
  ],
  [
    "a state of a missing rule",
    "ALTER TABLE t DISABLE RULE r;",
    "UndeclaredRule",
    "42704",
    'rule "r" for relation "t" does not exist',
  ],
  [
    "a state of a rule of a view",
    'ALTER TABLE v DISABLE RULE "_RETURN";',
    "AlterTableTargetNotTable",
    "42809",
    'ALTER action DISABLE RULE cannot be performed on relation "v"',
    "targets a view, not a table",
  ],
];

export const ruleTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql] of scripts) {
    native(`rules: ${name}, replayed and written back, match the catalog`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${base}${sql}`);
        await Effect.runPromise(replay(`${base}${sql}`));
        const written = await throughModel(`${base}${sql}`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          for (const query of [rows, views]) {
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
    native(`rules: ${name} is refused as PostgreSQL refuses it`, () =>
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
    "rules: the states ENABLE, REPLICA, ALWAYS and DISABLE are the engine's, on every kind of table",
    () =>
      server.withDatabase(async (client) => {
        await client.query(
          `${base} CREATE TABLE p (a int) PARTITION BY RANGE (a); CREATE TEMP TABLE tt (a int);
         CREATE RULE r AS ON UPDATE TO t DO ALSO NOTHING; CREATE RULE r AS ON UPDATE TO p DO ALSO NOTHING;
         CREATE RULE r AS ON UPDATE TO tt DO ALSO NOTHING;`,
        );
        for (const [mode, state] of [
          ["DISABLE", "D"],
          ["ENABLE REPLICA", "R"],
          ["ENABLE ALWAYS", "A"],
          ["ENABLE", "O"],
        ] as const) {
          for (const table of ["t", "p", "tt"]) {
            await client.query(`ALTER TABLE ${table} ${mode} RULE r`);
            const found = await client.query(
              "SELECT ev_enabled FROM pg_rewrite WHERE ev_class = $1::regclass AND rulename = 'r'",
              [table],
            );
            assert.equal(found.rows[0].ev_enabled, state, `${table} ${mode}`);
          }
        }
        for (const relation of ["v", "m"]) {
          await client
            .query("CREATE MATERIALIZED VIEW m AS SELECT a FROM t")
            .catch(() => undefined);
          const error = await client.query(`ALTER TABLE ${relation} DISABLE RULE "_RETURN"`).then(
            () => undefined,
            (failure: unknown) => failure,
          );
          assert.ok(error instanceof pg.DatabaseError);
          assert.equal(error.code, "42809", relation);
        }
      }),
  );
};
