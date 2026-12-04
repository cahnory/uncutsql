// Replay of a migration prefix on the native server (ADR 0032 Decisions 1, 2 and 8, tests 1 and
// 2). The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { Effect, Fiber } from "effect";
import pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource, ReplayOptions } from "@uncutsql/core";
import { dialect, encodeMigration, lowerMigration } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { applyMigrations } from "../src/index.ts";
import { replay, replayScripts, withReplayDatabase } from "../src/replay.ts";
import type { ReplaySnapshot, ReplayTarget } from "../src/replay.ts";
import { parseScript } from "../src/script.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const sha256 = (sql: string) => createHash("sha256").update(sql, "utf8").digest("hex");

const source = (id: number, sql: string): MigrationSource =>
  migrationSource({ down: { reason: "Fixture has no rollback SQL." }, id, up: sql });

const script = (id: number, ...statements: readonly string[]) =>
  source(id, ["BEGIN", ...statements, "COMMIT"].map((statement) => `${statement};\n`).join(""));

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (items) => dialect.toDatabaseSchema(items)));

/** The migrations the dialect generates between successive schema texts, and each model. */
const generate = (texts: readonly string[]) => {
  let before = dialect.emptyDatabaseSchema!;
  const models: DatabaseSchema[] = [];
  const migrations = texts.map((text, index) => {
    const after = modelOf(text);
    const migration = planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
    const sql = Effect.runSync(
      Effect.flatMap(lowerMigration(migration, before, after), encodeMigration),
    );
    before = after;
    models.push(after);
    return source(index + 1, sql);
  });
  return { migrations, models };
};

const first = `CREATE SCHEMA app;
  CREATE TYPE app.status AS ENUM ('new', 'done');
  CREATE TABLE app.orders (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    status app.status NOT NULL DEFAULT 'new',
    ref text,
    created_at timestamptz
  );
  CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql
    AS $$BEGIN NEW.created_at := now(); RETURN NEW; END$$;
  CREATE FUNCTION app.twice(a integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$SELECT a * 2$$;
  CREATE TRIGGER touch BEFORE INSERT ON app.orders FOR EACH ROW EXECUTE FUNCTION app.touch();
  CREATE VIEW app.refs AS SELECT id, ref FROM app.orders;
  COMMENT ON TABLE app.orders IS 'Orders';
  COMMENT ON COLUMN app.orders.ref IS 'Reference';`;

const second = first.replace("'new', 'done'", "'new', 'done', 'shipped'");

const third = `${second}
  CREATE TABLE app.shipments (id integer PRIMARY KEY, status app.status NOT NULL DEFAULT 'shipped');`;

const fourth = `${third}
  CREATE INDEX CONCURRENTLY orders_ref_idx ON app.orders (ref);
  COMMENT ON INDEX app.orders_ref_idx IS 'By reference';`;

const prefix = generate([first, second, third, fourth]);

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(
          new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
        )
      : Effect.void,
  );

/** The history rows apply writes for `migrations` on a new database. */
const appliedRows = (migrations: readonly MigrationSource[], desired: DatabaseSchema) =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    await Effect.runPromise(applyMigrations(url, migrations, desired, verify));
    const { rows } = await client.query(
      `SELECT id, database_json, catalog_json FROM public.__uncutsql_migrations ORDER BY id`,
    );
    return rows.map((row) => ({
      fingerprint: JSON.parse(row.catalog_json) as unknown,
      id: row.id as number,
      model: JSON.parse(row.database_json) as unknown,
    }));
  });

const rowsOf = (snapshots: readonly ReplaySnapshot[]) =>
  snapshots.map(({ fingerprint, migration, model }) => ({
    fingerprint: JSON.parse(JSON.stringify(fingerprint)) as unknown,
    id: migration.id,
    model: JSON.parse(JSON.stringify(model)) as unknown,
  }));

/** Runs `body` with a target database: its open client and URL. */
const withTarget = <A>(
  body: (target: ReplayTarget, client: pg.Client, url: string) => Promise<A>,
) =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    return body({ session: client, url }, client, url);
  });

const replayOn = (
  target: ReplayTarget | undefined,
  migrations: readonly MigrationSource[],
  options: ReplayOptions = {},
) =>
  withReplayDatabase(target, options, (session) => replay(session, migrations, options.externals));

const temporaryName = (client: pg.Client) =>
  `__uncutsql_replay_${sha256(client.database!).slice(0, 16)}`;

const databaseExists = async (client: pg.Client, name: string) =>
  (await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rows.length > 0;

const failureOf = async <A, E>(effect: Effect.Effect<A, E>): Promise<E> =>
  Effect.runPromise(Effect.flip(effect));

const messageOf = async <A>(effect: Effect.Effect<A, Error>) => (await failureOf(effect)).message;

native("replayed snapshots equal the history rows apply writes", async () => {
  assert.match(prefix.migrations[1]!.sql, /ADD VALUE 'shipped'/);
  assert.match(prefix.migrations[2]!.sql, /'shipped'/);
  assert.match(prefix.migrations[3]!.sql, /COMMIT;\nCREATE INDEX CONCURRENTLY/);
  const expected = await appliedRows(prefix.migrations, prefix.models[3]!);
  await withTarget(async (target, client) => {
    let seen: string | undefined;
    const snapshots = await Effect.runPromise(
      withReplayDatabase(target, {}, (session) =>
        replay(session, prefix.migrations, {}, () =>
          // Before the rollback, inside the replay transaction.
          Effect.promise(async () => {
            seen = String(
              (await session.query("SELECT to_regclass('app.shipments')::text AS name")).rows[0]?.[
                "name"
              ],
            );
          }),
        ),
      ),
    );
    assert.equal(seen, "app.shipments");
    assert.deepEqual(rowsOf(snapshots), expected);
    assert.deepEqual(
      snapshots.map(({ migration }) => migration),
      prefix.migrations,
    );
    assert.equal(await databaseExists(client, temporaryName(client)), false);
  });
});

native("a root baseline prefix replays as apply records it", async () => {
  const baseline: MigrationSource = {
    ...generate([third]).migrations[0]!,
    baselineCheckpoint: prefix.migrations[2]!.sha256,
    id: 3,
  };
  const migrations = [baseline, prefix.migrations[3]!];
  const expected = await appliedRows(migrations, prefix.models[3]!);
  await withTarget(async (target) => {
    const snapshots = await Effect.runPromise(replayOn(target, migrations));
    assert.deepEqual(rowsOf(snapshots), expected);
  });
});

native("an invalid prefix is refused before any query", async () => {
  const session = {
    query: () => Promise.reject(new Error("queried")),
  };
  assert.equal(await messageOf(replay(session, [])), "Expected a migration prefix");
  assert.equal(
    await messageOf(replay(session, [prefix.migrations[1]!])),
    "Invalid migration IDs, SQL or checksums",
  );
  assert.match(
    await messageOf(replay(session, [source(1, "CREATE TABLE t (a integer);")])),
    /^Invalid migration script: /,
  );
});

native("a parsed script failure reports its tip ID and rolls back on the same session", () =>
  server.withDatabase(async (client) => {
    const script = await Effect.runPromise(
      parseScript(
        "BEGIN;\nCREATE TABLE public.t (id integer);\nCOMMIT;\nCREATE INDEX CONCURRENTLY t_missing ON public.t (missing);\n",
      ),
    );
    const error = await failureOf(
      replayScripts(client, [{ migration: { id: 7 }, script }], undefined, undefined, {
        nothingWritten: "Nothing was written.",
      }),
    );
    assert.equal(error.migrationId, 7);
    assert.equal(error.statementNumber, 4);
    assert.equal(error.statementCount, 4);
    assert.match(
      error.message,
      /^Replay of migration 7 failed at statement 4 of 4 .*Nothing was written\.$/,
    );
    const { rows } = await client.query("SELECT to_regclass('public.t') AS t");
    assert.deepEqual(rows, [{ t: null }]);
  }),
);

const declarations = `
  DECLARE EXTERNAL EXTENSION citext SCHEMA extensions;
  DECLARE EXTERNAL EXTENSION pg_trgm SCHEMA extensions;
  DECLARE EXTERNAL TYPE auth.role AS ENUM ('member', 'admin');
  DECLARE EXTERNAL TABLE auth.users (
    id uuid PRIMARY KEY,
    email text NOT NULL UNIQUE,
    handle extensions.citext,
    role auth.role NOT NULL,
    UNIQUE (id, role)
  );
  DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid STABLE;
  DECLARE EXTERNAL FUNCTION auth.normalize(text) RETURNS text IMMUTABLE;
  DECLARE EXTERNAL FUNCTION auth.ids(auth.role) RETURNS SETOF uuid STABLE;
  DECLARE EXTERNAL FUNCTION auth.touch() RETURNS trigger;`;

const managed = `${declarations}
  CREATE TABLE profiles (
    id integer PRIMARY KEY,
    user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users (id),
    email text REFERENCES auth.users (email),
    role auth.role NOT NULL DEFAULT 'member',
    handle extensions.citext UNIQUE,
    title text,
    score real DEFAULT extensions.similarity('a', 'b'),
    CONSTRAINT similar_title CHECK (extensions.similarity(title, 'x') < 1),
    CONSTRAINT own CHECK (user_id <> auth.uid() OR role = 'admin'),
    CONSTRAINT normal CHECK (title = auth.normalize(title))
  );
  CREATE INDEX profiles_title_trgm ON profiles USING gin (title extensions.gin_trgm_ops);
  CREATE INDEX profiles_title_gist ON profiles USING gist (title extensions.gist_trgm_ops);
  CREATE INDEX profiles_normal ON profiles (auth.normalize(title));
  CREATE TRIGGER touch BEFORE UPDATE ON profiles FOR EACH ROW EXECUTE FUNCTION auth.touch();
  CREATE FUNCTION mine(who uuid DEFAULT auth.uid()) RETURNS integer LANGUAGE sql STABLE
    AS $$SELECT id FROM public.profiles WHERE user_id = who$$;
  CREATE VIEW members AS
    SELECT p.id, u.email, u.role, u.handle, auth.uid() AS viewer,
      extensions.similarity(p.title, u.email) AS score
    FROM profiles p JOIN auth.users u ON u.id = p.user_id
    WHERE u.role = 'member';
  CREATE VIEW admins AS SELECT auth.ids('admin') AS id;`;

const changed = `${managed}
  CREATE TABLE notes (
    id integer PRIMARY KEY,
    author uuid,
    role auth.role,
    CONSTRAINT author FOREIGN KEY (author, role) REFERENCES auth.users (id, role)
  );`;

/** The real objects behind {@link declarations}, with what a declaration leaves out. */
const realObjects = `
  CREATE SCHEMA extensions;
  CREATE EXTENSION citext SCHEMA extensions;
  CREATE EXTENSION pg_trgm SCHEMA extensions;
  CREATE SCHEMA auth;
  CREATE TYPE auth.role AS ENUM ('member', 'admin');
  CREATE TABLE auth.users (
    created_at timestamptz NOT NULL DEFAULT now(),
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text NOT NULL CONSTRAINT users_email UNIQUE,
    handle extensions.citext,
    role auth.role NOT NULL DEFAULT 'member',
    UNIQUE (id, role)
  );
  INSERT INTO auth.users (email) VALUES ('a@example.com');
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE plpgsql STABLE
    AS $$BEGIN RETURN (SELECT id FROM auth.users LIMIT 1); END$$;
  CREATE FUNCTION auth.normalize(value text) RETURNS text LANGUAGE plpgsql IMMUTABLE
    AS $$BEGIN RETURN lower(value); END$$;
  CREATE FUNCTION auth.ids(wanted auth.role) RETURNS SETOF uuid LANGUAGE plpgsql STABLE
    AS $$BEGIN RETURN QUERY SELECT id FROM auth.users WHERE role = wanted; END$$;
  CREATE FUNCTION auth.touch() RETURNS trigger LANGUAGE plpgsql
    AS $$BEGIN RETURN NEW; END$$;`;

native("replay over stand-ins equals apply over the real external objects", async () => {
  const { migrations, models } = generate([managed, changed]);
  const desired = models[1]!;
  const expected = await server.withDatabase(async (client) => {
    await client.query(realObjects);
    const url = (await server.cluster()).url(client.database!);
    await Effect.runPromise(applyMigrations(url, migrations, desired, verify));
    const { rows } = await client.query(
      `SELECT id, database_json, catalog_json FROM public.__uncutsql_migrations ORDER BY id`,
    );
    return rows.map((row) => ({
      fingerprint: JSON.parse(row.catalog_json) as unknown,
      id: row.id as number,
      model: JSON.parse(row.database_json) as unknown,
    }));
  });
  await withTarget(async (target) => {
    const snapshots = await Effect.runPromise(
      replayOn(target, migrations, { externals: desired.externals! }),
    );
    assert.deepEqual(rowsOf(snapshots), expected);
    assert.deepEqual(
      snapshots[1]!.model.namespaces?.map(({ name }) => name),
      ["public"],
    );
  });
});

native("external extensions are created after the ones they require", async () => {
  await withTarget(async (target) => {
    const extensions = ["earthdistance", "cube"].map((name) => ({ name, schema: "extensions" }));
    const snapshots = await Effect.runPromise(
      replayOn(target, prefix.migrations, { externals: { extensions } }),
    );
    assert.equal(snapshots.length, 4);
  });
});

native("a stand-in the server cannot create is named", async () => {
  await withTarget(async (target) => {
    assert.match(
      await messageOf(
        replayOn(target, prefix.migrations, {
          externals: { extensions: [{ name: "no_such_extension", schema: "extensions" }] },
        }),
      ),
      /^Replay cannot create the stand-in for external extension no_such_extension: .*Nothing was written to the target database\.$/,
    );
  });
});

native("an undeclared external object fails with the declaration hint", async () => {
  await withTarget(async (target) => {
    for (const statement of [
      "CREATE VIEW v AS SELECT id FROM auth.users",
      "CREATE TABLE t (a uuid DEFAULT gen_missing_uuid())",
      "CREATE TABLE t (a extensions.citext)",
      "CREATE TABLE auth.t (a integer)",
    ]) {
      assert.match(
        await messageOf(replayOn(target, [script(1, statement)])),
        /\. If it is an external object, declare it in the schema files\. Nothing was written to the target database\.$/,
        statement,
      );
    }
  });
});

native("the temporary database is dropped after a failure, and a leftover first", async () => {
  await withTarget(async (target, client) => {
    const name = temporaryName(client);
    await client.query(`CREATE DATABASE "${name}"`);
    const leftover = new pg.Client({
      connectionString: (await server.cluster()).url(name),
    });
    leftover.on("error", () => undefined);
    await leftover.connect();
    await leftover.query("CREATE TABLE stale (a integer)");
    const failing = [
      script(1, "CREATE TABLE a (x integer)"),
      script(2, "CREATE TABLE stale (x integer)"),
      script(3, "CREATE TABLE b (x integer)", "CREATE TABLE c (x nosuchtype)"),
    ];
    const error = await failureOf(replayOn(target, failing));
    await leftover.end().catch(() => undefined);
    assert.equal(
      error.message,
      'Replay of migration 3 failed at statement 3 of 4 (CREATE TABLE c (x nosuchtype)): type "nosuchtype" does not exist. If it is an external object, declare it in the schema files. Nothing was written to the target database.',
    );
    assert.equal(await databaseExists(client, name), false);
    // A failing step is numbered over the whole script.
    const step = source(
      1,
      "BEGIN;\nCREATE TABLE a (x integer);\nCOMMIT;\nCREATE INDEX CONCURRENTLY a_y ON a (y);\n",
    );
    assert.equal(
      await messageOf(replayOn(target, [step])),
      'Replay of migration 1 failed at statement 4 of 4 (CREATE INDEX CONCURRENTLY a_y ON a (y)): column "y" does not exist. Nothing was written to the target database.',
    );
    assert.equal(await databaseExists(client, name), false);
  });
});

native("an interrupted run drops the temporary database", async () => {
  await withTarget(async (target, client) => {
    const name = temporaryName(client);
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fiber = Effect.runFork(
      withReplayDatabase(target, {}, () => Effect.andThen(Effect.sync(started), Effect.never)),
    );
    await running;
    assert.equal(await databaseExists(client, name), true);
    await Effect.runPromise(Fiber.interrupt(fiber));
    assert.equal(await databaseExists(client, name), false);
  });
});

native("a temporary database that cannot be dropped is named", async () => {
  await server.withDatabase(async (admin) => {
    const cluster = await server.cluster();
    const url = cluster.url(admin.database!);
    const session = new pg.Client({ connectionString: url });
    session.on("error", () => undefined);
    await session.connect();
    const pid = (await session.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid as number;
    const name = temporaryName(admin);
    try {
      const message = await messageOf(
        withReplayDatabase({ session, url }, {}, () =>
          Effect.flatMap(
            Effect.promise(() => admin.query("SELECT pg_terminate_backend($1, 5000)", [pid])),
            () => replay({ query: () => Promise.reject(new Error("unused")) }, []),
          ),
        ),
      );
      assert.match(
        message,
        new RegExp(
          `^Expected a migration prefix\\. Cannot drop the replay database "${name}" on the target's server: .*Drop it with DROP DATABASE "${name}" WITH \\(FORCE\\)\\.$`,
        ),
      );
    } finally {
      await session.end().catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  });
});

native("the temporary database copies the target's locale provider", async () => {
  const cluster = await server.cluster();
  await server.withDatabase(async (admin) => {
    const name = `${admin.database!}_icu`;
    await admin.query(
      `CREATE DATABASE "${name}" TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'en'`,
    );
    const client = new pg.Client({ connectionString: cluster.url(name) });
    await client.connect();
    const locale = `SELECT encoding, datlocprovider, datcollate, datctype, datlocale
      FROM pg_database WHERE datname = current_database()`;
    try {
      const expected = (await client.query(locale)).rows;
      const actual = await Effect.runPromise(
        withReplayDatabase({ session: client, url: cluster.url(name) }, {}, (session) =>
          Effect.promise(async () => (await session.query(locale)).rows),
        ),
      );
      assert.deepEqual(actual, expected);
    } finally {
      await client.end();
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    }
  });
});

native("a role without CREATEDB gets the remedy", async () => {
  await server.withDatabase(async (client) => {
    const role = `uncutsql_nocreatedb_${process.pid}`;
    await client.query(`CREATE ROLE ${role} LOGIN`);
    const url = new URL((await server.cluster()).url(client.database!));
    if (url.searchParams.has("user")) {
      url.searchParams.set("user", role);
    } else {
      url.username = role;
    }
    const session = new pg.Client({ connectionString: url.href });
    try {
      await session.connect();
      assert.equal(
        await messageOf(replayOn({ session, url: url.href }, prefix.migrations)),
        "Cannot create the replay database on the target's server (permission denied to create database). Grant CREATEDB to this role, or pass --replay-database with an empty database on a PostgreSQL 18 server.",
      );
    } finally {
      await session.end();
      await client.query(`DROP ROLE ${role}`);
    }
  });
});

native("without a target, a replay database must be supplied", async () => {
  assert.equal(
    await messageOf(replayOn(undefined, prefix.migrations)),
    "PostgreSQL compaction replays migrations in a database: pass --replay-database with an empty database on a PostgreSQL 18 server",
  );
});

native("a supplied database must be empty and is left unchanged", async () => {
  await server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const objects = async () =>
      (
        await client.query(`SELECT
          (SELECT count(*) FROM pg_class)::integer AS relations,
          (SELECT count(*) FROM pg_type)::integer AS types,
          (SELECT count(*) FROM pg_proc)::integer AS functions,
          (SELECT count(*) FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%')::integer AS schemas`)
      ).rows;
    const before = await objects();
    const options = { replayDatabase: url };
    const snapshots = await Effect.runPromise(replayOn(undefined, prefix.migrations, options));
    assert.equal(snapshots.length, 4);
    assert.deepEqual(await objects(), before);
    // It can be reused, and a failure leaves it unchanged too.
    await failureOf(
      replayOn(undefined, [script(1, "CREATE TABLE a (x integer)", "DROP TABLE b")], options),
    );
    assert.deepEqual(await objects(), before);

    await client.query("CREATE TABLE t (a integer)");
    assert.equal(
      await messageOf(replayOn(undefined, prefix.migrations, options)),
      "The replay database must be empty: it holds table public.t",
    );
    await client.query(`CREATE SCHEMA app; CREATE SCHEMA other;
      CREATE TYPE mood AS ENUM ('ok'); CREATE VIEW v AS SELECT 1 AS a`);
    assert.equal(
      await messageOf(replayOn(undefined, prefix.migrations, options)),
      "The replay database must be empty: it holds schema app, schema other, type public.mood and 2 more",
    );
  });
});

native("a replay URL's password never appears in messages", async () => {
  await server.withDatabase(async (client) => {
    const cluster = await server.cluster();
    const secret = "s3cretpw";
    const withPassword = (database: string) => {
      const url = new URL(cluster.url(database));
      url.searchParams.set("password", secret);
      return url.href;
    };
    const messages = [
      await messageOf(
        replayOn(undefined, prefix.migrations, {
          replayDatabase: withPassword("missing_database"),
        }),
      ),
      // A server error that quotes the password, on a supplied and on a temporary database.
      await messageOf(
        replayOn(undefined, [script(1, `CREATE TABLE a (x ${secret})`)], {
          replayDatabase: withPassword(client.database!),
        }),
      ),
      await messageOf(
        replayOn({ session: client, url: withPassword(client.database!) }, [
          script(1, `CREATE TABLE a (x ${secret})`),
        ]),
      ),
    ];
    assert.match(messages[0]!, /^Cannot connect to .*password=\*\*\*/);
    for (const message of messages) {
      assert.doesNotMatch(message, new RegExp(secret));
      assert.match(message, /\*\*\*/);
    }
  });
});
