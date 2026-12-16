// Special-syntax functions (ADR 0057 Decision 2, PGE-06-4): every form is accepted by PostgreSQL and
// by the parser, and where PostgreSQL refuses a form the replay refuses it with the engine's
// message. Their result types are in `query-result-cases.ts`. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import type pg from "pg";

import { refusals } from "./aggregate-window-calls.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const setup = `CREATE TABLE s (
  i integer, k integer, t text, u text, d date, tm time, tz timestamptz, ts timestamp, iv interval
);`;

/** Forms the engine runs. */
const accepted: readonly string[] = [
  "SELECT position('b' IN t), POSITION(u IN t), position(t || u IN u) FROM s",
  "SELECT substring(t FROM 2 FOR 3), substring(t FROM 2), substring(t FOR 3), substring(t FOR 3 FROM 2) FROM s",
  `SELECT substring(t SIMILAR '%#"o_b#"%' ESCAPE '#'), substring(t FROM 'o.b'), substring(t FROM '%#"o_b#"%' FOR '#') FROM s`,
  "SELECT substring(t, 2, 3), substring(t, 2), overlay(t, 'hom', 2, 4), overlay(t, u, 2) FROM s",
  "SELECT trim(LEADING 'x' FROM t), trim(TRAILING 'x' FROM t), trim(BOTH 'x' FROM t), trim('x' FROM t) FROM s",
  "SELECT trim(LEADING FROM t), trim(FROM t), trim(BOTH FROM t, 'xyz'), trim(t, 'xyz'), trim(t), trim(LEADING t), trim(TRAILING t, 'x') FROM s",
  "SELECT overlay(t PLACING 'hom' FROM 2 FOR 4), overlay(t PLACING u FROM 2) FROM s",
  "SELECT COLLATION FOR (t), collation for ('a') FROM s",
  "SELECT EXTRACT(YEAR FROM ts), extract(month FROM d), EXTRACT(DAY FROM iv), EXTRACT(HOUR FROM tm), EXTRACT(MINUTE FROM tz), EXTRACT(SECOND FROM ts), EXTRACT(EPOCH FROM tz), EXTRACT(dow FROM d), EXTRACT(century FROM ts), EXTRACT(timezone_hour FROM tz), EXTRACT('quarter' FROM d) FROM s",
  "SELECT ts AT TIME ZONE 'UTC', tz AT TIME ZONE 'America/Denver', ts AT TIME ZONE INTERVAL '-08:00', tz AT LOCAL, ts AT LOCAL FROM s",
  "SELECT ts AT TIME ZONE 'UTC' AT TIME ZONE 'UTC', 1 + EXTRACT(HOUR FROM tz AT LOCAL), (ts AT TIME ZONE 'x')::date FROM s",
  "SELECT (ts, ts) OVERLAPS (tz, tz), (d, iv) OVERLAPS (ts, iv), ROW(d, d) OVERLAPS ROW(d, d), (d, d) OVERLAPS (d, d) = true FROM s",
  "SELECT current_time(2), current_timestamp(0), localtime(3), localtimestamp(6), current_time, current_date, CURRENT_TIMESTAMP(7)",
  "SELECT USER, CURRENT_USER, SESSION_USER, CURRENT_ROLE, CURRENT_CATALOG, CURRENT_SCHEMA, SYSTEM_USER",
  "SELECT GROUPING(i), GROUPING(i, k) FROM s GROUP BY i, k",
  "SELECT i, GROUPING(i) FROM s GROUP BY ROLLUP (i)",
  "SELECT CAST(t AS text), CAST(i AS bigint), i::text, CAST(ts AS date) FROM s",
  "SELECT i FROM s GROUP BY i ORDER BY GROUPING(i) LIMIT 1 OFFSET POSITION('a' IN 'ba')",
];

/** Forms the engine refuses: the statement, its SQLSTATE and its message. */
const refused: readonly (readonly [sql: string, code: string, message: string])[] = [
  [
    "SELECT i FROM s WHERE GROUPING(i) = 0",
    "42803",
    "grouping operations are not allowed in WHERE",
  ],
  [
    "SELECT i FROM s GROUP BY GROUPING(i)",
    "42803",
    "grouping operations are not allowed in GROUP BY",
  ],
  [
    "SELECT s.i FROM s JOIN s AS u ON GROUPING(s.i) = 0",
    "42803",
    "grouping operations are not allowed in JOIN conditions",
  ],
  [
    "CREATE VIEW v AS SELECT substring(i FROM 2) FROM s",
    "42883",
    "function pg_catalog.substring(integer, integer) does not exist",
  ],
  [
    "CREATE VIEW v AS SELECT trim(BOTH 'a' FROM t, u, t) FROM s",
    "42883",
    "function pg_catalog.btrim(text, text, text, unknown) does not exist",
  ],
  [
    "CREATE VIEW v AS SELECT ts AT TIME ZONE d FROM s",
    "42883",
    "function pg_catalog.timezone(date, timestamp without time zone) does not exist",
  ],
  [
    "SELECT GROUPING(i) FROM s",
    "42803",
    "arguments to GROUPING must be grouping expressions of the associated query level",
  ],
  [
    "SELECT GROUPING(i) FROM s GROUP BY k",
    "42803",
    "arguments to GROUPING must be grouping expressions of the associated query level",
  ],
  [
    "SELECT (i, k, i) OVERLAPS (i, k) FROM s",
    "42601",
    "wrong number of parameters on left side of OVERLAPS expression",
  ],
  [
    "SELECT (i, k) OVERLAPS (i, k, i) FROM s",
    "42601",
    "wrong number of parameters on right side of OVERLAPS expression",
  ],
];

/** The forms of `sqls` the engine runs and the replay accepts, as the failures found. */
export const acceptedRun = async (
  client: pg.Client,
  setup: string,
  sqls: readonly string[],
): Promise<readonly string[]> => {
  await client.query(setup);
  const wrong: string[] = [];
  for (const sql of sqls) {
    const error = await client.query(sql).then(
      () => "",
      (found: { message: string }) => found.message,
    );
    const ours = refusals(`${setup} ${sql};`);
    if (error !== "" || ours !== "") {
      wrong.push(`${sql} | engine: ${error} | replay: ${ours}`);
    }
  }
  return wrong;
};

/** The forms the engine refuses with the SQLSTATE and message given and the replay refuses alike. */
export const refusedRun = async (
  client: pg.Client,
  setup: string,
  forms: readonly (readonly [sql: string, code: string, message: string])[],
): Promise<readonly string[]> => {
  await client.query(setup);
  const wrong: string[] = [];
  for (const [sql, code, message] of forms) {
    const error = await client.query(sql).then(
      () => ({ code: "", message: "accepted" }),
      (found: { code: string; message: string }) => found,
    );
    if (error.code !== code || error.message !== message) {
      wrong.push(`${sql} | engine ${error.code}: ${error.message}`);
      continue;
    }
    const found = refusals(`${setup} ${sql};`);
    if (!found.includes(message) && !found.includes(`(${message})`)) {
      wrong.push(`${sql} | replay: ${found}`);
    }
  }
  return wrong;
};

export const specialSyntaxTests = (native: Native, server: NativeServer): void => {
  native("special-syntax forms run on PostgreSQL and replay", () =>
    server.withDatabase(async (client) => {
      assert.deepEqual(await acceptedRun(client, setup, accepted), []);
    }),
  );

  native("special-syntax forms are refused as PostgreSQL refuses them", () =>
    server.withDatabase(async (client) => {
      assert.deepEqual(await refusedRun(client, setup, refused), []);
    }),
  );
};
