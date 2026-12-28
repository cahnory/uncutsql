// The start of a driver session (ADR 0075 Decision 13.3, PGS-08): the startup options, the
// `session_replication_role` check, and the state around a script's body. The environment variables
// of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import type { DatabaseSchema } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { openClient, parseTarget } from "../src/connection.ts";
import { PostgresExecutionError } from "../src/error.ts";
import { executeScript, inTransaction, withClient } from "../src/execution.ts";
import { query } from "../src/history.ts";
import type { HistorySession } from "../src/history.ts";
import { applyMigrations } from "../src/index.ts";
import { replayScripts } from "../src/replay.ts";
import type { Script } from "../src/script.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const withDatabase = (body: (client: pg.Client, url: string) => Promise<void>) =>
  server.withDatabase(async (client) =>
    body(client, (await server.cluster()).url(client.database!)),
  );

const isSuperuser = async (client: pg.Client) =>
  (await client.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")).rows[0]
    ?.rolsuper === true;

/** Runs `body` with `url` logged in as a new role that is no superuser and may use `public`. */
const asRole = async (
  client: pg.Client,
  url: string,
  body: (url: string, role: string) => Promise<void>,
) => {
  // Roles belong to the cluster, so each test process names its own.
  const role = `uncutsql_session_start_${process.pid}`;
  await client.query(`CREATE ROLE ${role} LOGIN`);
  try {
    await client.query(`GRANT CREATE, USAGE ON SCHEMA public TO ${role}`);
    const login = new URL(url);
    if (login.searchParams.has("user")) {
      login.searchParams.set("user", role);
    } else {
      login.username = role;
    }
    await body(login.href, role);
  } finally {
    await client.query(`DROP OWNED BY ${role}`);
    await client.query(`DROP ROLE ${role}`);
  }
};

const table = "CREATE TABLE public.account (id integer)";

const migration = migrationSource({
  down: { reason: "Fixture has no rollback SQL." },
  id: 1,
  up: `BEGIN;\n${table};\nCOMMIT;\n`,
});

const apply = async (url: string) => {
  const model = await Effect.runPromise(
    Effect.flatMap(dialect.parse(table), dialect.toDatabaseSchema),
  );
  const verify = (_: DatabaseSchema, __: DatabaseSchema) => Effect.void;
  return applyMigrations(url, [migration], model, verify);
};

const relation = async (client: pg.Client, name: string) =>
  (await client.query("SELECT to_regclass($1) AS name", [name])).rows[0]?.name;

native("a role that is not a superuser connects and applies a migration", () =>
  withDatabase(async (client, url) => {
    if (!(await isSuperuser(client))) {
      return;
    }
    await asRole(client, url, async (login) => {
      await Effect.runPromise(await apply(login));
      assert.equal(await relation(client, "public.account"), "account");
    });
  }),
);

native("apply refuses a session_replication_role of replica before the lock", () =>
  withDatabase(async (client, url) => {
    if (!(await isSuperuser(client))) {
      return;
    }
    await asRole(client, url, async (login, role) => {
      await client.query(`ALTER ROLE ${role} SET session_replication_role = replica`);
      // A held migration lock would make a later check wait instead of failing.
      await client.query("SELECT pg_advisory_lock(8461810105991786860)");
      const error = await Effect.runPromise(Effect.flip(await apply(login)));
      assert.ok(error instanceof PostgresExecutionError);
      assert.match(error.message, /^session_replication_role is "replica", not "origin"/);
      assert.equal(await relation(client, "public.account"), null);
      assert.equal(await relation(client, "public.__uncutsql_migrations"), null);
    });
  }),
);

const driverValues = {
  client_encoding: "UTF8",
  default_table_access_method: "heap",
  default_tablespace: "",
  row_security: "on",
  search_path: "public",
  standard_conforming_strings: "on",
};

const values = async (session: pg.Client) => {
  const read: Record<string, unknown> = {};
  for (const name of Object.keys(driverValues)) {
    read[name] = (await session.query(`SHOW ${name}`)).rows[0]?.[name];
  }
  return read;
};

native("RESET and DEFAULT give the driver's values whatever the defaults", () =>
  withDatabase(async (client, url) => {
    if (!(await isSuperuser(client))) {
      return;
    }
    const database = `"${client.database!}"`;
    await client.query(
      "CREATE ACCESS METHOD other_heap TYPE TABLE HANDLER pg_catalog.heap_tableam_handler",
    );
    await client.query(`ALTER DATABASE ${database} SET default_table_access_method = other_heap`);
    await client.query(`ALTER DATABASE ${database} SET row_security = off`);
    await client.query(`ALTER DATABASE ${database} SET search_path = pg_catalog`);
    await asRole(client, url, async (login, role) => {
      for (const setting of [
        "search_path = pg_temp",
        "default_tablespace = pg_default",
        "standard_conforming_strings = off",
        "client_encoding = 'LATIN1'",
      ]) {
        await client.query(`ALTER ROLE ${role} SET ${setting}`);
      }
      const session = await Effect.runPromise(Effect.flatMap(parseTarget(login), openClient));
      try {
        assert.deepEqual(await values(session), driverValues);
        await session.query("SET search_path = information_schema");
        await session.query("RESET search_path");
        assert.deepEqual(await values(session), driverValues);
        await session.query("BEGIN");
        await session.query("SET LOCAL search_path = information_schema");
        await session.query("SET LOCAL search_path TO DEFAULT");
        assert.deepEqual(await values(session), driverValues);
        await session.query("COMMIT");
        await session.query("RESET ALL");
        assert.deepEqual(await values(session), driverValues);
      } finally {
        await session.end();
      }
    });
  }),
);

const script = (...body: readonly string[]): Script => ({
  body: body.map((sql, index) => ({ number: index + 2, sql })),
  commit: body.length + 2,
  steps: [],
});

const changing = script(
  "SET LOCAL search_path = pg_catalog",
  "SET LOCAL DateStyle = 'SQL, DMY'",
  "SET LOCAL lock_timeout = '1s'",
  "PREPARE kept AS SELECT 1",
  "DECLARE open_cursor CURSOR FOR SELECT 1",
);

const state = (session: HistorySession) =>
  query(
    session,
    "Read the session state",
    `SELECT current_setting('search_path') AS path, current_setting('DateStyle') AS dates,
      current_setting('lock_timeout') AS lock, current_setting('check_function_bodies') AS bodies,
      (SELECT count(*)::integer FROM pg_cursors WHERE name = 'open_cursor') AS cursors`,
  ).pipe(Effect.map(([row]) => row));

native("a script leaves the driver's settings and no cursor, and frees its prepared names", () =>
  withDatabase(async (_, url) => {
    const login = new URL(url);
    login.searchParams.set("options", "-c lock_timeout=7s");
    const driver = { bodies: "off", cursors: 0, lock: "7s", path: "public" };
    await Effect.runPromise(
      withClient(login.href, (session) =>
        inTransaction(session, () =>
          Effect.gen(function* () {
            const before = yield* state(session);
            assert.deepEqual({ ...before, dates: undefined }, { ...driver, dates: undefined });
            yield* executeScript(session, 1, changing);
            assert.deepEqual(yield* state(session), before);
            yield* executeScript(session, 2, changing);
            assert.deepEqual(yield* state(session), before);
          }),
        ),
      ),
    );
    // A replay's own settings hold again after each body.
    await Effect.runPromise(
      withClient(login.href, (session) =>
        replayScripts(
          session,
          [1, 2].map((id) => ({ migration: { id }, script: changing })),
          undefined,
          () =>
            Effect.map(state(session), (after) =>
              assert.deepEqual(after, { ...driver, dates: "German, DMY" }),
            ),
          { settings: ["DateStyle = 'German'"] },
        ),
      ),
    );
  }),
);
