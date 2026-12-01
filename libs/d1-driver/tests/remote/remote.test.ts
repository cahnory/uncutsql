// The opt-in remote run of ADR 0016 Decision 6: the probes of the (H) facts (REST batch atomicity
// and parameters, the 30-second limit, the statement count, the function allowlist, the remote
// SQLite version and authorizer equal to local), then migrationConformance on the remote database.
// Skipped unless UNCUTSQL_D1_REMOTE=d1://<account_id>/<database_id> and CLOUDFLARE_API_TOKEN are
// set; the database must be disposable: every check empties it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { migrationConformance } from "@uncutsql/conformance";
import { dialect } from "@uncutsql/d1";
import { fromDatabaseSchema } from "@uncutsql/sqlite";
import { schemas } from "@uncutsql/sqlite/conformance";

import { batchFailure, executor } from "../../src/executor.ts";
import { bindingTransport } from "../../src/transport.ts";
import type { D1Transport } from "../../src/transport.ts";
import { skip as localSkip, withDatabase } from "../native/harness.ts";
import { openRemote, remoteTarget, reset, send, skip } from "./harness.ts";

const withRemote = async <A>(body: (transport: D1Transport) => Promise<A>): Promise<A> => {
  const transport = await openRemote();
  await reset(transport);
  try {
    return await body(transport);
  } finally {
    await reset(transport);
  }
};

const tableNames = async (transport: D1Transport) => {
  const result = await send(transport, ["SELECT name FROM sqlite_schema WHERE type = 'table'"]);
  assert.ok(typeof result !== "string", String(result));
  return result[0]!.rows.map((row) => row.name);
};

test("(H) D1-6: a failing REST batch leaves none of its changes", { skip }, () =>
  withRemote(async (transport) => {
    const failed = await send(transport, [
      "CREATE TABLE atomic (a)",
      "INSERT INTO atomic VALUES (1)",
      "INSERT INTO missing VALUES (1)",
    ]);
    assert.equal(typeof failed, "string");
    assert.ok(!(await tableNames(transport)).includes("atomic"), "a REST batch is not atomic");
  }),
);

test("(H) D1-6: REST parameters keep null, integers and text", { skip }, () =>
  withRemote(async (transport) => {
    const result = await send(transport, [
      { params: [null, 7, "x"], sql: "SELECT ? IS NULL AS n, typeof(?) AS i, typeof(?) AS t" },
    ]);
    assert.ok(typeof result !== "string", String(result));
    assert.deepEqual(result[0]!.rows, [{ i: "integer", n: 1, t: "text" }]);
  }),
);

test("(H) D1-7: a REST batch of 2,000 statements runs", { skip }, () =>
  withRemote(async (transport) => {
    const statements = Array.from(
      { length: 2_000 },
      (_, index) => `INSERT INTO n VALUES (${index})`,
    );
    const result = await send(transport, ["CREATE TABLE n (a)", ...statements]);
    assert.ok(typeof result !== "string", String(result));
    const count = await send(transport, ["SELECT count(*) AS c FROM n"]);
    assert.ok(typeof count !== "string", String(count));
    assert.deepEqual(count[0]!.rows, [{ c: 2_000 }]);
  }),
);

test("(H) D1-7: D1 stops a REST request after 30 seconds, mapped to the remedy", { skip }, (t) =>
  withRemote(async (transport) => {
    const started = Date.now();
    const result = await send(transport, [
      "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 100000000000) SELECT count(*) FROM c",
    ]);
    const seconds = (Date.now() - started) / 1000;
    t.diagnostic(`after ${seconds} s: ${String(result)}`);
    assert.equal(typeof result, "string", "the request was not stopped");
    assert.match(batchFailure(1, result as string), /30-second request limit/);
  }),
);

// ---------------------------------------------------------------------------
// The function allowlist and authorizer: each probe runs alone, locally and remotely, and its
// outcome (ok, not authorized, no such function, or another error) must be the same.

const functions = [
  "sqlite_version()",
  "sqlite_source_id()",
  "sqlite_compileoption_used('ENABLE_FTS5')",
  "load_extension('x')",
  "randomblob(4)",
  "zeroblob(1)",
  "random()",
  "changes()",
  "last_insert_rowid()",
  "total_changes()",
  "unhex('41')", // 3.41
  "octet_length('a')", // 3.43
  "timediff('2024-01-02', '2024-01-01')", // 3.43
  "concat('a', 'b')", // 3.44
  "string_agg('a', ',')", // 3.44
  "jsonb('{}')", // 3.45
  "json_pretty('{}')", // 3.46
  "iif(1, 2)", // 3.48
  "unistr('A')", // 3.50
  "format('%d', 1)",
  "printf('%d', 1)",
  "json_extract('{\"a\":1}', '$.a')",
  "json_group_array(1)",
  "likelihood(1, 0.5)",
  "sqrt(4)",
  "ln(1)",
  "soundex('a')",
  "date('now')",
  "strftime('%s', 'now')",
  "julianday('now')",
  "hex(x'00')",
  "quote('a')",
  "glob('a', 'a')",
  "like('a', 'a')",
  "typeof(1)",
  "sqlite_offset(1)",
  "percentile(1, 50)",
  "median(1)",
  "regexp('a', 'a')",
].map((expression) => `SELECT ${expression} AS v`);

const statements = [
  "PRAGMA compile_options",
  "PRAGMA foreign_keys",
  "PRAGMA foreign_key_check",
  "PRAGMA defer_foreign_keys = ON",
  "PRAGMA table_list",
  "PRAGMA journal_mode",
  "PRAGMA user_version",
  "SELECT * FROM pragma_table_xinfo('sqlite_schema')",
  "SELECT * FROM pragma_foreign_key_check(NULL, 'main')",
  "SELECT count(*) FROM temp.sqlite_schema",
  "CREATE TEMP TABLE probe_temp (a)",
  "ATTACH ':memory:' AS other",
  "BEGIN",
  "SAVEPOINT s",
  "VACUUM",
  "ANALYZE",
];

/** Probes whose rows are compared too: the authorized function and module lists. */
const listings = [
  "SELECT name, narg FROM pragma_function_list ORDER BY name, narg",
  "SELECT name FROM pragma_module_list ORDER BY name",
];

const outcome = (result: Awaited<ReturnType<typeof send>>, rows: boolean): string => {
  if (typeof result !== "string") {
    return rows ? `ok ${JSON.stringify(result[0]!.rows)}` : "ok";
  }
  if (/not authorized|SQLITE_AUTH/i.test(result)) {
    return "not authorized";
  }
  if (/no such function/i.test(result)) {
    return "no such function";
  }
  if (/state\.storage\.transaction\(\)/.test(result)) {
    return "transaction refused";
  }
  return `error: ${result.replace(/^.*?(HTTP \d+: )?/, "").slice(0, 120)}`;
};

const outcomes = async (transport: D1Transport) => {
  const found: Record<string, string> = {};
  for (const sql of [...functions, ...statements]) {
    found[sql] = outcome(await send(transport, [sql]), false);
  }
  for (const sql of listings) {
    found[sql] = outcome(await send(transport, [sql]), true);
  }
  return found;
};

test(
  "(H) D1-12, D1-13: functions and the authorizer behave remotely as on local D1",
  { skip: skip || localSkip },
  (t) =>
    withRemote(async (remote) => {
      const local = await withDatabase((db) => outcomes(bindingTransport(db, async () => {})));
      const found = await outcomes(remote);
      for (const [sql, value] of Object.entries(found)) {
        t.diagnostic(`${sql}: ${value.slice(0, 160)}`);
      }
      assert.deepEqual(found, local);
    }),
);

// ---------------------------------------------------------------------------
// migrationConformance on the remote database, emptied around each fixture

migrationConformance("D1 remote", {
  dialect,
  executor,
  fromDatabaseSchema,
  schemas,
  targets: {
    skip,
    withTarget: (body) => withRemote(() => body(remoteTarget())),
  },
});
