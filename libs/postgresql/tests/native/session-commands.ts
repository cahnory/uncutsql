// DISCARD and the notification statements (ADR 0075 Decision 11, PGS-06-3): after `DISCARD ALL` and
// `DISCARD TEMP`, and before `PREPARE TRANSACTION`, replay accepts and refuses what PostgreSQL does.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import type pg from "pg";

import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { firstError, refusalDisagreements, replayedScript } from "./session-settings.ts";

/** The diagnostic code of each SQLSTATE these scripts get. */
const codes: Readonly<Record<string, string>> = {
  "0A000": "IncompatibleChange",
  "22023": "IncompatibleChange",
  "25001": "InTransactionBlock",
  "25006": "ReadOnlyTransaction",
  "26000": "UndeclaredPreparedStatement",
  "34000": "UndeclaredCursor",
  "42710": "IncompatibleChange",
};

/** Where replay words a missing object its own way, only the code is compared. */
const missing: Readonly<Record<string, string>> = { "42P01": "UndeclaredTable" };

const table = "CREATE TABLE t (a integer)";
const temporary = "CREATE TEMPORARY TABLE u (a integer)";
const held = "DECLARE c CURSOR WITH HOLD FOR SELECT a FROM t";

/** The engine refuses the last statement, or nothing, and replay does the same. */
const sameMessages: readonly (readonly string[])[] = [
  ["PREPARE p AS SELECT 1", "DISCARD ALL", "EXECUTE p"],
  ["PREPARE p AS SELECT 1", "DISCARD ALL", "PREPARE p AS SELECT 2", "EXECUTE p"],
  [table, held, "DISCARD ALL", "FETCH c"],
  [table, "SET default_transaction_read_only = on", "DISCARD ALL", "INSERT INTO t VALUES (1)"],
  ["BEGIN", "DISCARD ALL"],
  ["BEGIN", "DISCARD PLANS", "DISCARD SEQUENCES", "COMMIT"],
  ["LISTEN c", "NOTIFY c, 'p'", "UNLISTEN c", "UNLISTEN *"],
  [`NOTIFY c, '${"x".repeat(7999)}'`],
  [`NOTIFY c, '${"x".repeat(8000)}'`],
  [`NOTIFY c, '${"é".repeat(4000)}'`],
  // The payload is checked when a rule runs, not when it is created.
  [table, `CREATE RULE r AS ON INSERT TO t DO NOTIFY c, '${"x".repeat(8000)}'`],
];

const sameCodes: readonly (readonly string[])[] = [
  [temporary, "DISCARD ALL", "INSERT INTO u VALUES (1)"],
  [temporary, "DISCARD TEMP", "INSERT INTO u VALUES (1)"],
  [temporary, "BEGIN", "DISCARD TEMP", "ROLLBACK", "INSERT INTO u VALUES (1)"],
  [temporary, "BEGIN", "DISCARD TEMP", "COMMIT", "INSERT INTO u VALUES (1)"],
  [
    "CREATE SCHEMA s",
    "CREATE TABLE s.v (a integer)",
    "SET search_path = s",
    "DISCARD ALL",
    "INSERT INTO v VALUES (1)",
  ],
  [
    "CREATE SCHEMA s",
    "SET search_path = s",
    "DISCARD ALL",
    "CREATE TABLE v (a integer)",
    "INSERT INTO public.v VALUES (1)",
  ],
];

/** Set up before `BEGIN`: `l_a_idx` is the index `LIKE … INCLUDING INDEXES` copies. */
const maintenanceSetup = [
  "CREATE TABLE s (a integer)",
  "CREATE INDEX i ON s (a)",
  "CREATE TEMPORARY TABLE w (a integer PRIMARY KEY)",
  "CREATE TEMPORARY TABLE l (LIKE s INCLUDING INDEXES)",
];

/** Each runs a `PREPARE TRANSACTION` under the gid `g`. */
const prepares: readonly (readonly string[])[] = [
  ...[
    "CLUSTER w USING w_pkey",
    "REINDEX INDEX w_pkey",
    "REINDEX TABLE w",
    "REINDEX INDEX l_a_idx",
    "ANALYZE",
  ].map((statement) => [...maintenanceSetup, "BEGIN", statement]),
  [...maintenanceSetup, "BEGIN"],
  [...maintenanceSetup, "BEGIN", "REINDEX TABLE s"],
  [...maintenanceSetup, "BEGIN", "REINDEX INDEX i"],
  ["CREATE TABLE s (a integer)", "CREATE TEMPORARY VIEW v AS SELECT 1 AS x", "BEGIN", "ANALYZE"],
  [
    "CREATE TABLE s (a integer)",
    "CREATE INDEX i ON s (a)",
    "CREATE TEMPORARY TABLE k (a integer CONSTRAINT i CHECK (a > 0))",
    "BEGIN",
    "REINDEX INDEX i",
  ],
  ...["LISTEN c", "NOTIFY c"].map((statement) => ["BEGIN", statement]),
  // A session that never listened queues no `UNLISTEN`. Each script runs on a new connection.
  ["BEGIN", "UNLISTEN c"],
  ["BEGIN", "UNLISTEN *"],
  ["BEGIN", "LISTEN c", "ROLLBACK", "BEGIN", "UNLISTEN c"],
  ["BEGIN", "SAVEPOINT s", "LISTEN c", "ROLLBACK TO s", "UNLISTEN c"],
  ["LISTEN c", "BEGIN", "UNLISTEN c"],
  ["BEGIN", "LISTEN c", "COMMIT", "BEGIN", "UNLISTEN other"],
  ["LISTEN c", "UNLISTEN *", "BEGIN", "UNLISTEN c"],
  ["LISTEN c", "DISCARD ALL", "BEGIN", "UNLISTEN c"],
  ["BEGIN", "SAVEPOINT s", "NOTIFY c", "RELEASE s"],
  ["BEGIN", "SAVEPOINT s", "NOTIFY c", "ROLLBACK TO s"],
  ["NOTIFY c", "BEGIN"],
  ["BEGIN", "NOTIFY c", "COMMIT AND CHAIN"],
  // The order of the refusals: held cursors, temporary objects, the gid, notifications.
  ["BEGIN", temporary, "NOTIFY c"],
  [table, "BEGIN", "NOTIFY c", held],
  [temporary, "BEGIN", "DISCARD TEMP"],
  ["BEGIN", "DISCARD TEMP"],
  [temporary, "DROP TABLE u", "BEGIN", "DISCARD TEMP"],
].map((script) => [...script, "PREPARE TRANSACTION 'g'"]);

const inUse = ["BEGIN", "PREPARE TRANSACTION 'g'", "BEGIN", "NOTIFY c", "PREPARE TRANSACTION 'g'"];

export const sessionCommandTests = (native: Native, server: NativeServer) => {
  native("DISCARD and the notification statements are refused as on PostgreSQL", async () => {
    assert.deepEqual(await refusalDisagreements(server, sameMessages, codes), []);
    for (const script of sameCodes) {
      await server.withDatabase(async (client) => {
        const error = await firstError(client, script);
        const found = await replayedScript(script);
        assert.equal(found[0]?.code, error && missing[error.code!], script.join("; "));
      });
    }
  });

  native("PREPARE TRANSACTION after DISCARD TEMP or a notification is PostgreSQL's", async (t) => {
    const prepared = async (client: pg.Client, script: readonly string[]) => {
      const error = await firstError(client, script);
      const found = await replayedScript(script);
      // A prepared transaction outlives its database's connections.
      const held = await client.query(
        "SELECT gid FROM pg_prepared_xacts WHERE database = current_database()",
      );
      for (const { gid } of held.rows as readonly { gid: string }[]) {
        await client.query(`ROLLBACK PREPARED '${gid}'`);
      }
      assert.equal(found[0]?.code, error && codes[error.code!], script.join("; "));
      assert.ok(
        error === undefined || found[0]!.message.endsWith(error.message),
        `${script.join("; ")}: ${error?.message}, replay says ${found[0]?.message}`,
      );
    };
    let skipped = false;
    await server.withDatabase(async (client) => {
      const { rows } = await client.query("SHOW max_prepared_transactions");
      skipped =
        (rows[0] as { max_prepared_transactions: string }).max_prepared_transactions === "0";
    });
    if (skipped) {
      t.skip("max_prepared_transactions is 0 on this server");
      return;
    }
    for (const script of [...prepares, inUse]) {
      await server.withDatabase((client) => prepared(client, script));
    }
  });

  native("DISCARD ALL resets the role", () =>
    server.withDatabase(async (client) => {
      const role = "uncutsql_discard_role";
      await client.query(`CREATE ROLE ${role}`);
      try {
        for (const change of [`SET ROLE ${role}`, `SET SESSION AUTHORIZATION ${role}`]) {
          const before = await client.query("SELECT current_user AS name");
          await client.query(change);
          await client.query("DISCARD ALL");
          const after = await client.query("SELECT current_user AS name");
          assert.deepEqual(after.rows, before.rows, change);
        }
      } finally {
        await client.query(`DROP ROLE ${role}`);
      }
    }),
  );
};
