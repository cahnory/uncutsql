// What the body of a migration may run (ADR 0075 Decision 13): one migration per allowed family
// applies with history and equals replay, and every refused form leaves nothing. The environment
// variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import type { MigrationSource } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { applyMigrations } from "../src/index.ts";
import { replay, withReplayDatabase } from "../src/replay.ts";
import { historyRows, replayedModel, rowsOf, source, verify } from "./migrations.ts";

const server = nativeServer();

const native = (name: string, body: (client: pg.Client, url: string) => Promise<void>): void => {
  test(name, { skip: server.skip }, () =>
    server.withDatabase(async (client) =>
      body(client, (await server.cluster()).url(client.database!)),
    ),
  );
};

/** The model the dialect's replay gives for `sources`, each a document with its envelope. */
const modelOf = (sources: readonly MigrationSource[]) =>
  Effect.runPromise(
    Effect.forEach(sources, ({ sql }) => dialect.parse(sql)).pipe(
      Effect.flatMap((parts) => dialect.toDatabaseSchema(dialect.combineSchemas!(parts))),
    ),
  );

const apply = async (url: string, sources: readonly MigrationSource[]) =>
  Effect.runPromise(applyMigrations(url, sources, await modelOf(sources), verify));

/** Applies `sources` in one run; then a second run verifies the applied schema. */
const applied = async (url: string, sources: readonly MigrationSource[]) => {
  assert.deepEqual(
    (await apply(url, sources)).appliedIds,
    sources.map(({ id }) => id),
  );
  assert.deepEqual((await apply(url, sources)).appliedIds, []);
};

/** A replay of the whole prefix, in one transaction, records what `apply` did. */
const replaysAs = async (client: pg.Client, url: string, sources: readonly MigrationSource[]) => {
  const snapshots = await Effect.runPromise(
    withReplayDatabase({ session: client, url }, {}, (session) => replay(session, sources)),
  );
  assert.deepEqual(rowsOf(snapshots), await historyRows(client));
};

const rows = async (client: pg.Client, sql: string) => (await client.query(sql)).rows;

const relation = async (client: pg.Client, name: string) =>
  (await client.query("SELECT to_regclass($1)::text AS name", [name])).rows[0]?.name ?? null;

native("apply runs savepoints and SET CONSTRAINTS", async (client, url) => {
  const sources = [
    source(
      1,
      "CREATE TABLE public.parent (id integer PRIMARY KEY)",
      "CREATE TABLE public.child (id integer, parent integer REFERENCES public.parent DEFERRABLE)",
      "SAVEPOINT a",
      "CREATE TABLE public.undone (id integer)",
      "ROLLBACK TO SAVEPOINT a",
      "SAVEPOINT b",
      "CREATE TABLE public.kept (id integer)",
      "RELEASE SAVEPOINT b",
      "SET CONSTRAINTS ALL DEFERRED",
      "INSERT INTO public.child VALUES (1, 1)",
      "INSERT INTO public.parent VALUES (1)",
    ),
  ];
  await applied(url, sources);
  assert.equal(await relation(client, "public.undone"), null);
  assert.equal(await relation(client, "public.kept"), "kept");
  assert.deepEqual(await rows(client, "SELECT id, parent FROM public.child"), [
    { id: 1, parent: 1 },
  ]);
  await replaysAs(client, url, sources);
});

native("SET LOCAL search_path ends with its migration", async (client, url) => {
  const sources = [
    source(
      1,
      "CREATE SCHEMA app",
      "SET LOCAL search_path = app, public",
      "CREATE TABLE account (id integer)",
      "INSERT INTO account VALUES (1)",
      "SHOW search_path",
      "SET LOCAL search_path TO DEFAULT",
      "SHOW search_path",
      "CREATE TABLE after_default (id integer)",
      "SET LOCAL search_path = app",
      "SET LOCAL transaction_timeout = '5min'",
    ),
    source(2, "CREATE TABLE later (id integer)", "INSERT INTO later VALUES (2)"),
  ];
  await applied(url, sources);
  assert.equal(await relation(client, "public.after_default"), "after_default");
  assert.equal(await relation(client, "public.later"), "later");
  assert.deepEqual(await rows(client, "SELECT id FROM app.account"), [{ id: 1 }]);
  assert.deepEqual(await rows(client, "SELECT id FROM public.later"), [{ id: 2 }]);
  await replaysAs(client, url, sources);
});

native("set_config of search_path moves the unqualified names", async (client, url) => {
  const sources = [
    source(
      1,
      "CREATE SCHEMA app",
      "SELECT set_config('search_path', 'app', true)",
      "CREATE TABLE account (id integer)",
    ),
    source(2, "CREATE TABLE later (id integer)"),
  ];
  await applied(url, sources);
  assert.equal(await relation(client, "app.account"), "app.account");
  assert.equal(await relation(client, "public.later"), "later");
  await replaysAs(client, url, sources);
});

native("prepared statements end with their migration", async (client, url) => {
  const sources = [
    source(
      1,
      "CREATE TABLE public.account (id integer, name text)",
      "PREPARE add_one (integer) AS INSERT INTO public.account VALUES ($1, 'a')",
      "EXECUTE add_one (1)",
      "PREPARE list AS SELECT id, name FROM public.account",
      "CREATE TABLE public.listed AS EXECUTE list",
    ),
    source(
      2,
      "PREPARE add_one (integer) AS INSERT INTO public.account VALUES ($1, 'b')",
      "EXECUTE add_one (2)",
    ),
  ];
  await applied(url, sources);
  assert.deepEqual(await rows(client, "SELECT id, name FROM public.account ORDER BY id"), [
    { id: 1, name: "a" },
    { id: 2, name: "b" },
  ]);
  assert.deepEqual(await rows(client, "SELECT id, name FROM public.listed"), [
    { id: 1, name: "a" },
  ]);
  await replaysAs(client, url, sources);
});

native("a cursor left open ends with its migration", async (client, url) => {
  const declare = "DECLARE c CURSOR FOR SELECT id, name FROM public.account FOR UPDATE";
  const sources = [
    source(
      1,
      "CREATE TABLE public.account (id integer, name text)",
      "INSERT INTO public.account VALUES (1, 'a'), (2, 'b'), (3, 'c')",
      declare,
      "FETCH NEXT FROM c",
      "UPDATE public.account SET name = 'first' WHERE CURRENT OF c",
      "MOVE FORWARD 1 IN c",
      "FETCH NEXT FROM c",
      "UPDATE public.account SET name = 'third' WHERE CURRENT OF c",
    ),
    source(2, declare, "FETCH NEXT FROM c"),
  ];
  await applied(url, sources);
  assert.deepEqual(await rows(client, "SELECT id, name FROM public.account ORDER BY id"), [
    { id: 1, name: "first" },
    { id: 2, name: "b" },
    { id: 3, name: "third" },
  ]);
  await replaysAs(client, url, sources);
});

native("apply runs LOCK of a table and of a view", async (_, url) => {
  await applied(url, [
    source(
      1,
      "CREATE TABLE public.account (id integer)",
      "CREATE VIEW public.accounts AS SELECT id FROM public.account",
      "LOCK TABLE public.account IN ACCESS EXCLUSIVE MODE",
      "LOCK public.accounts IN SHARE MODE NOWAIT",
    ),
  ]);
});

native("EXPLAIN writes no row and EXPLAIN ANALYZE writes its rows", async (client, url) => {
  await applied(url, [
    source(
      1,
      "CREATE TABLE public.account (id integer)",
      "EXPLAIN INSERT INTO public.account VALUES (1)",
      "EXPLAIN ANALYZE INSERT INTO public.account VALUES (2)",
      "EXPLAIN DELETE FROM public.account",
    ),
  ]);
  assert.deepEqual(await rows(client, "SELECT id FROM public.account"), [{ id: 2 }]);
});

native("NOTIFY reaches a listener only when its migration commits", async (client, url) => {
  const payloads: (string | undefined)[] = [];
  let receivedControl = (): void => undefined;
  client.on("notification", ({ payload }) => {
    payloads.push(payload);
    if (payload === "control") {
      receivedControl();
    }
  });
  // Notifications arrive in commit order: once the control one is in, the earlier ones are too.
  const drain = async () => {
    const control = new Promise<void>((resolve) => {
      receivedControl = resolve;
    });
    await client.query("NOTIFY uncut, 'control'");
    await control;
    return payloads.splice(0);
  };
  await client.query("LISTEN uncut");
  const first = source(1, "CREATE TABLE public.account (id integer)", "NOTIFY uncut, 'applied'");
  await applied(url, [first]);
  assert.deepEqual(await drain(), ["applied", "control"]);
  const failing = source(2, "NOTIFY uncut, 'rolled back'", "SELECT 1 / 0");
  await assert.rejects(
    Effect.runPromise(applyMigrations(url, [first, failing], await modelOf([first]), verify)),
    /division by zero/,
  );
  assert.deepEqual(await drain(), ["control"]);
});

/** The clustering index of each table or materialized view, by name. */
const clusteredIndexes = (client: pg.Client) =>
  rows(
    client,
    `SELECT c.relname::text AS name FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid
    WHERE x.indisclustered ORDER BY 1`,
  );

native("apply runs ANALYZE, CLUSTER and REINDEX", async (client, url) => {
  const sources = [
    source(
      1,
      "CREATE TABLE public.account (id integer)",
      "CREATE INDEX account_id ON public.account (id)",
      "INSERT INTO public.account VALUES (2), (1)",
      "ANALYZE public.account",
      "CLUSTER public.account USING account_id",
      "REINDEX TABLE public.account",
    ),
  ];
  await applied(url, sources);
  // `CLUSTER` rewrote the table in the order of the index.
  assert.deepEqual(await rows(client, "SELECT id FROM public.account"), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(await clusteredIndexes(client), [{ name: "account_id" }]);
  await replaysAs(client, url, sources);
});

native("a table's CLUSTER ON applies and verifies", async (client, url) => {
  const sources = [
    source(
      1,
      "CREATE TABLE public.account (id integer)",
      "CREATE INDEX account_id ON public.account (id)",
    ),
    source(2, "ALTER TABLE public.account CLUSTER ON account_id"),
  ];
  await applied(url, sources);
  assert.deepEqual(await clusteredIndexes(client), [{ name: "account_id" }]);
  await replaysAs(client, url, sources);
});

const subscription =
  "CREATE SUBSCRIPTION uncut_operational CONNECTION 'dbname=postgres' PUBLICATION p WITH (connect = false)";

const subscriptions = (client: pg.Client) =>
  rows(
    client,
    `SELECT s.subname::text AS name FROM pg_subscription s JOIN pg_database d ON d.oid = s.subdbid
     WHERE d.datname = current_database()`,
  );

native("apply drops a subscription that has no slot", async (client, url) => {
  const sources = [
    source(1, subscription),
    source(
      2,
      "ALTER SUBSCRIPTION uncut_operational DISABLE",
      "ALTER SUBSCRIPTION uncut_operational SET (slot_name = NONE)",
      "DROP SUBSCRIPTION uncut_operational",
    ),
  ];
  await applied(url, sources);
  assert.deepEqual(await subscriptions(client), []);
});

native("the engine refuses to drop a subscription that has a slot", async (client, url) => {
  const first = source(1, subscription);
  const drop = source(2, "DROP SUBSCRIPTION uncut_operational");
  await assert.rejects(
    Effect.runPromise(applyMigrations(url, [first, drop], await modelOf([first]), verify)),
    /DROP SUBSCRIPTION cannot run inside a transaction block/,
  );
  assert.deepEqual(await subscriptions(client), [{ name: "uncut_operational" }]);
  assert.deepEqual(
    (await historyRows(client)).map(({ id }) => id),
    [1],
  );
});

native("settings of the last statements do not reach inspection", async (client, url) => {
  const statements = [
    "CREATE TABLE public.account (id integer, name text DEFAULT 'none', CHECK (id > 0))",
    "CREATE VIEW public.accounts AS SELECT id, name FROM public.account",
  ];
  const settings = ["SET LOCAL quote_all_identifiers = on", "SET LOCAL search_path = pg_catalog"];
  const next = source(2, "CREATE TABLE public.later (id integer)");
  const plain = await server.withDatabase(async (other) => {
    await applied((await server.cluster()).url(other.database!), [source(1, ...statements)]);
    return historyRows(other);
  });
  const first = source(1, ...statements, ...settings);
  await applied(url, [first]);
  assert.deepEqual(await historyRows(client), plain);
  // The next run checks the live catalog against that record before it applies.
  assert.deepEqual((await apply(url, [first, next])).appliedIds, [2]);
});

const roleForms = [
  "SET ROLE pg_monitor",
  "SET LOCAL ROLE NONE",
  "RESET ROLE",
  "SET SESSION AUTHORIZATION pg_monitor",
  "SET LOCAL SESSION AUTHORIZATION DEFAULT",
  "RESET SESSION AUTHORIZATION",
];

/** One statement per refused form of ADR 0075 Decision 13.2. */
const refusedForms = [
  "BEGIN",
  "START TRANSACTION",
  "COMMIT AND CHAIN",
  "END",
  "ROLLBACK",
  "ABORT AND CHAIN",
  "SET TRANSACTION READ ONLY",
  "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY",
  "SET LOCAL transaction_isolation = 'serializable'",
  "SET LOCAL default_transaction_read_only = on",
  "PREPARE TRANSACTION 'gid'",
  "COMMIT PREPARED 'gid'",
  "ROLLBACK PREPARED 'gid'",
  "SET work_mem = '8MB'",
  "SET SESSION search_path = app",
  "RESET work_mem",
  "RESET ALL",
  "SELECT set_config('work_mem', '8MB', false)",
  "SET LOCAL NAMES 'LATIN1'",
  "SET LOCAL client_encoding = 'LATIN1'",
  ...roleForms,
  "DECLARE c CURSOR WITH HOLD FOR SELECT 1",
  "LISTEN channel",
  "UNLISTEN *",
  "LOAD 'auto_explain'",
  "DISCARD ALL",
  "DISCARD PLANS",
  "DISCARD SEQUENCES",
  "DISCARD TEMP",
  "COPY public.kept FROM STDIN",
  "COPY public.kept TO '/tmp/kept'",
  "COPY public.kept FROM PROGRAM 'true'",
  "VACUUM public.kept",
  "CLUSTER",
  "REINDEX SCHEMA public",
  "REINDEX DATABASE d",
  "REINDEX SYSTEM",
  "REINDEX TABLE CONCURRENTLY public.kept",
  "ALTER TABLE public.kept DETACH PARTITION public.part CONCURRENTLY",
  "ALTER TABLE public.kept DETACH PARTITION public.part FINALIZE",
  "CREATE SUBSCRIPTION s CONNECTION 'dbname=postgres' PUBLICATION p",
  "ALTER SUBSCRIPTION s REFRESH PUBLICATION",
  "ALTER SUBSCRIPTION s SET PUBLICATION p",
  "ALTER SUBSCRIPTION s ADD PUBLICATION p",
  "ALTER SUBSCRIPTION s DROP PUBLICATION p",
  "ALTER SUBSCRIPTION s SET (failover = true)",
  "ALTER SUBSCRIPTION s SET (two_phase = false)",
  "CREATE DATABASE d",
  "DROP DATABASE d",
  "ALTER DATABASE d SET TABLESPACE t",
  "CREATE TABLESPACE t LOCATION '/tmp/t'",
  "DROP TABLESPACE t",
  "ALTER SYSTEM SET work_mem = '8MB'",
  "CHECKPOINT",
  "DO $$ BEGIN END $$",
  "CALL public.proc()",
];

native("every refused form leaves nothing applied", async (client, url) => {
  const table = "CREATE TABLE public.kept (id integer)";
  const desired = await replayedModel(table);
  for (const statement of refusedForms) {
    await assert.rejects(
      Effect.runPromise(applyMigrations(url, [source(1, table, statement)], desired, verify)),
      /statement 3 is not allowed in a migration/,
      statement,
    );
    assert.deepEqual(
      await rows(
        client,
        "SELECT to_regclass('public.kept') AS kept, to_regclass('public.__uncutsql_migrations') AS history",
      ),
      [{ history: null, kept: null }],
      statement,
    );
  }
});
