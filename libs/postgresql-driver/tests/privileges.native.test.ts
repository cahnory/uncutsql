// Access lists in the driver (ADR 0074 Decision 11.3, PGP-08): `inspectDatabase` reads the lists
// that differ from their default as replay records them, the fingerprint reports a grant added by
// hand, built-in objects are read only when held or changed, and `extract` writes `GRANT` and
// `REVOKE`. The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import {
  diffDatabases,
  diffStructures,
  planDatabaseMigration,
  planDownMigration,
} from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import {
  canonicalDatabaseSchema,
  dialect,
  encodeMigration,
  lowerMigration,
} from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { setUpTransaction } from "../src/connection.ts";
import { applyMigrations, extract, inspectDatabase, rollbackMigration } from "../src/index.ts";
import { applyExtracted } from "./first-migration.ts";
import { wholeScope } from "./whole-scope.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const inspected = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const model = await Effect.runPromise(inspectDatabase(client, await wholeScope(client)));
  await client.query("COMMIT");
  return model;
};

const modelOf = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const replayed = async (sql: string) =>
  Effect.runPromise(canonicalDatabaseSchema(await modelOf(sql)));

const run = async (client: pg.Client, statements: readonly string[]) => {
  for (const statement of statements) {
    await client.query(statement);
  }
};

const roles = ["uncutsql_lists_r", "uncutsql_lists_s"] as const;
const [r, s] = roles;
const declared = roles.map((role) => `DECLARE EXTERNAL ROLE ${role}`);

/** Runs `body` with the roles, dropped afterwards with what they were granted in `client`. */
const withRoles = async (client: pg.Client, body: () => Promise<void>) => {
  await run(
    client,
    roles.map((role) => `CREATE ROLE ${role} LOGIN`),
  );
  try {
    await body();
  } finally {
    await client.query("RESET ROLE");
    for (const role of roles) {
      await client.query(`DROP OWNED BY ${role} CASCADE`);
      await client.query(`DROP ROLE ${role}`);
    }
  }
};

/** Runs `sql` on the server and compares the lists inspected with those replay records. */
const sameLists = async (client: pg.Client, sql: readonly string[]) => {
  await run(client, sql);
  const read = await inspected(client);
  const expected = await replayed([...declared, ...sql].join(";\n"));
  assert.deepEqual(read.privileges, expected.privileges);
  assert.deepEqual((await Effect.runPromise(diffStructures(dialect, read, expected))).changes, []);
  return read;
};

const kinds = [
  "CREATE SCHEMA app",
  "CREATE TABLE t (a integer, b integer)",
  "CREATE TABLE i (id integer GENERATED ALWAYS AS IDENTITY)",
  "CREATE TABLE gone (a integer)",
  "CREATE VIEW v AS SELECT a FROM t",
  "CREATE MATERIALIZED VIEW mv AS SELECT a FROM t",
  "CREATE SEQUENCE seq",
  "CREATE TYPE mood AS ENUM ('ok')",
  "CREATE TYPE pair AS (x integer)",
  "CREATE TYPE span AS RANGE (subtype = integer)",
  "CREATE TYPE later",
  "CREATE DOMAIN positive AS integer",
  "CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1'",
  "CREATE PROCEDURE p() LANGUAGE sql AS 'SELECT 1'",
  "CREATE FOREIGN DATA WRAPPER w",
  "CREATE SERVER sv FOREIGN DATA WRAPPER w",
  "CREATE EXTENSION pg_stat_statements",
];

const grants = [
  `GRANT SELECT, INSERT ON t TO ${r}`,
  `GRANT UPDATE (b) ON t TO ${s}`,
  `GRANT SELECT ON v TO PUBLIC`,
  `GRANT SELECT (a) ON v TO ${r}`,
  `GRANT SELECT ON mv TO ${r} WITH GRANT OPTION`,
  `GRANT USAGE ON SEQUENCE seq TO ${r}`,
  `GRANT SELECT ON SEQUENCE i_id_seq TO ${r}`,
  "REVOKE ALL ON gone FROM CURRENT_USER",
  `GRANT SELECT ON gone TO ${s}`,
  `REVOKE SELECT ON gone FROM ${s}`,
  "REVOKE USAGE ON TYPE mood FROM PUBLIC",
  `GRANT USAGE ON TYPE pair TO ${r} WITH GRANT OPTION`,
  `GRANT USAGE ON TYPE span TO ${r}`,
  `GRANT USAGE ON TYPE later TO ${r}`,
  `GRANT USAGE ON DOMAIN positive TO ${s}`,
  `GRANT USAGE ON TYPE t TO ${s}`,
  "REVOKE EXECUTE ON FUNCTION f(integer) FROM PUBLIC",
  `GRANT EXECUTE ON PROCEDURE p() TO ${r}`,
  `GRANT USAGE ON LANGUAGE plpgsql TO ${r}`,
  `GRANT USAGE ON LANGUAGE sql TO ${r}`,
  `GRANT USAGE ON FOREIGN DATA WRAPPER w TO ${r}`,
  `GRANT USAGE ON FOREIGN SERVER sv TO ${s}`,
  `GRANT CREATE ON SCHEMA app TO ${s} WITH GRANT OPTION`,
  "REVOKE USAGE ON SCHEMA public FROM PUBLIC",
  "GRANT EXECUTE ON FUNCTION pg_catalog.pg_reload_conf() TO pg_monitor",
  `GRANT EXECUTE ON FUNCTION pg_stat_statements_reset(oid, oid, bigint, boolean) TO ${r}`,
  // Granted and revoked back to the default: no entry.
  `GRANT DELETE ON i TO ${r}`,
  `REVOKE DELETE ON i FROM ${r}`,
];

native("inspect equals replay for the lists of every kind and of columns", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      await run(client, kinds);
      // The lists the extension sets itself are its default.
      assert.equal((await inspected(client)).privileges, undefined);
      await run(client, grants);
      const read = await inspected(client);
      const expected = await replayed([...declared, ...kinds, ...grants].join(";\n"));
      assert.deepEqual(read.privileges, expected.privileges);
      const gone = read.privileges?.find(
        ({ target }) => target.kind === "table" && target.identity.name === "gone",
      );
      assert.deepEqual(gone?.items, []);
      assert.ok(
        !read.privileges?.some(
          ({ target }) => target.kind === "table" && target.identity.name === "i",
        ),
      );
    }),
  ),
);

native("a public schema that the migration role owns reads as replay writes it", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      const read = await sameLists(client, [
        "ALTER SCHEMA public OWNER TO CURRENT_USER",
        `GRANT CREATE ON SCHEMA public TO ${r}`,
        "REVOKE USAGE ON SCHEMA public FROM PUBLIC",
      ]);
      assert.equal(read.privileges?.length, 1);
    }),
  ),
);

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(
          new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
        )
      : Effect.void,
  );

/** The generated files between the successive `schemas`, and the models of each. */
const chain = async (schemas: readonly string[]) => {
  const models = await Promise.all(
    ["", ...schemas].map((sql) => modelOf([...declared, sql].join(";\n"))),
  );
  const encode = (
    migration: Parameters<typeof lowerMigration>[0],
    before: DatabaseSchema,
    after: DatabaseSchema,
  ) => Effect.runPromise(Effect.flatMap(lowerMigration(migration, before, after), encodeMigration));
  const files: MigrationSource[] = [];
  for (const [index, after] of models.slice(1).entries()) {
    const before = models[index]!;
    const up = planDatabaseMigration(await Effect.runPromise(diffDatabases(before, after)));
    const down = planDownMigration(up);
    assert.ok(typeof down !== "string", String(down));
    files.push(
      migrationSource({
        down: await encode(down, after, before),
        id: index + 1,
        up: await encode(up, before, after),
      }),
    );
  }
  return { files, models: models.slice(1) };
};

const table = "CREATE TABLE a (id integer PRIMARY KEY)";

const urlOf = async (client: pg.Client) => (await server.cluster()).url(client.database!);

native("apply reports a grant added by hand as drift, naming the object", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      const url = await urlOf(client);
      const next = `${table}; CREATE TABLE b (id integer)`;
      const { files, models } = await chain([table, next]);
      await Effect.runPromise(applyMigrations(url, files.slice(0, 1), models[0]!, verify));
      await client.query(`GRANT SELECT ON a TO ${r}`);
      const { message } = await Effect.runPromise(
        Effect.flip(applyMigrations(url, files, models[1]!, () => Effect.void)),
      );
      assert.match(message, /changed privileges on table public\.a: /);
    }),
  ),
);

native("apply accepts a grant made by hand once it is revoked and the migration holds it", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      const url = await urlOf(client);
      const { files, models } = await chain([table, `${table}; GRANT SELECT ON a TO ${r}`]);
      await Effect.runPromise(applyMigrations(url, files.slice(0, 1), models[0]!, verify));
      await client.query(`GRANT SELECT ON a TO ${r}`);
      const { message } = await Effect.runPromise(
        Effect.flip(applyMigrations(url, files, models[1]!, () => Effect.void)),
      );
      assert.match(message, /changed privileges on table public\.a: /);
      await client.query(`REVOKE SELECT ON a FROM ${r}`);
      await Effect.runPromise(applyMigrations(url, files, models[1]!, verify));
      const { rows } = await client.query(
        `SELECT has_table_privilege('${r}', 'a', 'SELECT') AS ok`,
      );
      assert.equal(rows[0].ok, true);
    }),
  ),
);

const reload = "pg_catalog.pg_reload_conf()";
const granted = async (client: pg.Client, role: string) =>
  (await client.query(`SELECT has_function_privilege('${role}', '${reload}', 'EXECUTE') AS ok`))
    .rows[0].ok;

native("a built-in list outside the model is ignored, one a migration sets is tracked", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      const url = await urlOf(client);
      const grant = `${table}; GRANT EXECUTE ON FUNCTION ${reload} TO ${r}`;
      const { files, models } = await chain([table, grant]);
      await client.query(`GRANT EXECUTE ON FUNCTION pg_catalog.pg_rotate_logfile() TO ${s}`);
      // Granted by hand on the function the migration grants too: its list enters the scope.
      await Effect.runPromise(applyMigrations(url, files.slice(0, 1), models[0]!, verify));
      await Effect.runPromise(applyMigrations(url, files, models[1]!, verify));
      assert.equal(await granted(client, r), true);
      await client.query(`GRANT EXECUTE ON FUNCTION ${reload} TO ${s}`);
      const { message } = await Effect.runPromise(
        Effect.flip(applyMigrations(url, files, models[1]!, () => Effect.void)),
      );
      assert.match(message, /privileges on function pg_catalog\.pg_reload_conf\(\)/);
      await client.query(`REVOKE EXECUTE ON FUNCTION ${reload} FROM ${s}`);
      await Effect.runPromise(rollbackMigration(url, files, models[0]!, verify));
      assert.equal(await granted(client, r), false);
    }),
  ),
);

native("a grant the database already had when the last migration sets it is tracked", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      const url = await urlOf(client);
      const grant = `${table}; GRANT EXECUTE ON FUNCTION ${reload} TO ${r}`;
      const { files, models } = await chain([table, grant]);
      await Effect.runPromise(applyMigrations(url, files.slice(0, 1), models[0]!, verify));
      // Set by hand before the last migration: the script changes nothing, and the list still holds.
      await client.query(`GRANT EXECUTE ON FUNCTION ${reload} TO ${r}`);
      await Effect.runPromise(applyMigrations(url, files, models[1]!, verify));
      assert.equal(await granted(client, r), true);
      await client.query(`GRANT EXECUTE ON FUNCTION ${reload} TO ${s}`);
      const { message } = await Effect.runPromise(
        Effect.flip(applyMigrations(url, files, models[1]!, () => Effect.void)),
      );
      assert.match(message, /privileges on function pg_catalog\.pg_reload_conf\(\)/);
    }),
  ),
);

native("a role that is not a superuser applies and reads the snapshot a superuser reads", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${r}`);
      const url = new URL(await urlOf(client));
      // The embedded cluster names its user as a parameter, which wins over the URL's.
      url.searchParams.set("user", r);
      const { files, models } = await chain([table]);
      await Effect.runPromise(applyMigrations(url.href, files, models[0]!, verify));
      await server.withDatabase(async (second) => {
        await Effect.runPromise(applyMigrations(await urlOf(second), files, models[0]!, verify));
        const first = await inspected(second);
        const tables = await client.query("SELECT tableowner FROM pg_tables WHERE tablename = 'a'");
        assert.equal(tables.rows[0].tableowner, r);
        await client.query(`SET ROLE ${r}`);
        const other = await inspected(client);
        await client.query("RESET ROLE");
        assert.equal(other.privileges, undefined);
        assert.deepEqual(other, first);
      });
    }),
  ),
);

native("extract writes GRANT and REVOKE and reads back", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      const sql = [
        "CREATE TABLE a (id integer, note text)",
        "CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
        `GRANT SELECT ON a TO ${r} WITH GRANT OPTION`,
        `GRANT UPDATE (note) ON a TO ${s}`,
        "REVOKE EXECUTE ON FUNCTION f() FROM PUBLIC",
        `GRANT EXECUTE ON FUNCTION ${reload} TO ${s}`,
        "CREATE EXTENSION pg_stat_statements",
        `GRANT UPDATE ON pg_stat_statements TO ${r}`,
        `GRANT EXECUTE ON FUNCTION pg_stat_statements_reset(oid, oid, bigint, boolean) TO ${r}`,
        `GRANT USAGE ON LANGUAGE plpgsql TO ${s}`,
        `GRANT USAGE ON TYPE pg_catalog.int4 TO ${s}`,
        `GRANT USAGE ON SCHEMA public TO ${s}`,
      ];
      await run(client, sql);
      const result = await Effect.runPromise(
        extract(await urlOf(client), { managedSchemas: ["public"] }),
      );
      assert.deepEqual(result.omitted, []);
      const written = result.parts.map((part) => part.sql).join("\n");
      assert.match(written, new RegExp(`DECLARE EXTERNAL ROLE ${r}`));
      assert.match(written, /GRANT /);
      assert.match(written, /REVOKE /);
      const expected = (await inspected(client)).privileges;
      await server.withDatabase(async (empty) => {
        await client.query(`REVOKE EXECUTE ON FUNCTION ${reload} FROM ${s}`);
        await applyExtracted(await urlOf(empty), result.parts);
        assert.deepEqual((await inspected(empty)).privileges, expected);
        await empty.query(`DROP OWNED BY ${r}, ${s} CASCADE`);
      });
    }),
  ),
);

native("extract omits the items of another grantor than the owner", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      await run(client, [
        "CREATE TABLE a (id integer)",
        `GRANT SELECT ON a TO ${r} WITH GRANT OPTION`,
        `SET ROLE ${r}`,
        `GRANT SELECT ON a TO ${s}`,
        "RESET ROLE",
      ]);
      const result = await Effect.runPromise(
        extract(await urlOf(client), { managedSchemas: ["public"] }),
      );
      assert.deepEqual(result.omitted, [
        { category: "unsupported", kind: `privileges granted by ${r}`, name: "public.a" },
      ]);
      const written = result.parts.map((part) => part.sql).join("\n");
      assert.match(written, new RegExp(`GRANT SELECT ON [^;]*TO ${r} WITH GRANT OPTION`));
      assert.doesNotMatch(written, new RegExp(`TO ${s}`));
    }),
  ),
);
