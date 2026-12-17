// CREATE VIEW options, check options, OR REPLACE, temporary and recursive views against PostgreSQL
// 18.7 (ADR 0061 Decisions 3 and 4.2, PGO-04-1): each refusal of the replay is PostgreSQL's, with
// its SQLSTATE and message, and the forms it accepts leave the options it stores. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const setup = "CREATE TABLE t (a integer, b text, c varchar(3));\n";

/** The statements PostgreSQL refuses: setup, last statement, SQLSTATE, replay code, message. */
const refusals: readonly (readonly [string, string, string, string, string])[] = [
  [
    "",
    "CREATE VIEW v WITH (foo = 1) AS SELECT a FROM t",
    "22023",
    "IncompatibleChange",
    'unrecognized parameter "foo"',
  ],
  [
    "",
    "CREATE VIEW v WITH (foo.x = 1) AS SELECT a FROM t",
    "22023",
    "IncompatibleChange",
    'unrecognized parameter namespace "foo"',
  ],
  [
    "",
    "CREATE VIEW v WITH (check_option = bad) AS SELECT a FROM t",
    "22023",
    "IncompatibleChange",
    'invalid value for enum option "check_option": bad',
  ],
  [
    "",
    "CREATE VIEW v WITH (check_option) AS SELECT a FROM t",
    "22023",
    "IncompatibleChange",
    'invalid value for enum option "check_option": true',
  ],
  [
    "",
    "CREATE VIEW v WITH (security_barrier = maybe) AS SELECT a FROM t",
    "22023",
    "IncompatibleChange",
    'invalid value for boolean option "security_barrier": maybe',
  ],
  [
    "",
    "CREATE VIEW v WITH (security_invoker, security_invoker) AS SELECT a FROM t",
    "22023",
    "IncompatibleChange",
    'parameter "security_invoker" specified more than once',
  ],
  [
    "",
    "CREATE VIEW v WITH (check_option = local) AS SELECT a FROM t WITH CHECK OPTION",
    "22023",
    "IncompatibleChange",
    'parameter "check_option" specified more than once',
  ],
  [
    "",
    "CREATE VIEW v AS SELECT 1 AS a WITH CHECK OPTION",
    "0A000",
    "IncompatibleChange",
    "WITH CHECK OPTION is supported only on automatically updatable views",
  ],
  [
    "",
    "CREATE VIEW v AS SELECT a, count(*) FROM t GROUP BY a WITH LOCAL CHECK OPTION",
    "0A000",
    "IncompatibleChange",
    "WITH CHECK OPTION is supported only on automatically updatable views",
  ],
  [
    "",
    "CREATE VIEW v AS SELECT 1 AS x FROM t WITH CHECK OPTION",
    "0A000",
    "IncompatibleChange",
    "WITH CHECK OPTION is supported only on automatically updatable views",
  ],
  [
    "",
    "CREATE VIEW v AS SELECT a::bigint FROM t WITH CHECK OPTION",
    "0A000",
    "IncompatibleChange",
    "WITH CHECK OPTION is supported only on automatically updatable views",
  ],
  [
    "CREATE MATERIALIZED VIEW m AS SELECT a FROM t;",
    "CREATE VIEW v AS SELECT a FROM m WITH CHECK OPTION",
    "0A000",
    "IncompatibleChange",
    "WITH CHECK OPTION is supported only on automatically updatable views",
  ],
  [
    "CREATE VIEW v AS SELECT a, b FROM t;",
    "CREATE OR REPLACE VIEW v AS SELECT a FROM t",
    "42P16",
    "IncompatibleChange",
    "cannot drop columns from view",
  ],
  [
    "CREATE VIEW v AS SELECT a, b FROM t;",
    "CREATE OR REPLACE VIEW v AS SELECT b, a FROM t",
    "42P16",
    "IncompatibleChange",
    'cannot change name of view column "a" to "b"',
  ],
  [
    "CREATE VIEW v AS SELECT a, b FROM t;",
    "CREATE OR REPLACE VIEW v (x, y) AS SELECT a, b FROM t",
    "42P16",
    "IncompatibleChange",
    'cannot change name of view column "a" to "x"',
  ],
  [
    "CREATE VIEW v AS SELECT a, b FROM t;",
    "CREATE OR REPLACE VIEW v AS SELECT a::bigint AS a, b FROM t",
    "42P16",
    "IncompatibleChange",
    'cannot change data type of view column "a" from integer to bigint',
  ],
  [
    "CREATE VIEW v AS SELECT a, b FROM t;",
    "CREATE OR REPLACE VIEW v AS SELECT a, b::varchar(3) FROM t",
    "42P16",
    "IncompatibleChange",
    'cannot change data type of view column "b" from text to character varying(3)',
  ],
  [
    "CREATE VIEW v AS SELECT a, c FROM t;",
    "CREATE OR REPLACE VIEW v AS SELECT a, c::varchar(5) FROM t",
    "42P16",
    "IncompatibleChange",
    'cannot change data type of view column "c" from character varying(3) to character varying(5)',
  ],
  [
    "CREATE MATERIALIZED VIEW v AS SELECT a FROM t;",
    "CREATE OR REPLACE VIEW v AS SELECT a FROM t",
    "42809",
    "WrongObjectKind",
    '"v" is not a view',
  ],
  [
    "",
    "CREATE OR REPLACE VIEW t AS SELECT 1 AS a",
    "42809",
    "WrongObjectKind",
    '"t" is not a view',
  ],
  [
    "CREATE SEQUENCE s;",
    "CREATE OR REPLACE VIEW s AS SELECT 1 AS a",
    "42809",
    "WrongObjectKind",
    '"s" is not a view',
  ],
  [
    "CREATE TEMP TABLE tt (a integer);",
    "CREATE MATERIALIZED VIEW m AS SELECT a FROM tt",
    "0A000",
    "IncompatibleChange",
    "materialized views must not use temporary tables or views",
  ],
  [
    "CREATE TEMP TABLE tt (a integer);",
    "CREATE VIEW public.v AS SELECT a FROM tt",
    "42P16",
    "IncompatibleChange",
    "cannot create temporary relation in non-temporary schema",
  ],
  [
    "",
    "CREATE TEMP VIEW public.v AS SELECT a FROM t",
    "42P16",
    "IncompatibleChange",
    "cannot create temporary relation in non-temporary schema",
  ],
  [
    "CREATE TEMP VIEW tv AS SELECT 1 AS a;",
    "DROP TABLE tv",
    "42809",
    "WrongObjectKind",
    '"tv" is not a table',
  ],
  [
    "CREATE TEMP TABLE tt (a integer);",
    "DROP VIEW tt",
    "42809",
    "WrongObjectKind",
    '"tt" is not a view',
  ],
  [
    "CREATE TEMP VIEW tv AS SELECT 1 AS a;",
    "DROP MATERIALIZED VIEW tv",
    "42809",
    "WrongObjectKind",
    '"tv" is not a materialized view',
  ],
  [
    "",
    "CREATE RECURSIVE VIEW v (a, b) AS SELECT 1 AS x",
    "42P10",
    "IncompatibleChange",
    'WITH query "v" has 1 columns available but 2 columns specified',
  ],
];

const replay = (sql: string) =>
  Effect.flatMap(dialect.parse(`${setup}${sql}`), (ast) => dialect.toDatabaseSchema(ast));

export const viewFormTests = (native: Native, server: NativeServer): void => {
  native("the refusals of CREATE VIEW forms are PostgreSQL's, with its SQLSTATE and message", () =>
    server.withDatabase(async (client) => {
      for (const [before, sql, state, code, message] of refusals) {
        await client.query("BEGIN");
        await client.query(`${setup}${before}`);
        const error = await client.query(sql).then(
          () => undefined,
          (failure: { code?: string; message: string }) => failure,
        );
        await client.query("ROLLBACK");
        assert.equal(error?.code, state, sql);
        assert.ok(error?.message.includes(message), `${sql}: ${error?.message}`);
        const found = await Effect.runPromise(Effect.flip(replay(`${before}\n${sql};`))).then(
          (failure) => (failure as SchemaDiffError).diagnostics,
        );
        assert.equal(found[0]?.code, code, sql);
        assert.ok(found[0]?.message.includes(message), `${sql}: ${found[0]?.message}`);
      }
    }),
  );

  native("the options and check option a view stores are the ones the replay keeps", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      const cases: readonly (readonly [string, readonly string[] | null])[] = [
        [
          "CREATE VIEW v1 WITH (check_option = LOCAL, security_invoker = off) AS SELECT a FROM t",
          ["check_option=local", "security_invoker=off"],
        ],
        ["CREATE VIEW v2 AS SELECT a FROM t WITH CHECK OPTION", ["check_option=cascaded"]],
        [
          "CREATE VIEW v3 WITH (security_barrier, toast.x = 1) AS SELECT a FROM t",
          ["security_barrier=true"],
        ],
        ["CREATE OR REPLACE VIEW v3 AS SELECT a, b FROM t", null],
        [
          "CREATE RECURSIVE VIEW v4 (n) AS SELECT 1 UNION ALL SELECT n + 1 FROM v4 WHERE n < 3",
          null,
        ],
      ];
      for (const [sql, stored] of cases) {
        await client.query(sql);
        const name = /VIEW (\w+)/.exec(sql.replace(/OR REPLACE|RECURSIVE/g, ""))![1]!;
        const [[found]] = (await values(
          client,
          `SELECT reloptions FROM pg_class WHERE relname = '${name}'`,
        )) as [[string[] | null]];
        assert.deepEqual(found, stored, sql);
      }
      // Replacing a view keeps its column defaults and comments.
      await client.query("ALTER VIEW v1 ALTER a SET DEFAULT 5");
      await client.query("COMMENT ON COLUMN v1.a IS 'kept'");
      await client.query("CREATE OR REPLACE VIEW v1 AS SELECT a, b FROM t");
      assert.deepEqual(
        await values(client, "SELECT adnum FROM pg_attrdef WHERE adrelid = 'v1'::regclass"),
        [[1]],
      );
      assert.deepEqual(
        await values(
          client,
          "SELECT objsubid, description FROM pg_description WHERE objoid = 'v1'::regclass",
        ),
        [[1, "kept"]],
      );
      // A view that reads a temporary table is a temporary view; the recursive one reads as written.
      await client.query("CREATE TEMP TABLE tt (a integer)");
      await client.query("CREATE VIEW vt AS SELECT a FROM tt");
      assert.deepEqual(
        await values(client, "SELECT relpersistence FROM pg_class WHERE relname = 'vt'"),
        [["t"]],
      );
      assert.deepEqual(await values(client, "SELECT * FROM v4 ORDER BY n"), [[1], [2], [3]]);
    }),
  );
};
