// The forms the allowlist takes since PGO-13-3: a migration with aggregates, event triggers, rules,
// policies, `CREATE OR REPLACE TRIGGER` and temporary sequences applies with history and verifies
// against replay; one that leaves a rule behind is refused by inspect and rolled back. The
// environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { applyMigrations } from "../src/index.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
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

const event = [
  "CREATE FUNCTION public.ddl_note() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END $$",
  "CREATE EVENT TRIGGER ddl_note ON ddl_command_end EXECUTE FUNCTION public.ddl_note()",
  "ALTER EVENT TRIGGER ddl_note DISABLE",
  "DROP EVENT TRIGGER ddl_note",
  "DROP FUNCTION public.ddl_note()",
];

native("apply runs the PGO-13-3 forms and verifies the schema with history", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    // An event trigger needs superuser; the other forms do not.
    const superuser =
      (await client.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")).rows[0]
        ?.rolsuper === true;
    const statements = [
      "CREATE TABLE public.account (id integer, name text)",
      "CREATE TABLE public.account_log (id integer)",
      "CREATE FUNCTION public.note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
      "CREATE TRIGGER account_note BEFORE INSERT ON public.account FOR EACH ROW EXECUTE FUNCTION public.note()",
      "CREATE OR REPLACE TRIGGER account_note AFTER INSERT ON public.account FOR EACH ROW EXECUTE FUNCTION public.note()",
      // A temporary object must not outlive the migration (`execution.ts`), so it is dropped here.
      "CREATE TEMPORARY SEQUENCE scratch",
      "DROP SEQUENCE pg_temp.scratch",
      "CREATE RULE account_ins AS ON INSERT TO public.account DO ALSO NOTHING",
      "ALTER RULE account_ins ON public.account RENAME TO account_ins2",
      "DROP RULE account_ins2 ON public.account",
      // A multi-action rule is dropped in the migration: inspect refuses a remaining rule.
      "CREATE RULE account_upd AS ON UPDATE TO public.account DO ALSO (INSERT INTO public.account_log VALUES (old.id); NOTIFY account_changed)",
      "DROP RULE account_upd ON public.account",
      "ALTER TABLE public.account ENABLE ROW LEVEL SECURITY",
      "CREATE POLICY account_read ON public.account FOR SELECT USING (true)",
      "ALTER POLICY account_read ON public.account RENAME TO account_read2",
      "DROP POLICY account_read2 ON public.account",
      "ALTER TABLE public.account DISABLE ROW LEVEL SECURITY",
      "CREATE AGGREGATE public.total(integer) (SFUNC = int4pl, STYPE = integer)",
      "ALTER AGGREGATE public.total(integer) RENAME TO total2",
      "DROP AGGREGATE public.total2(integer)",
      ...(superuser ? event : []),
    ];
    const model = await replayedModel(statements.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
    const triggers = await client.query(
      "SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.account'::regclass AND NOT tgisinternal",
    );
    assert.deepEqual(
      triggers.rows.map((row: { tgname: string }) => row.tgname),
      ["account_note"],
    );
    const applied = await client.query("SELECT id FROM public.__uncutsql_migrations ORDER BY id");
    assert.deepEqual(
      applied.rows.map((row: { id: number }) => row.id),
      [1],
    );
  }),
);

native("apply refuses a migration that leaves a rule, and rolls it back", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const statements = [
      "CREATE TABLE public.account (id integer)",
      "CREATE RULE account_ins AS ON INSERT TO public.account DO ALSO NOTHING",
    ];
    await assert.rejects(
      Effect.runPromise(
        applyMigrations(
          url,
          [source(1, ...statements)],
          await replayedModel(statements.join(";\n")),
          verify,
        ),
      ),
      /Unsupported live schema object rule public\.account\.account_ins/,
    );
    const table = await client.query("SELECT to_regclass('public.account') AS name");
    assert.equal(table.rows[0].name, null);
    const history = await client.query(
      "SELECT to_regclass('public.__uncutsql_migrations') AS name",
    );
    if (history.rows[0].name !== null) {
      const rows = await client.query("SELECT 1 FROM public.__uncutsql_migrations");
      assert.equal(rows.rows.length, 0);
    }
  }),
);

native("apply runs role statements, membership, comments and drops, and leaves no role", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    // Roles belong to the cluster: the names are this test's.
    const statements = [
      "CREATE ROLE allow_group NOLOGIN",
      "CREATE USER allow_user",
      "CREATE GROUP allow_other",
      "ALTER ROLE allow_user CONNECTION LIMIT 2 NOCREATEDB",
      "ALTER ROLE allow_user SET work_mem = '8MB'",
      "ALTER USER allow_user RESET work_mem",
      "GRANT allow_group TO allow_user WITH INHERIT TRUE",
      "ALTER GROUP allow_other ADD USER allow_user",
      "REVOKE allow_group FROM allow_user",
      "ALTER GROUP allow_other DROP USER allow_user",
      "COMMENT ON ROLE allow_user IS 'a user'",
      "ALTER ROLE allow_user RENAME TO allow_renamed",
      "DROP ROLE allow_renamed, allow_group",
      "DROP GROUP allow_other",
    ];
    const model = await replayedModel(statements.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
    const roles = await client.query("SELECT rolname FROM pg_roles WHERE rolname LIKE 'allow\\_%'");
    assert.deepEqual(roles.rows, []);
    const applied = await client.query("SELECT id FROM public.__uncutsql_migrations ORDER BY id");
    assert.deepEqual(
      applied.rows.map((row: { id: number }) => row.id),
      [1],
    );
  }),
);

native("apply runs the database and tablespace forms, and a refused form leaves nothing", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    // Both belong to the cluster: they are created and dropped outside the migration.
    const database = `allow_db_${process.pid}`;
    const tablespace = `allow_ts_${process.pid}`;
    await client.query(`CREATE DATABASE ${database} TEMPLATE template0`);
    try {
      await client.query("SET allow_in_place_tablespaces = on");
      await client.query(`CREATE TABLESPACE ${tablespace} LOCATION ''`);
      const declarations = [
        `DECLARE EXTERNAL DATABASE ${database}`,
        `DECLARE EXTERNAL TABLESPACE ${tablespace}`,
      ];
      const table = "CREATE TABLE public.account (id integer)";
      for (const [refused, reason] of [
        [`CREATE DATABASE ${database}_new`, /CREATE DATABASE cannot run/],
        ["ALTER SYSTEM SET work_mem = '8MB'", /ALTER SYSTEM cannot run/],
      ] as const) {
        await assert.rejects(
          Effect.runPromise(
            applyMigrations(url, [source(1, table, refused)], await replayedModel(table), verify),
          ),
          reason,
        );
      }
      const left = await client.query(
        "SELECT to_regclass('public.account') AS account, to_regclass('public.__uncutsql_migrations') AS history",
      );
      assert.deepEqual(left.rows, [{ account: null, history: null }]);
      // No label provider is loaded, so `SECURITY LABEL` is left to `script.test.ts`.
      const statements = [
        `ALTER DATABASE ${database} WITH CONNECTION LIMIT 3`,
        `ALTER DATABASE ${database} SET work_mem = '8MB'`,
        `ALTER DATABASE ${database} OWNER TO CURRENT_USER`,
        `ALTER DATABASE ${database} RENAME TO ${database}_renamed`,
        `ALTER DATABASE ${database}_renamed RENAME TO ${database}`,
        `COMMENT ON DATABASE ${database} IS 'a database'`,
        `GRANT CONNECT ON DATABASE ${database} TO PUBLIC`,
        `ALTER TABLESPACE ${tablespace} SET (random_page_cost = 2)`,
        `ALTER TABLESPACE ${tablespace} OWNER TO CURRENT_USER`,
        `COMMENT ON TABLESPACE ${tablespace} IS 'a tablespace'`,
        `GRANT CREATE ON TABLESPACE ${tablespace} TO PUBLIC`,
        table,
      ];
      const model = await replayedModel([...declarations, ...statements].join(";\n"));
      await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
      const applied = await client.query(
        `SELECT shobj_description(d.oid, 'pg_database') AS comment, d.datconnlimit AS connections
         FROM pg_database d WHERE d.datname = '${database}'`,
      );
      assert.deepEqual(applied.rows, [{ comment: "a database", connections: 3 }]);
      const space = await client.query(
        `SELECT shobj_description(oid, 'pg_tablespace') AS comment
         FROM pg_tablespace WHERE spcname = '${tablespace}'`,
      );
      assert.deepEqual(space.rows, [{ comment: "a tablespace" }]);
    } finally {
      await client.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      await client.query(`DROP TABLESPACE IF EXISTS ${tablespace}`);
    }
  }),
);

native("apply runs REASSIGN OWNED and DROP OWNED, and leaves no role", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    // The roles are created and dropped by the migration, so a failure rolls them back.
    const statements = [
      "CREATE ROLE allow_owner NOLOGIN",
      "CREATE ROLE allow_dropped NOLOGIN",
      "CREATE TABLE public.kept (id integer)",
      "CREATE TABLE public.gone (id integer)",
      "ALTER TABLE public.kept OWNER TO allow_owner",
      "ALTER TABLE public.gone OWNER TO allow_dropped",
      "REASSIGN OWNED BY allow_owner TO CURRENT_USER",
      "DROP OWNED BY allow_dropped",
      "DROP ROLE allow_owner, allow_dropped",
    ];
    const model = await replayedModel(statements.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
    const tables = await client.query(
      `SELECT tablename, tableowner = current_user AS owned FROM pg_tables
       WHERE tablename IN ('kept', 'gone')`,
    );
    assert.deepEqual(tables.rows, [{ owned: true, tablename: "kept" }]);
    const roles = await client.query("SELECT rolname FROM pg_roles WHERE rolname LIKE 'allow\\_%'");
    assert.deepEqual(roles.rows, []);
  }),
);
