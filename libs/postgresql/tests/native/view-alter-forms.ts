// ALTER VIEW and DROP VIEW lists against PostgreSQL 18.7 (ADR 0061 Decision 3.5, PGO-04-2): the
// refusals of the replay are PostgreSQL's, with its SQLSTATE (and its message where the replay
// words one the same way), and the catalog after each form is what the model keeps. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { withRoles } from "../declared-roles.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const setup = `CREATE TABLE t (a integer, b text);
CREATE VIEW v AS SELECT a, b FROM t;
CREATE VIEW w AS SELECT a FROM t;
CREATE SCHEMA s;
`;

/**
 * The statements PostgreSQL refuses: setup, statement, SQLSTATE, replay code, the message both
 * give and, when the replay words it differently, the replay's.
 */
const refusals: readonly (readonly [string, string, string, string, string, string?])[] = [
  ["", "ALTER VIEW t RENAME TO x", "42809", "WrongObjectKind", '"t" is not a view'],
  [
    "CREATE MATERIALIZED VIEW m AS SELECT a FROM t;",
    "ALTER VIEW m RENAME TO x",
    "42809",
    "WrongObjectKind",
    '"m" is not a view',
  ],
  ["", "ALTER VIEW v RENAME TO w", "42P07", "RelationNameCollision", 'relation "w" already exists'],
  [
    "CREATE TABLE s.v (a integer);",
    "ALTER VIEW v SET SCHEMA s",
    "42P07",
    "RelationNameCollision",
    'relation "v" already exists in schema "s"',
  ],
  [
    "",
    "ALTER VIEW v RENAME a TO b",
    "42701",
    "DuplicateColumn",
    'column "b" of relation "v" already exists',
  ],
  ["", "ALTER VIEW v RENAME z TO y", "42703", "UndeclaredColumn", 'column "z" does not exist'],
  [
    "",
    "ALTER VIEW v ALTER z SET DEFAULT 1",
    "42703",
    "UndeclaredColumn",
    'column "z" of relation "v" does not exist',
  ],
  [
    "",
    "ALTER VIEW v SET (fillfactor = 10)",
    "22023",
    "IncompatibleChange",
    'unrecognized parameter "fillfactor"',
  ],
  [
    "",
    "ALTER VIEW v SET (security_barrier, security_barrier)",
    "22023",
    "IncompatibleChange",
    'parameter "security_barrier" specified more than once',
  ],
  [
    "",
    "ALTER VIEW v RESET (security_barrier = true)",
    "42601",
    "IncompatibleChange",
    "RESET must not include values for parameters",
  ],
  [
    "CREATE VIEW g AS SELECT DISTINCT a FROM t;",
    "ALTER VIEW g SET (check_option = local)",
    "0A000",
    "IncompatibleChange",
    "WITH CHECK OPTION is supported only on automatically updatable views",
  ],
  [
    "",
    "DROP VIEW t",
    "42809",
    "WrongObjectKind",
    "is not a view",
    "public.t is a table, not a view",
  ],
  [
    "CREATE VIEW x AS SELECT a FROM v;",
    "DROP VIEW v",
    "2BP01",
    "DependentObject",
    "other objects depend on it",
    "view public.x depends on view public.v",
  ],
  [
    "",
    "DROP VIEW w, nope",
    "42P01",
    "UndeclaredView",
    "nope",
    "view public.nope is not declared by an earlier statement",
  ],
];

const replay = (sql: string) =>
  Effect.flatMap(dialect.parse(withRoles(`${setup}${sql}`)), (ast) =>
    dialect.toDatabaseSchema(ast),
  );

const modelled = (sql: string): Promise<DatabaseSchema> => Effect.runPromise(replay(sql));

const viewNames = (schema: DatabaseSchema): string[] =>
  (schema.views ?? []).map((item) => `${item.identity.schema}.${item.name}`).sort();

export const viewAlterFormTests = (native: Native, server: NativeServer): void => {
  native("the refusals of ALTER VIEW and DROP VIEW are PostgreSQL's", () =>
    server.withDatabase(async (client) => {
      for (const [before, sql, state, code, message, replayed] of refusals) {
        await client.query("BEGIN");
        await client.query(`${setup}${before}`);
        const error = await client.query(sql).then(
          () => undefined,
          (failure: { code?: string; message: string }) => failure,
        );
        await client.query("ROLLBACK");
        assert.equal(error?.code, state, `${sql}: ${error?.message}`);
        assert.ok(error?.message.includes(message), `${sql}: ${error?.message}`);
        const found = await Effect.runPromise(Effect.flip(replay(`${before}\n${sql};`))).then(
          (failure) => (failure as SchemaDiffError).diagnostics,
        );
        assert.equal(found[0]?.code, code, sql);
        assert.ok(found[0]?.message.includes(replayed ?? message), `${sql}: ${found[0]?.message}`);
      }
    }),
  );

  native("the catalog after ALTER VIEW is what the replay keeps", () =>
    server.withDatabase(async (client) => {
      const script = [
        "ALTER VIEW v SET (security_barrier, check_option = local)",
        "ALTER VIEW v SET (security_barrier = false)",
        "ALTER VIEW v ALTER a SET DEFAULT 5",
        "ALTER VIEW v ALTER COLUMN b SET DEFAULT 'x'",
        "ALTER VIEW v ALTER b DROP DEFAULT",
        "COMMENT ON COLUMN v.a IS 'the a'",
        "CREATE VIEW dep AS SELECT a FROM v",
        "ALTER VIEW v RENAME COLUMN a TO c",
        "ALTER VIEW v RENAME TO v2",
        "ALTER VIEW v2 SET SCHEMA s",
        "ALTER VIEW s.v2 OWNER TO CURRENT_USER",
      ];
      await client.query(setup);
      for (const sql of script) {
        await client.query(sql);
      }
      const schema = await modelled(`${script.join(";\n")};`);
      assert.deepEqual(
        await values(
          client,
          `SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind = 'v' AND n.nspname IN ('public', 's') ORDER BY 1`,
        ),
        viewNames(schema).map((name) => [name]),
      );
      assert.deepEqual(
        await values(client, "SELECT reloptions FROM pg_class WHERE oid = 's.v2'::regclass"),
        [[["check_option=local", "security_barrier=false"]]],
      );
      const kept = schema.views?.find((item) => item.name === "v2");
      assert.deepEqual(kept?.options?.["postgresql:checkOption"], "local");
      assert.equal(kept?.options?.["postgresql:securityBarrier"], undefined);
      assert.deepEqual(
        await values(
          client,
          `SELECT a.attname, pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d
           JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
           WHERE d.adrelid = 's.v2'::regclass`,
        ),
        [["c", "5"]],
      );
      assert.deepEqual(Object.keys(kept?.options?.["postgresql:columnDefaults"] as object), ["c"]);
      assert.deepEqual(kept?.columnComments, { c: "the a" });
      assert.deepEqual(
        await values(
          client,
          "SELECT description FROM pg_description WHERE objoid = 's.v2'::regclass AND objsubid = 1",
        ),
        [["the a"]],
      );
      // The reader still reads the renamed column of the moved view.
      assert.match(JSON.stringify(schema.views?.find((item) => item.name === "dep")?.query), /"c"/);
      assert.deepEqual(await values(client, "SELECT * FROM dep"), []);
    }),
  );

  native("DROP VIEW … CASCADE drops the readers recursively, as the replay does", () =>
    server.withDatabase(async (client) => {
      const script = [
        "CREATE VIEW x AS SELECT a FROM v",
        "CREATE VIEW y AS SELECT a FROM x",
        "COMMENT ON VIEW y IS 'gone'",
        "DROP VIEW IF EXISTS nope, v CASCADE",
        "DROP VIEW w",
      ];
      await client.query(setup);
      for (const sql of script) {
        await client.query(sql);
      }
      const schema = await modelled(`${script.join(";\n")};`);
      assert.deepEqual(
        await values(
          client,
          "SELECT relname FROM pg_class WHERE relkind = 'v' AND relnamespace = 'public'::regnamespace AND relname !~ '^pg_' ORDER BY 1",
        ),
        viewNames(schema).map((name) => [name.replace("public.", "")]),
      );
      assert.deepEqual(viewNames(schema), []);
      // A list drops all or none.
      await client.query("CREATE VIEW p AS SELECT a FROM t");
      await client.query("DROP VIEW p, nope").catch(() => undefined);
      assert.deepEqual(await values(client, "SELECT 1 FROM pg_class WHERE relname = 'p'"), [[1]]);
    }),
  );
};
