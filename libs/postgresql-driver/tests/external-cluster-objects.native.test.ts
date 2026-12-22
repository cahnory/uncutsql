// External roles, databases and tablespaces (ADR 0074 Decision 11.2, PGP-02-5): the apply-time
// check by name, attributed to the migrations relying on each. The environment variables of
// `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, planDatabaseMigration, planDownMigration } from "@uncutsql/core";
import type {
  DatabaseMigration,
  DatabaseSchema,
  ExternalUse,
  MigrationSource,
} from "@uncutsql/core";
import { dialect, encodeMigration, lowerMigration } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { applyMigrations } from "../src/index.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (items) => dialect.toDatabaseSchema(items)));

const encode = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(Effect.flatMap(lowerMigration(migration, before, after), encodeMigration));

const declarations = `DECLARE EXTERNAL ROLE uncutsql_pgp_owner;
  DECLARE EXTERNAL TABLESPACE uncutsql_pgp_space;
  DECLARE EXTERNAL DATABASE uncutsql_pgp_unused;`;

const owned = "CREATE TABLE a (id integer PRIMARY KEY); ALTER TABLE a OWNER TO uncutsql_pgp_owner;";
const placed = "CREATE TABLE b (id integer) TABLESPACE uncutsql_pgp_space;";

/** The generated files between the successive `schemas`, with what each relies on. */
const chain = (schemas: readonly string[]) => {
  const models = ["", ...schemas].map((text) => modelOf(`${declarations}\n${text}`));
  const bare = models.slice(1).map((after, index) => {
    const before = models[index]!;
    const up = planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
    const down = planDownMigration(up);
    assert.ok(typeof down !== "string", String(down));
    return migrationSource({
      down: encode(down, after, before),
      id: index + 1,
      up: encode(up, before, after),
    });
  });
  const desired = models.at(-1)!;
  const parts = bare.map((file) => Effect.runSync(dialect.parse(file.sql)));
  const uses: ExternalUse[] = [];
  Effect.runSync(
    dialect.toDatabaseSchema(dialect.combineSchemas!(parts), "after", {
      externals: desired.externals!,
      onExternalUse: (use) => uses.push(use),
    }),
  );
  const files: readonly MigrationSource[] = bare.map((file, document) => {
    const own = uses.filter((use) => use.document === document).map((use) => use.externals);
    return {
      ...file,
      externals: {
        databases: own.flatMap((item) => item.databases ?? []),
        roles: own.flatMap((item) => item.roles ?? []),
        tablespaces: own.flatMap((item) => item.tablespaces ?? []),
      },
    };
  });
  return { desired, files };
};

// The live schema does not read owners and tablespaces back yet (later PGP tasks), so the
// post-migration comparison is out of this test: it is about the preflight.
const verify = () => Effect.void;

const urlOf = async (client: pg.Client) => (await server.cluster()).url(client.database!);

native("a missing external role and tablespace are reported, then apply succeeds", () =>
  server.withDatabase(async (client) => {
    const { desired, files } = chain([owned, `${owned} ${placed}`]);
    const target = await urlOf(client);
    const run = () => applyMigrations(target, files, desired, verify);
    assert.equal(
      (await Effect.runPromise(Effect.flip(run()))).message,
      [
        "External objects are not compatible with the migrations to apply; nothing was applied:",
        "  role uncutsql_pgp_owner is missing: needed by migration 1",
        "  database uncutsql_pgp_unused is missing: declared in the lock; no migration to apply relies on it",
        "  tablespace uncutsql_pgp_space is missing: needed by migration 2",
        "Migrations relying on each external (change one before the first or after the last):",
        "  role uncutsql_pgp_owner: 1",
        "  tablespace uncutsql_pgp_space: 2",
      ].join("\n"),
    );
    assert.equal(
      (await client.query("SELECT to_regclass('public.a') IS NOT NULL AS found")).rows[0].found,
      false,
    );
    await client.query("CREATE ROLE uncutsql_pgp_owner");
    await client.query("SET allow_in_place_tablespaces = on");
    await client.query("CREATE TABLESPACE uncutsql_pgp_space LOCATION ''");
    try {
      // The unused database is still missing: only what a migration relies on fails the run.
      const message = (await Effect.runPromise(Effect.flip(run()))).message;
      assert.match(message, /database uncutsql_pgp_unused is missing: declared in the lock/);
      assert.doesNotMatch(message, /(role|tablespace) \S+ is missing/);
      await client.query("CREATE DATABASE uncutsql_pgp_unused");
      try {
        assert.deepEqual(await Effect.runPromise(run()), { appliedIds: [1, 2], lastAppliedId: 2 });
      } finally {
        await client.query("DROP DATABASE uncutsql_pgp_unused");
      }
    } finally {
      await client.query("DROP TABLE IF EXISTS a, b");
      await client.query("DROP TABLESPACE uncutsql_pgp_space");
      await client.query("DROP OWNED BY uncutsql_pgp_owner");
      await client.query("DROP ROLE uncutsql_pgp_owner");
    }
  }),
);
