// Subscriptions in the driver (ADR 0073 Decisions 2.1 and 12, PGC-08-7): `inspectDatabase` reads
// `pg_subscription` as replay records it (a role that cannot read `subconninfo` gets a refusal), the
// fingerprint covers it without the connection string, a migration creates and changes them in its
// transaction (`connect = false`, `slot_name = NONE`: nothing connects), and `extract` writes them
// back last. The script refusals of Decision 12.5 are in `script.test.ts`. The environment variables
// of `native.test.ts` apply.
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
import { applyMigrations, extract, inspectDatabase } from "../src/index.ts";
import { listUserNamespaces } from "../src/inspect.ts";
import { applyExtracted } from "./first-migration.ts";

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

const all = [
  "CREATE TABLE t (id integer PRIMARY KEY)",
  "CREATE SUBSCRIPTION s_plain CONNECTION 'host=h dbname=d' PUBLICATION a WITH (connect = false, slot_name = NONE)",
  "CREATE SUBSCRIPTION s_full CONNECTION 'host=h dbname=d user=u' PUBLICATION a, b WITH (connect = false, slot_name = NONE, binary = true, streaming = on, synchronous_commit = remote_write, disable_on_error = true, password_required = false, run_as_owner = true, origin = none)",
  "CREATE SUBSCRIPTION s_slot CONNECTION 'host=h' PUBLICATION a WITH (connect = false)",
  "COMMENT ON SUBSCRIPTION s_plain IS 'remote'",
];

native("inspect reads like replay: parameters, publications, slots and comments", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const read = await inspectedModel(client);
    const replayed = await Effect.runPromise(
      canonicalDatabaseSchema(await replayedModel(all.join(";\n"))),
    );
    assert.deepEqual(
      (read.subscriptions ?? []).map((item) => item.name),
      ["s_full", "s_plain", "s_slot"],
    );
    assert.deepEqual(
      await Effect.runPromise(canonicalDatabaseSchema(read)).then((model) => model.subscriptions),
      replayed.subscriptions,
    );
    const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
    assert.deepEqual(diff.changes, []);
  }),
);

native("a database without subscriptions has none in its model", () =>
  server.withDatabase(async (client) => {
    assert.equal((await inspectedModel(client)).subscriptions, undefined);
  }),
);

native("a role that cannot read the connection string gets a refusal", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const role = `reader_${process.pid}`;
    await client.query(`CREATE ROLE ${role}`);
    await client.query(`SET ROLE ${role}`);
    const failure = await inspectedModel(client).then(
      () => undefined,
      (error: unknown) => String(error),
    );
    await client.query("ROLLBACK");
    await client.query("RESET ROLE");
    await client.query(`DROP ROLE ${role}`);
    assert.match(
      failure ?? "",
      /subscription s_full \(its connection string is readable by superusers only\)/,
    );
  }),
);

native("PostgreSQL accepts ENABLE after connect = false in a transaction block", () =>
  server.withDatabase(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(
        "CREATE SUBSCRIPTION s_enable CONNECTION 'host=h' PUBLICATION a WITH (connect = false)",
      );
      await client.query("ALTER SUBSCRIPTION s_enable ENABLE");
    } finally {
      await client.query("ROLLBACK");
    }
  }),
);

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("the fingerprint covers the parameters and publications, not the connection string", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const first = await fingerprintOf(client);
    assert.deepEqual(
      first.subscriptions.map((row) => row["name"]),
      ["s_full", "s_plain", "s_slot"],
    );
    assert.ok(!JSON.stringify(first.subscriptions).includes("host=h"));
    await client.query("ALTER SUBSCRIPTION s_plain SET (binary = true)");
    await client.query("ALTER SUBSCRIPTION s_full SET PUBLICATION a WITH (refresh = false)");
    await client.query("ALTER SUBSCRIPTION s_slot SET (slot_name = NONE)");
    const second = (await fingerprintOf(client)).subscriptions;
    for (const name of ["s_plain", "s_full", "s_slot"]) {
      const find = (rows: readonly Record<string, unknown>[]) =>
        rows.find((row) => row["name"] === name);
      assert.notDeepEqual(find(second), find(first.subscriptions), name);
    }
  }),
);

native("apply creates and changes subscriptions in its transaction", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const rows = async () =>
      (
        await client.query(
          `SELECT subname AS name, subenabled AS enabled, subbinary AS binary,
             array_to_string(subpublications, ',') AS publications, subslotname AS slot
           FROM pg_subscription WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database())
           ORDER BY 1`,
        )
      ).rows;
    const first = [
      "CREATE SUBSCRIPTION s1 CONNECTION 'host=h' PUBLICATION a WITH (connect = false, slot_name = NONE)",
    ];
    await Effect.runPromise(
      applyMigrations(url, [source(1, ...first)], await replayedModel(first.join(";\n")), verify),
    );
    const change = [
      "ALTER SUBSCRIPTION s1 SET PUBLICATION b WITH (refresh = false)",
      "ALTER SUBSCRIPTION s1 SET (binary = true)",
      "CREATE SUBSCRIPTION s2 CONNECTION 'host=h' PUBLICATION a WITH (connect = false, slot_name = NONE)",
    ];
    const second = [
      "CREATE SUBSCRIPTION s1 CONNECTION 'host=h' PUBLICATION b WITH (connect = false, slot_name = NONE, binary = true)",
      change[2]!,
    ];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...change)],
        await replayedModel(second.join(";\n")),
        verify,
      ),
    );
    assert.deepEqual(await rows(), [
      { binary: true, enabled: false, name: "s1", publications: "b", slot: null },
      { binary: false, enabled: false, name: "s2", publications: "a", slot: null },
    ]);
  }),
);

native("apply refuses a subscription that would create a slot, before running anything", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const statements = [
      "CREATE TABLE t (id integer)",
      "CREATE SUBSCRIPTION s CONNECTION 'host=h' PUBLICATION a",
    ];
    const failure = await Effect.runPromise(
      Effect.flip(
        applyMigrations(url, [source(1, ...statements)], await replayedModel(""), verify),
      ),
    );
    assert.match(
      String(failure),
      /is not allowed in a migration: CREATE SUBSCRIPTION creates a replication slot/,
    );
    assert.equal((await client.query("SELECT to_regclass('public.t') AS t")).rows[0].t, null);
  }),
);

native("extract writes subscriptions last and applies on an empty database", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
    assert.deepEqual(result.omitted, []);
    const written = result.parts.map((part) => part.sql).join("\n");
    assert.ok(written.indexOf("CREATE TABLE public.t") < written.indexOf("CREATE SUBSCRIPTION"));
    assert.deepEqual(
      result.parts.at(-1)?.path,
      result.parts.findLast((part) => /SUBSCRIPTION/.test(part.sql))?.path,
    );
    await server.withDatabase(async (empty) => {
      await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
      const { rows } = await empty.query(
        `SELECT subname AS name, obj_description(oid, 'pg_subscription') AS comment, subbinary AS binary
         FROM pg_subscription
         WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database()) ORDER BY 1`,
      );
      assert.deepEqual(rows, [
        { binary: true, comment: null, name: "s_full" },
        { binary: false, comment: "remote", name: "s_plain" },
        { binary: false, comment: null, name: "s_slot" },
      ]);
    });
  }),
);
