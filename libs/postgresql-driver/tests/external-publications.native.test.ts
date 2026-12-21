// External publications, wrappers and servers (ADR 0073 Decision 17.2 and 17.3, PGC-11-7): the
// apply-time check, the managed members of an external publication, and adopt through the
// stand-ins. The environment variables of `native.test.ts` apply.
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

import { applyMigrations, executor, rollbackMigration } from "../src/index.ts";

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
      foreignData: own.flatMap((item) => item.foreignData ?? []),
      functions: own.flatMap((item) => item.functions ?? []),
      publications: own.flatMap((item) => item.publications ?? []),
      tables: own.flatMap((item) => item.tables ?? []),
    };
  });
};

/** The generated files between the successive `schemas`, each declaring `declarations`. */
const chain = (declarations: string, schemas: readonly string[]) => {
  const models = ["", ...schemas].map((text) => modelOf(`${declarations}\n${text}`));
  const steps = models.slice(1).map((after, index) => {
    const before = models[index]!;
    const up = planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
    const down = planDownMigration(up);
    assert.ok(typeof down !== "string", String(down));
    return { down: encode(down, after, before), sql: encode(up, before, after) };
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
  const files: readonly MigrationSource[] = bare.map((file, index) => ({
    ...file,
    down: {
      externals: reliedOn(
        [...bare.slice(0, index + 1).map((item) => item.sql), steps[index]!.down],
        lock,
      ).at(-1)!,
      sql: steps[index]!.down,
    },
    externals: ups[index]!,
  }));
  return { bare, desired, files, models };
};

type Chain = ReturnType<typeof chain>;

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(new Error(`Database schema differs (${stage}): ${diff.changes.length}`))
      : Effect.void,
  );

const apply = (target: string, files: readonly MigrationSource[], desired: DatabaseSchema) =>
  Effect.runPromise(applyMigrations(target, files, desired, verify));

const failure = async (
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
) =>
  (await Effect.runPromise(Effect.flip(applyMigrations(target, files, desired, verify)))).message;

const rollback = (target: string, { models }: Chain, file: MigrationSource) =>
  rollbackMigration(target, [file], models[file.id - 1]!, verify, {
    id: file.id,
    sha256: file.sha256,
  });

const urlOf = async (client: pg.Client) => (await server.cluster()).url(client.database!);

/** The members of `supabase_realtime`, as `schema.table`. */
const members = async (client: pg.Client): Promise<readonly string[]> =>
  (
    await client.query(
      `SELECT schemaname || '.' || tablename AS name FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' ORDER BY 1`,
    )
  ).rows.map((row) => row.name as string);

/** What the platform created before the first migration, including a member in a schema it owns. */
const platform = `CREATE PUBLICATION supabase_realtime;
  CREATE SCHEMA realtime;
  CREATE TABLE realtime.subscription (id integer PRIMARY KEY);
  ALTER PUBLICATION supabase_realtime ADD TABLE realtime.subscription`;

const declaration = "DECLARE EXTERNAL PUBLICATION supabase_realtime;";
const tables = "CREATE TABLE messages (id integer PRIMARY KEY); CREATE TABLE rooms (id integer);";
const member = "ALTER PUBLICATION supabase_realtime ADD TABLE messages;";

native("an external publication that the schema files do not declare is ignored by apply", () =>
  server.withDatabase(async (client) => {
    await client.query(platform);
    const target = await urlOf(client);
    const { desired, files } = chain("", [tables]);
    assert.deepEqual(await apply(target, files, desired), { appliedIds: [1], lastAppliedId: 1 });
    await client.query("ALTER PUBLICATION supabase_realtime ADD TABLE messages");
    assert.deepEqual(await apply(target, files, desired), { appliedIds: [], lastAppliedId: 1 });
  }),
);

native("managed members of an external publication apply, roll back and drift", () =>
  server.withDatabase(async (client) => {
    await client.query(platform);
    const target = await urlOf(client);
    const migrations = chain(declaration, [tables, `${tables} ${member}`]);
    const { desired, files } = migrations;
    assert.deepEqual(await apply(target, files, desired), {
      appliedIds: [1, 2],
      lastAppliedId: 2,
    });
    // The platform's own member is neither compared nor removed.
    assert.deepEqual(await members(client), ["public.messages", "realtime.subscription"]);
    assert.deepEqual(await apply(target, files, desired), { appliedIds: [], lastAppliedId: 2 });

    await client.query("ALTER PUBLICATION supabase_realtime DROP TABLE messages");
    assert.match(await failure(target, files, desired), /differs/);
    await client.query("ALTER PUBLICATION supabase_realtime ADD TABLE messages, rooms");
    assert.match(await failure(target, files, desired), /differs/);
    await client.query("ALTER PUBLICATION supabase_realtime DROP TABLE rooms");
    assert.deepEqual(await apply(target, files, desired), { appliedIds: [], lastAppliedId: 2 });

    assert.deepEqual(await Effect.runPromise(rollback(target, migrations, files[1]!)), {
      appliedIds: [],
      lastAppliedId: 1,
      rolledBackId: 2,
    });
    assert.deepEqual(await members(client), ["realtime.subscription"]);
  }),
);

native(
  "a missing external publication, server and wrapper are reported and nothing is applied",
  () =>
    server.withDatabase(async (client) => {
      const a = "CREATE TABLE a (x integer);";
      const m = "CREATE TABLE m (id integer PRIMARY KEY); ALTER PUBLICATION p ADD TABLE m;";
      const f = "CREATE FOREIGN TABLE f (x integer) SERVER s;";
      const w = "CREATE SERVER mine FOREIGN DATA WRAPPER w;";
      const { desired, files } = chain(
        "DECLARE EXTERNAL PUBLICATION p; DECLARE EXTERNAL SERVER s; DECLARE EXTERNAL FOREIGN DATA WRAPPER w;",
        [a, `${a} ${m}`, `${a} ${m} ${f}`, `${a} ${m} ${f} ${w}`],
      );
      const target = await urlOf(client);
      assert.equal(
        await failure(target, files, desired),
        [
          "External objects are not compatible with the migrations to apply; nothing was applied:",
          "  foreign data wrapper w is missing: needed by migration 4",
          "  server s is missing: needed by migration 3",
          "  publication p is missing: needed by migration 2",
          "Migrations relying on each external (change one before the first or after the last):",
          "  foreign data wrapper w: 4",
          "  server s: 3",
          "  publication p: 2",
        ].join("\n"),
      );
      assert.equal(
        (await client.query("SELECT to_regclass('public.a') IS NOT NULL AS found")).rows[0].found,
        false,
      );
      await client.query(
        "CREATE PUBLICATION p; CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w",
      );
      assert.deepEqual(await apply(target, files, desired), {
        appliedIds: [1, 2, 3, 4],
        lastAppliedId: 4,
      });
    }),
);

native("adopt passes a database with an external publication and member through stand-ins", () =>
  server.withDatabase(async (client) => {
    const { bare, desired, models } = chain(declaration, [`${tables} ${member}`]);
    await client.query(`${platform}; ${tables} ${member.replace("messages", "public.messages")}`);
    const target = await urlOf(client);
    const options = { externals: models[0]!.externals! };
    const adopt = () =>
      executor.adopt!(
        target,
        bare,
        (actual, expected) => verify(actual, expected, "adopt"),
        desired,
        options,
      );
    // The member differs from the migration: adopt refuses.
    await client.query("ALTER PUBLICATION supabase_realtime DROP TABLE messages");
    const error = await Effect.runPromise(Effect.flip(adopt()));
    assert.match(error.message, /missing member public\.messages of publication supabase_realtime/);
    await client.query("ALTER PUBLICATION supabase_realtime ADD TABLE messages");
    await Effect.runPromise(adopt());
    assert.deepEqual(await apply(target, bare, desired), { appliedIds: [], lastAppliedId: 1 });
  }),
);
