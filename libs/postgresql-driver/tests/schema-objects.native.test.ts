// Schemas and sequences in the driver (ADR 0061 Decisions 2.3, 6.2, PGO-03-7): `inspectDatabase`
// reads the schema and sequence owners and the sequence persistence as replay records them; a
// migration that drops or renames `public` is refused before any statement runs. The environment
// variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, diffStructures } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { setUpTransaction } from "../src/connection.ts";
import { applyMigrations, inspectDatabase } from "../src/index.ts";
import { listUserNamespaces } from "../src/inspect.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const inspectedModel = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const read = await inspectDatabase(client, scope).pipe(Effect.runPromise);
  await client.query("COMMIT");
  return read;
};

const replayedModel = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const source = (id: number, ...statements: readonly string[]): MigrationSource =>
  migrationSource({
    down: { reason: "Fixture has no rollback SQL." },
    id,
    up: ["BEGIN", ...statements, "COMMIT"].map((statement) => `${statement};\n`).join(""),
  });

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(
          new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
        )
      : Effect.void,
  );

const cases: readonly (readonly [name: string, sql: string])[] = [
  ["a schema owned by another role", `CREATE SCHEMA app AUTHORIZATION pg_monitor`],
  ["a schema whose owner changes", `CREATE SCHEMA app; ALTER SCHEMA app OWNER TO pg_monitor`],
  [
    "a schema owned by the running role",
    `CREATE SCHEMA app; ALTER SCHEMA app OWNER TO CURRENT_USER`,
  ],
  ["an unlogged sequence", `CREATE UNLOGGED SEQUENCE seq`],
  ["a sequence set unlogged", `CREATE SEQUENCE seq; ALTER SEQUENCE seq SET UNLOGGED`],
  [
    "a sequence owned by another role",
    `CREATE SEQUENCE seq; ALTER SEQUENCE seq OWNER TO pg_monitor`,
  ],
  // ADR 0061 Decision 3.1: view options as the catalog stores them, a stored false as absent.
  [
    "a view with options and a check option",
    `CREATE TABLE t (a int, b int); CREATE VIEW v WITH (security_barrier = true, security_invoker = on) AS SELECT a, b FROM t WITH LOCAL CHECK OPTION`,
  ],
  [
    "a view whose options are off",
    `CREATE TABLE t (a int); CREATE VIEW v WITH (security_barrier = false, security_invoker = off) AS SELECT a FROM t; CREATE VIEW w AS SELECT a FROM t WITH CASCADED CHECK OPTION; ALTER VIEW w RESET (check_option)`,
  ],
  [
    "a view with column defaults",
    `CREATE TABLE t (a int, b int); CREATE VIEW v AS SELECT a, b FROM t; ALTER VIEW v ALTER COLUMN b SET DEFAULT 2; ALTER VIEW v ALTER COLUMN a SET DEFAULT 1; ALTER VIEW v ALTER COLUMN a DROP DEFAULT`,
  ],
];

for (const [name, sql] of cases) {
  native(`inspect reads like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await Effect.runPromise(
        canonicalDatabaseSchema(await replayedModel(sql.replace(/CURRENT_USER/, "CURRENT_USER"))),
      );
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
    }),
  );
}

native("the fingerprint covers the schema and sequence owners and the sequence persistence", () =>
  server.withDatabase(async (client) => {
    const fingerprintOf = async () => {
      await client.query("BEGIN; SET LOCAL search_path = public");
      const scope = await Effect.runPromise(listUserNamespaces(client));
      const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
      await client.query("COMMIT");
      return JSON.stringify(fingerprint);
    };
    await client.query("CREATE SCHEMA app; CREATE SEQUENCE seq");
    const seen = new Set([await fingerprintOf()]);
    for (const statement of [
      "ALTER SCHEMA app OWNER TO pg_monitor",
      "ALTER SEQUENCE seq OWNER TO pg_monitor",
      "ALTER SEQUENCE seq SET UNLOGGED",
    ]) {
      await client.query(statement);
      seen.add(await fingerprintOf());
    }
    assert.equal(seen.size, 4);
  }),
);

const refused: readonly (readonly [string, string])[] = [
  ["DROP SCHEMA public CASCADE", "DROP SCHEMA public CASCADE"],
  ["DROP SCHEMA IF EXISTS app, public", "DROP SCHEMA IF EXISTS app, public"],
  ["a quoted name", `DROP SCHEMA "public"`],
  ["ALTER SCHEMA public RENAME TO x", "ALTER SCHEMA public RENAME TO x"],
];

for (const [name, statement] of refused) {
  native(`apply refuses ${name} before running any statement`, () =>
    server.withDatabase(async (client) => {
      const url = (await server.cluster()).url(client.database!);
      const migrations = [source(1, "CREATE SCHEMA app", statement)];
      await assert.rejects(
        Effect.runPromise(
          applyMigrations(url, migrations, await replayedModel("CREATE SCHEMA app;"), verify),
        ),
        /statement 3 is not allowed in a migration/,
      );
      const schemas = await client.query(
        "SELECT nspname FROM pg_namespace WHERE nspname IN ('app', 'public', 'x')",
      );
      assert.deepEqual(
        schemas.rows.map((row: { nspname: string }) => row.nspname),
        ["public"],
      );
      const history = await client.query("SELECT to_regclass('public.__uncutsql_migrations') AS t");
      if (history.rows[0].t !== null) {
        const rows = await client.query("SELECT 1 FROM public.__uncutsql_migrations");
        assert.equal(rows.rows.length, 0);
      }
    }),
  );
}

native("apply runs the schema and sequence forms of PGO-03", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const statements = [
      "CREATE SCHEMA app AUTHORIZATION pg_monitor CREATE SEQUENCE s1",
      "CREATE SCHEMA tmp",
      "ALTER SCHEMA tmp RENAME TO old",
      "ALTER SCHEMA old OWNER TO pg_monitor",
      "CREATE UNLOGGED SEQUENCE app.s2",
      "ALTER SEQUENCE app.s2 RESTART WITH 5 INCREMENT 2",
      "ALTER SEQUENCE app.s2 OWNER TO pg_monitor",
      "ALTER SEQUENCE IF EXISTS app.s1 SET LOGGED",
      "DROP SEQUENCE IF EXISTS app.s1, app.missing RESTRICT",
      "DROP SCHEMA IF EXISTS old, gone CASCADE",
    ];
    const model = await replayedModel(statements.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
    const { rows } = await client.query(
      "SELECT relname, relpersistence FROM pg_class WHERE relname IN ('s1', 's2') ORDER BY 1",
    );
    assert.deepEqual(rows, [{ relname: "s2", relpersistence: "u" }]);
  }),
);
