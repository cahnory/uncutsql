// The externals preflight and the down check (ADR 0038 Decisions 2, 3 and 6) on the native server.
// The sources carry what their SQL relies on, as the dialect reports it. The environment variables
// of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, planDatabaseMigration, planDownMigration } from "@uncutsql/core";
import type {
  DatabaseExternals,
  DatabaseMigration,
  DatabaseSchema,
  ExternalUse,
  MigrationSource,
} from "@uncutsql/core";
import { dialect, encodeMigration, lowerMigration } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { openClient, parseTarget } from "../src/connection.ts";
import { applyMigrations, rollbackMigration } from "../src/index.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (items) => dialect.toDatabaseSchema(items)));

const encode = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(Effect.flatMap(lowerMigration(migration, before, after), encodeMigration));

/** What each of `documents` relies on, in a replay of them all seeded with `externals`. */
const reliedOn = (
  documents: readonly string[],
  externals: DatabaseExternals,
): readonly DatabaseExternals[] => {
  const parts = documents.map((sql) => Effect.runSync(dialect.parse(sql)));
  const uses: ExternalUse[] = [];
  Effect.runSync(
    dialect.toDatabaseSchema(dialect.combineSchemas!(parts), "after", {
      externals,
      onExternalUse: (use) => uses.push(use),
    }),
  );
  return documents.map((_, document) => {
    const own = uses.filter((use) => use.document === document).map((use) => use.externals);
    return {
      enums: own.flatMap((item) => item.enums ?? []),
      extensions: own.flatMap((item) => item.extensions ?? []),
      functions: own.flatMap((item) => item.functions ?? []),
      tables: own.flatMap((item) => item.tables ?? []),
    };
  });
};

/**
 * The generated files between the successive `schemas`, each declaring `declarations`, with what
 * their up and down SQL rely on. `bare` is the same files without it.
 */
const chain = (declarations: string, schemas: readonly string[]) => {
  const models = ["", ...schemas].map((text) => modelOf(`${declarations}\n${text}`));
  const steps = models.slice(1).map((after, index) => {
    const before = models[index]!;
    const up = planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
    const sql = encode(up, before, after);
    const down = planDownMigration(up);
    assert.ok(typeof down !== "string", String(down));
    return { down: encode(down, after, before), sql };
  });
  const bare = steps.map((step, index) =>
    migrationSource({ down: step.down, id: index + 1, up: step.sql }),
  );
  const desired = models.at(-1)!;
  const lock = desired.externals!;
  const ups = reliedOn(
    bare.map((file) => file.sql),
    lock,
  );
  const files: readonly MigrationSource[] = bare.map((file, index) => {
    const downs = reliedOn(
      [...bare.slice(0, index + 1).map((item) => item.sql), steps[index]!.down],
      lock,
    );
    return {
      ...file,
      down: { externals: downs.at(-1)!, sql: steps[index]!.down },
      externals: ups[index]!,
    };
  });
  return { bare, desired, files, models };
};

type Chain = ReturnType<typeof chain>;

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.die(new Error(`Database schema differs (${stage}): ${diff.changes.length}`))
      : Effect.void,
  );

const apply = (target: string, files: readonly MigrationSource[], desired: DatabaseSchema) =>
  Effect.runPromise(applyMigrations(target, files, desired, verify));

const applyFailure = (target: string, files: readonly MigrationSource[], desired: DatabaseSchema) =>
  Effect.runPromise(Effect.flip(applyMigrations(target, files, desired, verify)));

/** The rollback of the migration `id` of `files`, the database tip. */
const rollback = (target: string, { models }: Chain, file: MigrationSource) =>
  rollbackMigration(target, [file], models[file.id - 1]!, verify, {
    id: file.id,
    sha256: file.sha256,
  });

const withTarget = (setup: string, use: (client: pg.Client, target: string) => Promise<void>) =>
  server.withDatabase(async (client) => {
    await client.query(setup);
    await use(client, (await server.cluster()).url(client.database!));
  });

const relation = async (client: pg.Client, name: string): Promise<boolean> =>
  (await client.query("SELECT to_regclass($1) IS NOT NULL AS found", [name])).rows[0]!.found;

const historyIds = async (client: pg.Client): Promise<readonly number[]> =>
  (await client.query('SELECT id FROM public."__uncutsql_migrations" ORDER BY id')).rows.map(
    (row) => row.id as number,
  );

const declarations =
  "DECLARE EXTERNAL TABLE auth.users (id uuid PRIMARY KEY, mail text NOT NULL UNIQUE);";
const users =
  "CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY, mail text NOT NULL UNIQUE)";

const a = "CREATE TABLE a (x integer);";
const byMail = "CREATE TABLE b (mail text REFERENCES auth.users (mail));";
const byId = "CREATE TABLE c (u uuid REFERENCES auth.users);";
/** Migration 2 relies on the column `mail`, migration 3 on the primary key. */
const three = () => chain(declarations, [a, `${a} ${byMail}`, `${a} ${byMail} ${byId}`]);

const header =
  "External objects are not compatible with the migrations to apply; nothing was applied:";
const windows =
  "Migrations relying on each external (change one before the first or after the last):";

native("a column a middle migration needs: nothing applied, no history table", async () => {
  const { desired, files } = three();
  await withTarget(
    "CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY)",
    async (client, target) => {
      const error = await applyFailure(target, files, desired);
      assert.equal(
        error.message,
        [
          header,
          "  table auth.users column mail is missing: needed by migration 2",
          "  table auth.users has no unique key on (mail): needed by migration 2",
          windows,
          "  table auth.users: 2–3",
        ].join("\n"),
      );
      assert.deepEqual(error.appliedIds, []);
      assert.equal(await relation(client, "public.a"), false);
      assert.equal(await relation(client, 'public."__uncutsql_migrations"'), false);
    },
  );
});

native("a compatible range applies and rolls back", async () => {
  const migrations = three();
  const { desired, files } = migrations;
  await withTarget(users, async (client, target) => {
    assert.deepEqual(await apply(target, files, desired), {
      appliedIds: [1, 2, 3],
      lastAppliedId: 3,
    });
    assert.deepEqual(await Effect.runPromise(rollback(target, migrations, files[2]!)), {
      appliedIds: [],
      lastAppliedId: 2,
      rolledBackId: 3,
    });
    assert.deepEqual(await historyIds(client), [1, 2]);
  });
});

native("a rollback recreating a foreign key to a changed key column does nothing", async () => {
  const migrations = chain(declarations, [`${a} ${byId}`, `${a} CREATE TABLE c (u uuid);`]);
  const { desired, files } = migrations;
  await withTarget(users, async (client, target) => {
    await apply(target, files, desired);
    await client.query("ALTER TABLE auth.users ALTER id TYPE text");
    const error = await Effect.runPromise(Effect.flip(rollback(target, migrations, files[1]!)));
    assert.equal(
      error.message,
      [
        "External objects are not compatible with the rollback of migration 2; nothing was rolled back:",
        "  table auth.users column id is text, declared uuid: needed by the down script of migration 2",
        windows,
        "  table auth.users: 2",
      ].join("\n"),
    );
    const keys = await client.query("SELECT FROM pg_constraint WHERE contype = 'f'");
    assert.equal(keys.rows.length, 0);
    assert.deepEqual(await historyIds(client), [1, 2]);
  });
});

native("an external changed between two up transactions fails the second one", async () => {
  const { desired, files } = three();
  await withTarget(users, async (client, target) => {
    let verified = 0;
    // The second history verification opens the transaction of migration 2.
    const changing = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
      Effect.gen(function* () {
        if (stage === "applied" && ++verified === 2) {
          yield* Effect.promise(() =>
            client.query("ALTER TABLE auth.users ALTER mail DROP NOT NULL"),
          );
        }
        yield* verify(actual, expected, stage);
      });
    const error = await Effect.runPromise(
      Effect.flip(applyMigrations(target, files, desired, changing)),
    );
    assert.equal(
      error.message,
      "External objects do not match their declarations: table auth.users column mail is nullable, declared NOT NULL; migrations 1 were committed before this failure",
    );
    assert.deepEqual(error.appliedIds, [1]);
    assert.deepEqual(await historyIds(client), [1]);
  });
});

/** Waits until a backend of this database waits for a lock. */
const waitingForLock = async (client: pg.Client): Promise<void> => {
  for (let attempt = 0; attempt < 400; attempt++) {
    const { rows } = await client.query(
      `SELECT FROM pg_stat_activity WHERE datname = current_database() AND state = 'active'
        AND wait_event_type = 'Lock'`,
    );
    if (rows.length) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("No backend waits for a lock");
};

/** Runs `use` with a second client of `target`. */
const withSecondClient = async (target: string, use: (client: pg.Client) => Promise<void>) => {
  const client = await Effect.runPromise(Effect.flatMap(parseTarget(target), openClient));
  try {
    await use(client);
  } finally {
    await client.end();
  }
};

native("resuming a partly rolled-back migration checks its down externals", async () => {
  const indexed = `${a} CREATE INDEX CONCURRENTLY a_x ON a (x); CREATE TABLE b (mail text);`;
  const migrations = chain(declarations, [`${a} ${byMail}`, indexed]);
  const { desired, files } = migrations;
  const refusal = [
    "External objects are not compatible with the rollback of migration 2; nothing was rolled back:",
    "  table auth.users column mail is nullable, declared NOT NULL: needed by the down script of migration 2",
    windows,
    "  table auth.users: 2",
  ].join("\n");
  const nullable = "ALTER TABLE auth.users ALTER mail DROP NOT NULL";
  const required = "ALTER TABLE auth.users ALTER mail SET NOT NULL";
  await withTarget(users, async (client, target) => {
    await apply(target, files, desired);
    const url = new URL(target);
    url.searchParams.set("options", "-c lock_timeout=1s");
    await withSecondClient(target, async (reader) => {
      await reader.query("BEGIN");
      await reader.query("SELECT count(*) FROM a");
      const stopped = await Effect.runPromise(
        Effect.flip(rollback(url.href, migrations, files[1]!)),
      );
      assert.match(stopped.message, /^The rollback of migration 2 stopped at statement/);
      await reader.query("COMMIT");
    });
    const failed = () => Effect.runPromise(Effect.flip(rollback(target, migrations, files[1]!)));
    // Refused by the preflight.
    await client.query(nullable);
    assert.equal((await failed()).message, refusal);
    await client.query(required);
    // Changed after the preflight: the progress table holds the resuming transaction back.
    await withSecondClient(target, async (owner) => {
      await owner.query("BEGIN");
      await owner.query('LOCK TABLE public."__uncutsql_progress" IN ACCESS EXCLUSIVE MODE');
      await owner.query(nullable);
      const pending = failed();
      await waitingForLock(client);
      await owner.query("COMMIT");
      const error = await pending;
      assert.equal(error.message, refusal);
      assert.equal(error.migrationId, 2);
    });
    assert.deepEqual(await historyIds(client), [1, 2]);
    await client.query(required);
    assert.deepEqual(await Effect.runPromise(rollback(target, migrations, files[1]!)), {
      appliedIds: [],
      lastAppliedId: 1,
      rolledBackId: 2,
    });
  });
});

native("sources without externals: apply relies on all, down checks nothing", async () => {
  const migrations = chain(declarations, [a, `${a} CREATE TABLE d (y integer);`]);
  const { bare, desired } = migrations;
  await withTarget("CREATE SCHEMA auth", async (client, target) => {
    assert.equal(
      (await applyFailure(target, bare, desired)).message,
      [
        header,
        "  table auth.users is missing: needed by migrations 1, 2",
        windows,
        "  table auth.users: 1–2",
      ].join("\n"),
    );
    assert.equal(await relation(client, 'public."__uncutsql_migrations"'), false);
    await client.query("CREATE TABLE auth.users (id uuid PRIMARY KEY, mail text NOT NULL UNIQUE)");
    await apply(target, bare, desired);
    await client.query("DROP TABLE auth.users");
    assert.deepEqual(await Effect.runPromise(rollback(target, migrations, bare[1]!)), {
      appliedIds: [],
      lastAppliedId: 1,
      rolledBackId: 2,
    });
  });
});
