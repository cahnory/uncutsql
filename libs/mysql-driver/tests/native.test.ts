// Native checks against the dialect's test server (ADR 0010 Decision 7). Every native check of the
// driver lives in this one file so that a test run starts one server (`node --test` runs each file
// in its own process). `UNCUTSQL_MYSQL=off` skips them with their reason; `UNCUTSQL_MYSQL_URL`
// selects an external server.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { nativeServer, serverVersion } from "@uncutsql/mysql/native-testing";

import {
  checkNameCase,
  openConnection,
  parseTarget,
  readLowerCaseTableNames,
  sessionSqlMode,
  setUpSession,
  verifyServerVersion,
} from "../src/connection.ts";
import type { MysqlConnection } from "../src/connection.ts";

const server = nativeServer();

/** A check against the native server, skipped with its reason under `UNCUTSQL_MYSQL=off`. */
const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

/** Runs `body` on a driver connection to a fresh database, closed afterwards. */
const withConnection = <A>(body: (connection: MysqlConnection) => Promise<A>): Promise<A> =>
  server.withTarget(async (target) => {
    const connection = await Effect.runPromise(
      Effect.flatMap(parseTarget(target, {}), openConnection),
    );
    try {
      return await body(connection);
    } finally {
      await connection.close();
    }
  });

/** Runs `body` with global settings changed by `set`, restored afterwards. */
const withGlobals = async <A>(
  names: readonly string[],
  set: string,
  body: () => Promise<A>,
): Promise<A> => {
  const saved = await server.withDatabase(async (client) => {
    const [rows] = await client.query(
      `SELECT ${names.map((name) => `@@GLOBAL.${name} AS ${name}`).join(", ")}`,
    );
    const row = (rows as Record<string, unknown>[])[0]!;
    await client.query(set);
    return row;
  });
  try {
    return await body();
  } finally {
    await server.withDatabase(async (client) => {
      for (const name of names) {
        await client.query(`SET GLOBAL ${name} = ?`, [saved[name]]);
      }
    });
  }
};

native(`the driver accepts the pinned MySQL ${serverVersion}`, async () => {
  const version = await withConnection((connection) =>
    Effect.runPromise(verifyServerVersion(connection)),
  );
  assert.equal(version, serverVersion);
});

native(
  "the session settings hold under a global sql_mode with ANSI_QUOTES and NO_BACKSLASH_ESCAPES",
  async () => {
    await withGlobals(
      ["sql_mode"],
      "SET GLOBAL sql_mode = CONCAT(@@GLOBAL.sql_mode, ',ANSI_QUOTES,NO_BACKSLASH_ESCAPES')",
      () =>
        withConnection(async (connection) => {
          const [before] = await connection.query("SELECT @@SESSION.sql_mode AS mode");
          assert.match(String(before?.["mode"]), /ANSI_QUOTES/);
          await Effect.runPromise(setUpSession(connection));
          const [row] = await connection.query(
            String.raw`SELECT @@SESSION.sql_mode AS mode, @@SESSION.lock_wait_timeout AS lockWait, @@SESSION.foreign_key_checks AS fk, @@SESSION.collation_connection AS coll, 'a\'b' AS esc, CHARSET('x') AS cs`,
          );
          assert.deepEqual(
            { ...row },
            {
              coll: "utf8mb4_0900_ai_ci",
              cs: "utf8mb4",
              esc: "a'b",
              fk: 1,
              lockWait: 5,
              mode: sessionSqlMode,
            },
          );
        }),
    );
  },
);

native("a lock_wait_timeout configured on the server is kept", async () => {
  await withGlobals(["lock_wait_timeout"], "SET GLOBAL lock_wait_timeout = 50", () =>
    withConnection(async (connection) => {
      await Effect.runPromise(setUpSession(connection));
      const [row] = await connection.query("SELECT @@SESSION.lock_wait_timeout AS lockWait");
      assert.equal(Number(row?.["lockWait"]), 50);
    }),
  );
});

native("lower_case_table_names is read and applied to declared names", async () => {
  await withConnection(async (connection) => {
    const setting = await Effect.runPromise(readLowerCaseTableNames(connection));
    const [row] = await connection.query("SELECT @@lower_case_table_names AS value");
    assert.equal(setting, Number(row?.["value"]));
    assert.ok([0, 1, 2].includes(setting));
    const exit = await Effect.runPromiseExit(checkNameCase(setting, ["Account"]));
    assert.equal(exit._tag === "Success", setting !== 1);
  });
});
