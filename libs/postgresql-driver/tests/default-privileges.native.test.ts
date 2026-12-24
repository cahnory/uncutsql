// Default privileges in the driver (ADR 0074 Decision 11.3, PGP-08): `inspectDatabase` reads
// `pg_default_acl` as replay records it, the fingerprint reports an entry set by hand, entries of
// other roles without schema are read only when held or changed, and `extract` writes them. The
// environment variables of `native.test.ts` apply.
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

import { firstMigration, partsModel } from "../src/compact.ts";
import { setUpTransaction } from "../src/connection.ts";
import { inspect } from "../src/execution.ts";
import {
  applyMigrations,
  executor,
  extract,
  inspectDatabase,
  rollbackMigration,
} from "../src/index.ts";
import { wholeScope } from "./whole-scope.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const inSnapshot = async <A>(client: pg.Client, read: () => Promise<A>): Promise<A> => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const result = await read();
  await client.query("COMMIT");
  return result;
};

const inspected = (client: pg.Client) =>
  inSnapshot(client, async () =>
    Effect.runPromise(inspectDatabase(client, await wholeScope(client))),
  );

const modelOf = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const replayed = async (sql: string) =>
  Effect.runPromise(canonicalDatabaseSchema(await modelOf(sql)));

const run = async (client: pg.Client, statements: readonly string[]) => {
  for (const statement of statements) {
    await client.query(statement);
  }
};

const roles = ["uncutsql_defaults_r", "uncutsql_defaults_s"] as const;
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

const entries = [
  "CREATE SCHEMA app",
  `ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO ${r} WITH GRANT OPTION`,
  `ALTER DEFAULT PRIVILEGES GRANT USAGE ON SEQUENCES TO ${r}`,
  "ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC",
  "ALTER DEFAULT PRIVILEGES REVOKE USAGE ON TYPES FROM PUBLIC",
  `ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS TO ${r}`,
  `ALTER DEFAULT PRIVILEGES GRANT SELECT ON LARGE OBJECTS TO ${r}`,
  `ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT INSERT ON TABLES TO ${s} WITH GRANT OPTION`,
  `ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT UPDATE ON SEQUENCES TO ${s}`,
  `ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT EXECUTE ON FUNCTIONS TO ${s}`,
  `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE ON TYPES TO ${s}`,
  `ALTER DEFAULT PRIVILEGES FOR ROLE ${r} GRANT SELECT ON TABLES TO ${s}`,
  `ALTER DEFAULT PRIVILEGES FOR ROLE ${r} REVOKE ALL ON SEQUENCES FROM ${r}`,
  `ALTER DEFAULT PRIVILEGES FOR ROLE ${r} IN SCHEMA app GRANT SELECT ON TABLES TO CURRENT_USER`,
];

native("inspect equals replay for default privileges of every kind", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      await run(client, entries);
      const read = await inspected(client);
      const expected = await replayed([...declared, ...entries].join(";\n"));
      assert.equal(read.defaultPrivileges?.length, entries.length - 1);
      assert.deepEqual(read.defaultPrivileges, expected.defaultPrivileges);
      assert.deepEqual(
        (await Effect.runPromise(diffStructures(dialect, read, expected))).changes,
        [],
      );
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

const urlOf = async (client: pg.Client) => (await server.cluster()).url(client.database!);

const table = "CREATE TABLE a (id integer PRIMARY KEY)";

const creations = [
  table,
  `ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO ${r}`,
  `ALTER DEFAULT PRIVILEGES GRANT USAGE ON SEQUENCES TO ${r}`,
  "ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC",
  "ALTER DEFAULT PRIVILEGES REVOKE USAGE ON TYPES FROM PUBLIC",
  `ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS TO ${r}`,
  `ALTER DEFAULT PRIVILEGES FOR ROLE ${s} GRANT SELECT ON TABLES TO ${r}`,
  "CREATE TABLE b (id integer)",
  "CREATE SEQUENCE seq",
  "CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
  "CREATE TYPE mood AS ENUM ('ok')",
  "CREATE SCHEMA app",
].join(";\n");

native("a migration alters default privileges, creates, verifies and rolls back", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      const url = await urlOf(client);
      const { files, models } = await chain([table, creations]);
      await Effect.runPromise(applyMigrations(url, files.slice(0, 1), models[0]!, verify));
      await Effect.runPromise(applyMigrations(url, files, models[1]!, verify));
      const read = await inspected(client);
      const expected = await Effect.runPromise(canonicalDatabaseSchema(models[1]!));
      assert.deepEqual(read.defaultPrivileges, expected.defaultPrivileges);
      assert.deepEqual(read.privileges, expected.privileges);
      assert.ok(read.privileges?.length);
      await Effect.runPromise(rollbackMigration(url, files, models[0]!, verify));
      assert.equal((await inspected(client)).defaultPrivileges, undefined);
    }),
  ),
);

native("an entry set by hand is drift, but not one of another role without schema", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      const url = await urlOf(client);
      const next = `${table}; CREATE TABLE b (id integer)`;
      const { files, models } = await chain([table, next]);
      await Effect.runPromise(applyMigrations(url, files.slice(0, 1), models[0]!, verify));
      const drift = async () =>
        (
          await Effect.runPromise(
            Effect.flip(applyMigrations(url, files, models[1]!, () => Effect.void)),
          )
        ).message;
      await client.query(`ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO ${r}`);
      assert.match(
        await drift(),
        /changed default privileges for role CURRENT_USER on tables: privileges$/,
      );
      await client.query(`ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM ${r}`);
      await client.query(
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${s} IN SCHEMA public GRANT SELECT ON TABLES TO ${r}`,
      );
      assert.match(
        await drift(),
        new RegExp(`changed default privileges for role ${s} in schema public on tables`),
      );
      await client.query(
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${s} IN SCHEMA public REVOKE SELECT ON TABLES FROM ${r}`,
      );
      await client.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${s} GRANT SELECT ON TABLES TO ${r}`);
      await Effect.runPromise(applyMigrations(url, files, models[1]!, verify));
    }),
  ),
);

const handSet = `ALTER DEFAULT PRIVILEGES FOR ROLE ${s} GRANT SELECT ON TABLES TO ${r}`;

native("a default privileges entry the database already had when the last migration sets it", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      const url = await urlOf(client);
      const { files, models } = await chain([table, `${table}; ${handSet}`]);
      await Effect.runPromise(applyMigrations(url, files.slice(0, 1), models[0]!, verify));
      // Set by hand before the last migration: the script changes nothing, and the entry still holds.
      await client.query(handSet);
      await Effect.runPromise(applyMigrations(url, files, models[1]!, verify));
      await client.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${s} GRANT INSERT ON TABLES TO ${r}`);
      const { message } = await Effect.runPromise(
        Effect.flip(applyMigrations(url, files, models[1]!, () => Effect.void)),
      );
      assert.match(message, new RegExp(`changed default privileges for role ${s} on tables`));
    }),
  ),
);

native("the steps of the last migration track a default privileges entry already held", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      const url = await urlOf(client);
      const { files, models } = await chain([table]);
      const index = "CREATE INDEX CONCURRENTLY a_id ON a (id)";
      const desired = await modelOf([...declared, table, handSet, index].join(";\n"));
      const last = migrationSource({
        down: { reason: "Fixture has no rollback SQL." },
        id: 2,
        up: `BEGIN;\n${handSet};\nCOMMIT;\n${index};\n`,
      });
      await Effect.runPromise(applyMigrations(url, files, models[0]!, verify));
      await client.query(handSet);
      await Effect.runPromise(applyMigrations(url, [files[0]!, last], desired, verify));
      assert.ok((await inspected(client)).defaultPrivileges?.length);
    }),
  ),
);

native("extension objects get default privileges that a REVOKE settles", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      const url = await urlOf(client);
      const before = `ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO ${r}`;
      const created = `${before}; CREATE EXTENSION fuzzystrmatch`;
      const { files, models } = await chain([before, created]);
      await Effect.runPromise(applyMigrations(url, files.slice(0, 1), models[0]!, verify));
      const { message } = await Effect.runPromise(
        Effect.flip(applyMigrations(url, files, models[1]!, verify)),
      );
      assert.match(message, /levenshtein/);
      const revoke = `REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM ${r};`;
      const settled = migrationSource({
        down: "sql" in files[1]!.down ? files[1]!.down.sql : files[1]!.down,
        id: 2,
        up: files[1]!.sql.replace("COMMIT;", `${revoke}\nCOMMIT;`),
      });
      const desired = await modelOf([...declared, created, revoke].join(";\n"));
      await Effect.runPromise(applyMigrations(url, [files[0]!, settled], desired, verify));
    }),
  ),
);

/** Grants, column grants, default privileges and named owners. */
const everything = [
  "CREATE SCHEMA app",
  "CREATE TABLE a (id integer, note text)",
  "CREATE TABLE app.b (id integer)",
  "CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
  `ALTER TABLE a OWNER TO ${s}`,
  `GRANT SELECT ON app.b TO ${r} WITH GRANT OPTION`,
  `GRANT UPDATE (note) ON a TO ${r}`,
  `ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO ${r}`,
  "ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC",
  `ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT INSERT ON TABLES TO ${s}`,
  `ALTER DEFAULT PRIVILEGES FOR ROLE ${s} GRANT SELECT ON SEQUENCES TO ${r}`,
];

const managed = { managedSchemas: ["app", "public"] };

native("extract writes default privileges, reads back and is adopted", () =>
  server.withDatabase((client) =>
    withRoles(client, async () => {
      await run(client, everything);
      const result = await Effect.runPromise(extract(await urlOf(client), managed));
      assert.deepEqual(result.omitted, []);
      const written = result.parts.map((part) => part.sql).join("\n");
      assert.match(written, new RegExp(`ALTER DEFAULT PRIVILEGES FOR ROLE ${s}`));
      assert.match(written, new RegExp(`DECLARE EXTERNAL ROLE ${s}`));
      const desired = await Effect.runPromise(partsModel(result.parts));
      const up = await Effect.runPromise(firstMigration(desired));
      const files = [
        migrationSource({ down: { reason: "Fixture has no rollback SQL." }, id: 1, up }),
      ];
      // The migration builds a database that reads as the extracted one, which adopts it.
      await server.withDatabase(async (empty) => {
        await Effect.runPromise(applyMigrations(await urlOf(empty), files, desired, verify));
        const [read, original] = [await inspected(empty), await inspected(client)];
        assert.deepEqual(read.defaultPrivileges, original.defaultPrivileges);
        assert.deepEqual(read.privileges, original.privileges);
        await run(
          empty,
          roles.map((role) => `DROP OWNED BY ${role} CASCADE`),
        );
      });
      await Effect.runPromise(
        executor.adopt!(
          await urlOf(client),
          files,
          (actual, expected) => verify(actual, expected, "adopted"),
          desired,
        ),
      );
    }),
  ),
);

native("two sessions with different migration roles read the same snapshot", () =>
  server.withDatabase(async (client) => {
    const [one, two] = ["uncutsql_defaults_one", "uncutsql_defaults_two"] as const;
    await run(client, [`CREATE ROLE ${one} LOGIN SUPERUSER`, `CREATE ROLE ${two} LOGIN SUPERUSER`]);
    try {
      await withRoles(client, async () => {
        const { files, models } = await chain([everything.join(";\n")]);
        const snapshot = async (database: pg.Client, role: string) => {
          const url = new URL(await urlOf(database));
          // The embedded cluster names its user as a parameter, which wins over the URL's.
          url.searchParams.set("user", role);
          await Effect.runPromise(applyMigrations(url.href, files, models[0]!, verify));
          await database.query(`SET ROLE ${role}`);
          const read = await inSnapshot(database, async () =>
            Effect.runPromise(inspect(database, await wholeScope(database))),
          );
          await database.query("RESET ROLE");
          await run(database, [
            `REASSIGN OWNED BY ${role} TO CURRENT_USER`,
            // One statement per role: PostgreSQL fails on an entry that two of them would drop.
            ...[role, r, s].map((name) => `DROP OWNED BY ${name} CASCADE`),
          ]);
          return read;
        };
        const first = await snapshot(client, one);
        await server.withDatabase(async (second) => {
          assert.deepEqual(await snapshot(second, two), first);
        });
      });
    } finally {
      await run(client, [`DROP ROLE ${one}`, `DROP ROLE ${two}`]);
    }
  }),
);
