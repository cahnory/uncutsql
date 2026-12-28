// `adopt` on the native server (ADR 0032 Decisions 3, 5, 6 and 8, tests 4 to 7). The environment
// variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, planDatabaseMigration, planDownMigration } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource, ReplayOptions } from "@uncutsql/core";
import { dialect, encodeMigration, lowerMigration } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { applyMigrations, executor, rollbackMigration } from "../src/index.ts";
import { baseTypeSql } from "./base-type.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const sha256 = (sql: string) => createHash("sha256").update(sql, "utf8").digest("hex");

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (items) => dialect.toDatabaseSchema(items)));

/** The migrations, with down SQL, that the dialect generates between successive schema texts. */
const generate = (...texts: readonly string[]) => {
  let before = dialect.emptyDatabaseSchema!;
  const models: DatabaseSchema[] = [];
  const encode = (
    plan: Parameters<typeof lowerMigration>[0],
    from: DatabaseSchema,
    to: DatabaseSchema,
  ) => Effect.runSync(Effect.flatMap(lowerMigration(plan, from, to), encodeMigration));
  const migrations = texts.map((text, index): MigrationSource => {
    const after = modelOf(text);
    const up = planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
    const sql = encode(up, before, after);
    const down = planDownMigration(up);
    assert.notEqual(typeof down, "string");
    const downSql = encode(down as Exclude<typeof down, string>, after, before);
    before = after;
    models.push(after);
    return migrationSource({ down: downSql, id: index + 1, up: sql });
  });
  return { migrations, models };
};

const verify = (actual: DatabaseSchema, expected: DatabaseSchema) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(new Error(`Database schema differs: ${diff.changes.length}`))
      : Effect.void,
  );

const adopt = (
  url: string,
  prefix: readonly MigrationSource[],
  desired?: DatabaseSchema,
  options?: ReplayOptions,
) => executor.adopt!(url, prefix, verify, desired, options);

const adoptionFailure = async (...args: Parameters<typeof adopt>) =>
  (await Effect.runPromise(Effect.flip(adopt(...args)))).message;

/** Runs `body` with a database that plain SQL `setup` created. */
const withPlainDatabase = (
  setup: string,
  body: (client: pg.Client, url: string) => Promise<void>,
) =>
  server.withDatabase(async (client) => {
    await client.query(setup);
    await body(client, (await server.cluster()).url(client.database!));
  });

const historyRows = async (client: pg.Client) =>
  (
    await client.query(
      `SELECT id, sha256, dialect, format_version, database_json, catalog_json, server_version_num
      FROM public.__uncutsql_migrations ORDER BY id`,
    )
  ).rows;

const hasHistory = async (client: pg.Client) =>
  (await client.query("SELECT to_regclass('public.__uncutsql_migrations') AS name")).rows[0]!
    .name !== null;

const accounts = "CREATE TABLE public.accounts (id integer PRIMARY KEY, name text);";
const withEmail = `CREATE TABLE public.accounts (id integer PRIMARY KEY, name text, email text);
  CREATE INDEX accounts_email_idx ON public.accounts (email);`;
const withNotes = `${withEmail}
  CREATE TABLE public.notes (id integer PRIMARY KEY, body text NOT NULL DEFAULT 'empty');`;

const plainSecond = `CREATE TABLE accounts (id integer PRIMARY KEY, name text);
  ALTER TABLE accounts ADD COLUMN email text;
  CREATE INDEX accounts_email_idx ON accounts (email);`;

native("a plain database is adopted at migration 2, then applied and rolled back", async () => {
  const { migrations, models } = generate(accounts, withEmail, withNotes);
  // The rows apply writes for the same prefix.
  let applied: readonly Record<string, unknown>[] = [];
  await server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    await Effect.runPromise(applyMigrations(url, migrations.slice(0, 2), models[1]!, verify));
    applied = await historyRows(client);
  });
  await withPlainDatabase(plainSecond, async (client, url) => {
    await Effect.runPromise(adopt(url, migrations.slice(0, 2)));
    assert.deepEqual(await historyRows(client), applied);
    const version = (
      await client.query("SELECT current_setting('server_version_num')::integer AS version")
    ).rows[0]!.version as number;
    assert.deepEqual(
      applied.map((row) => row["server_version_num"]),
      [version, version],
    );
    assert.equal(
      (await client.query("SELECT to_regclass('public.__uncutsql_progress') AS name")).rows[0]!
        .name,
      null,
    );

    const run = () => Effect.runPromise(applyMigrations(url, migrations, models[2]!, verify));
    assert.deepEqual(await run(), { appliedIds: [3], lastAppliedId: 3 });
    assert.deepEqual(await run(), { appliedIds: [], lastAppliedId: 3 });
    const down = () => Effect.runPromise(rollbackMigration(url, migrations, models[2]!, verify));
    assert.equal((await down()).rolledBackId, 3);
    // Rolling back migration 2 verifies the result against the replayed row 1.
    assert.equal((await down()).rolledBackId, 2);
    assert.deepEqual(
      (await historyRows(client)).map((row) => row["id"]),
      [1],
    );
  });
});

native("adopting at the last migration verifies the desired model", async () => {
  const { migrations, models } = generate(accounts, withEmail);
  await withPlainDatabase(plainSecond, async (client, url) => {
    assert.equal(
      await adoptionFailure(url, migrations, modelOf(withNotes)),
      "Database schema differs: 1",
    );
    assert.equal(await hasHistory(client), false);
    await Effect.runPromise(adopt(url, migrations, models[1]!));
    assert.deepEqual(
      (await historyRows(client)).map((row) => row["id"]),
      [1, 2],
    );
  });
});

native("adopting at the last migration accepts a declared CLUSTER ON", async () => {
  const clustered = `${withEmail}
  ALTER TABLE public.accounts CLUSTER ON accounts_email_idx;`;
  const { migrations, models } = generate(accounts, withEmail, clustered);
  const plainClustered = `${plainSecond}
  ALTER TABLE accounts CLUSTER ON accounts_email_idx;`;
  await withPlainDatabase(plainClustered, async (client, url) => {
    await Effect.runPromise(adopt(url, migrations, models[2]!));
    assert.deepEqual(
      (await historyRows(client)).map((row) => row["id"]),
      [1, 2, 3],
    );
  });
});

native("a root baseline is adopted from its own ID", async () => {
  const { migrations } = generate(withEmail);
  const baseline: MigrationSource = {
    ...migrations[0]!,
    baselineCheckpoint: sha256("compacted"),
    id: 3,
  };
  await withPlainDatabase(plainSecond, async (client, url) => {
    await Effect.runPromise(adopt(url, [baseline]));
    assert.deepEqual(
      (await historyRows(client)).map((row) => [row["id"], row["sha256"]]),
      [[3, sha256("compacted")]],
    );
  });
});

native("a database with history or an unfinished migration is refused", async () => {
  const { migrations, models } = generate(accounts);
  await server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    await Effect.runPromise(applyMigrations(url, migrations, models[0]!, verify));
    assert.equal(
      await adoptionFailure(url, migrations),
      "Database already has UncutSQL migration history (__uncutsql_migrations); run apply instead of adopt",
    );
  });
  await withPlainDatabase(
    `${accounts} CREATE VIEW public.__uncutsql_progress AS SELECT 1 AS id`,
    async (client, url) => {
      assert.equal(
        await adoptionFailure(url, migrations),
        "Database already has an unfinished migration (__uncutsql_progress); run apply instead of adopt",
      );
      assert.equal(await hasHistory(client), false);
    },
  );
});

native("adopt fails on its deadline while another session holds the migration lock", async () => {
  const { migrations } = generate(accounts);
  await withPlainDatabase(accounts, async (client, url) => {
    await client.query("SELECT pg_advisory_lock(8461810105991786860)");
    const held =
      "Another uncutsql run, or a statement of an interrupted run, holds the migration lock; retry when it has finished";
    // Without a lock_timeout, the deadline is 5 s.
    const started = Date.now();
    assert.equal(await adoptionFailure(url, migrations), held);
    assert.ok(Date.now() - started >= 5000);
    const timed = `${url}${url.includes("?") ? "&" : "?"}options=${encodeURIComponent("-c lock_timeout=300ms")}`;
    assert.equal(await adoptionFailure(timed, migrations), held);
    assert.equal(await hasHistory(client), false);
  });
});

native("every object adopt cannot manage is listed in one message", async () => {
  const { migrations } = generate(accounts);
  await withPlainDatabase(
    `${accounts}
    INSERT INTO accounts VALUES (1, 'a'), (2, 'a');
    ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
    CREATE POLICY owner_only ON accounts FOR SELECT USING (true);
    CREATE RULE keep AS ON DELETE TO accounts DO INSTEAD NOTHING;
    ${baseTypeSql("positive")}`,
    async (client, url) => {
      await assert.rejects(
        client.query("CREATE UNIQUE INDEX CONCURRENTLY accounts_name_key ON accounts (name)"),
      );
      assert.equal(
        await adoptionFailure(url, migrations),
        [
          "Cannot adopt: the managed schemas hold objects UncutSQL cannot manage:",
          "unsupported index public.accounts_name_key (is invalid (a failed or interrupted concurrent build or drop): drop it with DROP INDEX CONCURRENTLY, or rebuild it with REINDEX INDEX CONCURRENTLY)",
          "unsupported type public.positive",
          "unmanaged row-level security public.accounts (enabled)",
          "unmanaged rule public.accounts.keep",
          "unmanaged policy public.accounts.owner_only",
          "Drop or move them out of the managed schemas, then run adopt again.",
        ].join("\n"),
      );
      assert.equal(await hasHistory(client), false);
    },
  );
});

const catalogued = `CREATE EXTENSION citext;
  CREATE TABLE public.accounts (id integer PRIMARY KEY, name text, state text DEFAULT 'open');
  CREATE INDEX accounts_name_idx ON public.accounts (name);
  CREATE TABLE public.notes (id integer PRIMARY KEY, body text);
  CREATE INDEX notes_body_idx ON public.notes (body);
  CREATE VIEW public.names AS SELECT id, name FROM public.accounts;
  COMMENT ON TABLE public.accounts IS 'Accounts';`;

const plainCatalogued = (version: string) => `CREATE EXTENSION citext${version};
  CREATE TABLE accounts (id integer PRIMARY KEY, name text, state text DEFAULT 'open');
  CREATE INDEX accounts_name_idx ON accounts (name);
  CREATE TABLE notes (id integer PRIMARY KEY, body text);
  CREATE INDEX notes_body_idx ON notes (body);
  CREATE VIEW names AS SELECT id, name FROM accounts;
  COMMENT ON TABLE accounts IS 'Accounts';`;

/** Physical attributes and an unmanaged schema, none of which adopt compares. */
const ignored = `ALTER TABLE accounts SET (fillfactor = 70);
  CREATE SCHEMA other;
  CREATE TABLE other.things (id integer)`;

native("each differing object has its line, and ignored attributes have none", async () => {
  const { migrations } = generate(catalogued);
  await withPlainDatabase(
    `${plainCatalogued(" VERSION '1.4'")}
    ${ignored};
    DROP INDEX accounts_name_idx;
    ALTER TABLE accounts ADD COLUMN extra integer;
    ALTER TABLE accounts ALTER COLUMN state SET DEFAULT 'new';
    CREATE OR REPLACE VIEW names AS SELECT id, name FROM accounts WHERE id > 0;
    DROP TABLE notes;
    GRANT SELECT ON accounts TO PUBLIC;
    COMMENT ON TABLE accounts IS 'Users'`,
    async (client, url) => {
      const { rows } = await client.query(
        "SELECT default_version AS version FROM pg_available_extensions WHERE name = 'citext'",
      );
      assert.equal(
        await adoptionFailure(url, migrations),
        [
          "Database differs from migration 1:",
          `  changed extension citext: version 1.4 instead of ${rows[0]!.version as string}`,
          "  missing index public.accounts_name_idx",
          "  missing table public.notes",
          "  unexpected column public.accounts.extra",
          "  changed column public.accounts.state: default 'new'::text instead of 'open'::text",
          "  changed view public.names: definition",
          "  changed privileges on table public.accounts: privileges",
          "  changed comment on table public.accounts: text Users instead of Accounts",
        ].join("\n"),
      );
      assert.equal(await hasHistory(client), false);
    },
  );
  await withPlainDatabase(`${plainCatalogued("")} ${ignored}`, async (client, url) => {
    await Effect.runPromise(adopt(url, migrations));
    assert.equal(await hasHistory(client), true);
  });
});

native("externals that do not match their declarations are refused", async () => {
  const { migrations, models } = generate(`
    DECLARE EXTERNAL TABLE auth.users (id uuid PRIMARY KEY, email text NOT NULL);
    CREATE TABLE public.profiles (id uuid PRIMARY KEY REFERENCES auth.users (id));`);
  await withPlainDatabase(
    `CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE TABLE profiles (id uuid PRIMARY KEY REFERENCES auth.users (id))`,
    async (client, url) => {
      const options = { externals: models[0]!.externals! };
      assert.equal(
        await adoptionFailure(url, migrations, undefined, options),
        "External objects do not match their declarations: table auth.users column email is missing",
      );
      assert.equal(await hasHistory(client), false);
      await client.query("ALTER TABLE auth.users ADD COLUMN email text NOT NULL");
      await Effect.runPromise(adopt(url, migrations, models[0]!, options));
      assert.equal(await hasHistory(client), true);
    },
  );
});
