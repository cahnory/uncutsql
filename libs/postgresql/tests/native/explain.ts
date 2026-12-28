// `EXPLAIN` (ADR 0075 Decision 10.1 to 10.3, planner decisions X5, X6, X8 and X9 of PGS-07):
// PostgreSQL 18.7 runs the forms replay accepts without changing anything, and refuses the others
// with the SQLSTATE replay mirrors. With `ANALYZE` (X7) the statement has the effect replay gives it.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { accepted, missingTable, refusals, setup } from "../explain-forms.ts";
import { rejected } from "./alter-index.ts";
import { catalogSnapshot } from "./catalog.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import { run } from "./materialized-view-indexes.ts";
import type { NativeServer } from "./server.ts";
import { refusalDisagreements } from "./session-settings.ts";
import { throughModel } from "./table-properties.ts";

/** What a plain `EXPLAIN` must leave as it found it. */
const state = `SELECT
  (SELECT string_agg(relname, ',' ORDER BY relname) FROM pg_class
    WHERE relnamespace = 'public'::regnamespace),
  (SELECT string_agg(name, ',') FROM pg_cursors),
  (SELECT setting FROM pg_settings WHERE name = 'search_path'),
  (SELECT count(*) FROM t) + (SELECT count(*) FROM u) + (SELECT count(*) FROM nr)`;

/** What `EXPLAIN ANALYZE` creates. */
const creations = `CREATE TABLE t (a integer, b character varying(5));
INSERT INTO t VALUES (1, 'one');
EXPLAIN ANALYZE CREATE TABLE r AS SELECT a, b FROM t;
EXPLAIN ANALYZE SELECT b INTO i FROM t;
PREPARE q (integer) AS SELECT a, b, $1 AS c FROM t;
EXPLAIN ANALYZE CREATE TABLE s (x, y, z) AS EXECUTE q(1);
EXPLAIN ANALYZE CREATE TABLE u AS SELECT a FROM t WITH NO DATA;
EXPLAIN ANALYZE CREATE MATERIALIZED VIEW m (x) WITH (fillfactor = 70) AS SELECT a FROM t;
EXPLAIN ANALYZE CREATE MATERIALIZED VIEW n AS SELECT b FROM t WITH NO DATA;`;

const table = "CREATE TABLE t (a integer PRIMARY KEY)";
const readOnly = (sql: string) => [table, "BEGIN READ ONLY", `EXPLAIN ANALYZE ${sql}`, "COMMIT"];
const schema = ["CREATE SCHEMA s", "CREATE TABLE s.st (a integer)"];
const setPath = "SELECT set_config('search_path', 's', false)";

/** Each script runs statement by statement; the engine's first error is replay's refusal. */
const analyzed: readonly (readonly string[])[] = [
  readOnly("INSERT INTO t VALUES (1)"),
  readOnly("SELECT a FROM t FOR UPDATE"),
  readOnly("CREATE TABLE x AS SELECT a FROM t FOR UPDATE"),
  readOnly("CREATE TABLE x AS SELECT a FROM t"),
  readOnly("SELECT a INTO x FROM t"),
  readOnly("CREATE MATERIALIZED VIEW x AS SELECT a FROM t"),
  [...schema, `EXPLAIN ANALYZE ${setPath}`, "SELECT a FROM st"],
  [...schema, `EXPLAIN ANALYZE CREATE TABLE x AS ${setPath}`, "SELECT a FROM st"],
  [...schema, `EXPLAIN ANALYZE CREATE MATERIALIZED VIEW x AS ${setPath}`, "SELECT a FROM st"],
  [
    table,
    "INSERT INTO t VALUES (1)",
    "BEGIN",
    "DECLARE c CURSOR FOR SELECT a FROM t",
    "FETCH c",
    "EXPLAIN ANALYZE UPDATE t SET a = 5 WHERE CURRENT OF c",
    "COMMIT",
  ],
  [table, "BEGIN", "EXPLAIN ANALYZE DELETE FROM t WHERE CURRENT OF c"],
  [table, "EXPLAIN ANALYZE DECLARE c SCROLL CURSOR FOR SELECT a FROM t FOR UPDATE"],
  [table, "EXPLAIN ANALYZE DECLARE c CURSOR WITH HOLD FOR SELECT a FROM t FOR UPDATE"],
  [table, "EXPLAIN ANALYZE DECLARE c CURSOR FOR SELECT a FROM t", "FETCH c"],
];

const analyzedCodes: Readonly<Record<string, string>> = {
  "0A000": "IncompatibleChange",
  "25006": "ReadOnlyTransaction",
  "34000": "UndeclaredCursor",
  "42P01": "UndeclaredTable",
  "42P07": "RelationNameCollision",
};

export const explainTests = (native: Native, server: NativeServer): void => {
  native("EXPLAIN: PostgreSQL runs the forms replay accepts, and they change nothing", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      for (const sql of accepted) {
        await client.query("BEGIN");
        const before = await values(client, state);
        await client.query(sql);
        assert.deepEqual(await values(client, state), before, sql);
        await client.query("ROLLBACK");
      }
    }),
  );

  native("EXPLAIN: replay's refusals are PostgreSQL's", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      for (const { engine, message, sql, sqlState } of refusals) {
        const refusal = await rejected(client, sql);
        assert.equal(refusal.code, sqlState, sql);
        assert.ok(refusal.message.includes(engine ?? message), `${sql}: ${refusal.message}`);
      }
    }),
  );

  native("EXPLAIN: a write is accepted read-only, and EXPLAIN counts as a query", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      // No transaction block is needed, and no cursor name is looked up.
      await client.query("EXPLAIN DECLARE c CURSOR FOR SELECT a FROM t");
      await client.query("BEGIN");
      await client.query("DECLARE c CURSOR FOR SELECT 1");
      await client.query("EXPLAIN DECLARE c CURSOR FOR SELECT a FROM t");
      await client.query("ROLLBACK");
      for (const sql of [
        "EXPLAIN INSERT INTO t VALUES (1)",
        "EXPLAIN CREATE TABLE x AS SELECT 1",
        "EXPLAIN REFRESH MATERIALIZED VIEW m",
      ]) {
        await client.query("BEGIN READ ONLY");
        await client.query(sql);
        const refusal = await rejected(client, "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
        assert.equal(refusal.code, "25001", sql);
        await client.query("ROLLBACK");
      }
    }),
  );

  native("EXPLAIN: PREPARE TRANSACTION is refused after one that used temporaries", () =>
    server.withDatabase(async (client) => {
      await client.query("BEGIN");
      await client.query("EXPLAIN CREATE TEMP TABLE x AS SELECT 1");
      assert.equal((await rejected(client, "PREPARE TRANSACTION 'x'")).code, "0A000");
    }),
  );

  native("EXPLAIN EXECUTE: a prepared query whose table is gone is refused with 42P01", () =>
    server.withDatabase(async (client) => {
      await run(client, missingTable);
      for (const sql of ["EXPLAIN EXECUTE g", "EXPLAIN CREATE TABLE x AS EXECUTE g"]) {
        assert.equal((await rejected(client, sql)).code, "42P01", sql);
      }
    }),
  );

  native("EXPLAIN EXECUTE: the arguments are evaluated", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      for (const [at, sql] of [
        "EXPLAIN EXECUTE q(nextval('sq')::integer)",
        "EXPLAIN CREATE TABLE x AS EXECUTE q(nextval('sq')::integer)",
      ].entries()) {
        await client.query(sql);
        assert.deepEqual(
          await values(client, "SELECT last_value FROM sq"),
          [[String(at + 1)]],
          sql,
        );
      }
      await client.query("EXPLAIN SELECT nextval('sq')");
      assert.deepEqual(await values(client, "SELECT last_value FROM sq"), [["2"]]);
    }),
  );

  native("EXPLAIN ANALYZE REFRESH MATERIALIZED VIEW runs nothing", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      const rows = await values(client, "EXPLAIN ANALYZE REFRESH MATERIALIZED VIEW m");
      assert.deepEqual(rows, [["Utility statements have no plan structure"]]);
      assert.deepEqual(
        await values(client, "SELECT ispopulated FROM pg_matviews WHERE matviewname = 'm'"),
        [[false]],
      );
    }),
  );

  native("EXPLAIN ANALYZE: replay's refusals are PostgreSQL's", async () => {
    assert.deepEqual(await refusalDisagreements(server, analyzed, analyzedCodes), []);
  });

  // In place, PostgreSQL undoes the settings of a materialized view's query.
  native("EXPLAIN ANALYZE: what it skips and keeps unlike the statement in place", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      await client.query(`CREATE MATERIALIZED VIEW x AS ${setPath}`);
      assert.deepEqual(await values(client, "SHOW search_path"), [['"$user", public']]);
      await client.query(
        "EXPLAIN ANALYZE CREATE TABLE IF NOT EXISTS t AS SELECT nextval('sq') AS a",
      );
      assert.deepEqual(await values(client, "SELECT is_called FROM sq"), [[false]]);
      await client.query(`EXPLAIN ANALYZE CREATE MATERIALIZED VIEW y AS ${setPath}`);
      assert.deepEqual(await values(client, "SHOW search_path"), [["s"]]);
    }),
  );

  native("EXPLAIN ANALYZE: the relations it creates are the model's", () =>
    server.withDatabase(async (client) => {
      for (const statement of creations.split(";\n")) {
        await client.query(statement);
      }
      const direct = await catalogSnapshot(client);
      const written = await throughModel(creations);
      await server.withDatabase(async (other) => {
        await other.query(written);
        assert.deepEqual(await catalogSnapshot(other), direct, written);
      });
    }),
  );

  native("EXPLAIN ANALYZE: DECLARE runs its query, a rollback undoes a write", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      await client.query("BEGIN");
      await client.query("EXPLAIN ANALYZE DECLARE c CURSOR FOR SELECT nextval('sq')");
      assert.deepEqual(await values(client, "SELECT name FROM pg_cursors"), []);
      assert.deepEqual(await values(client, "SELECT is_called FROM sq"), [[true]]);
      await client.query("EXPLAIN ANALYZE INSERT INTO u VALUES (1)");
      await client.query("ROLLBACK");
      assert.deepEqual(await values(client, "SELECT count(*) FROM u"), [["0"]]);
    }),
  );

  // Replay refuses it, as `CREATE TABLE … AS EXECUTE` written in place (ADR 0075 Decision 6.5).
  native("EXPLAIN ANALYZE: PostgreSQL runs a prepared write that AS EXECUTE names", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      await client.query("EXPLAIN ANALYZE CREATE TABLE x AS EXECUTE w");
      assert.deepEqual(await values(client, "SELECT to_regclass('x'), count(*) FROM t"), [
        [null, "1"],
      ]);
    }),
  );
};
