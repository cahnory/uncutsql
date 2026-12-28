// The REST transport of d1:// targets (ADR 0016 Decision 4) against a recorded fake fetch: request
// shape, the executor end to end, error mapping with remedies, and the token kept out of messages.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationConformance, migrationSource } from "@uncutsql/conformance";
import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { dialect } from "@uncutsql/d1";
import { fromDatabaseSchema } from "@uncutsql/sqlite";
import { schemas } from "@uncutsql/sqlite/conformance";

import { batchFailure, makeExecutor, targetOpener } from "../src/executor.ts";
import { missingToken, remoteTransport, unknownOutcome } from "../src/remote.ts";
import type { RemoteFetch, RemoteOptions } from "../src/remote.ts";
import type { D1RemoteTarget } from "../src/target.ts";
import type { D1Statement } from "../src/transport.ts";
import { fakeD1, respond } from "./fake-d1.ts";
import { remoteSkip } from "./remote/harness.ts";

const token = "cf-secret-token-0123456789";
const target: D1RemoteTarget = { accountId: "acc 1", databaseId: "db-1", kind: "remote" };

const batch = (statements: readonly D1Statement[], options: RemoteOptions) =>
  Effect.runPromiseExit(
    Effect.flatMap(remoteTransport(target, options), (transport) => transport.batch(statements)),
  );

/** The message of a failed batch; it never contains the token. */
const failure = async (statements: readonly D1Statement[], options: RemoteOptions) => {
  const exit = await batch(statements, options);
  assert.equal(exit._tag, "Failure");
  const text = String(exit.cause);
  assert.ok(!text.includes(token), text);
  return text;
};

const answering =
  (status: number, body: unknown): RemoteFetch =>
  () =>
    respond(status, body);

const env = { CLOUDFLARE_API_TOKEN: token };

test("a batch is one POST to /query with a { batch } body and the bearer token", async () => {
  const fake = fakeD1(token);
  const exit = await batch(
    [
      "CREATE TABLE t (a, b)",
      { params: [1, null], sql: "INSERT INTO t VALUES (?, ?)" },
      "SELECT a, b FROM t",
    ],
    { env, fetch: fake.fetch },
  );
  assert.equal(exit._tag, "Success");
  assert.deepEqual(exit.value, [
    { changes: 0, rows: [] },
    { changes: 1, rows: [] },
    { changes: 1, rows: [{ a: 1, b: null }] },
  ]);
  assert.deepEqual(fake.requests, [
    {
      body: {
        batch: [
          { sql: "CREATE TABLE t (a, b)" },
          { params: [1, null], sql: "INSERT INTO t VALUES (?, ?)" },
          { sql: "SELECT a, b FROM t" },
        ],
      },
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      method: "POST",
      url: "https://api.cloudflare.com/client/v4/accounts/acc%201/d1/database/db-1/query",
    },
  ]);
});

test("an empty batch sends nothing", async () => {
  const fake = fakeD1(token);
  assert.equal((await batch([], { env, fetch: fake.fetch }))._tag, "Success");
  assert.equal(fake.requests.length, 0);
});

test("a failing batch changes nothing and reports D1's message", async () => {
  const fake = fakeD1(token);
  const text = await failure(["CREATE TABLE t (a)", "INSERT INTO missing VALUES (1)"], {
    env,
    fetch: fake.fetch,
  });
  assert.match(text, /D1 refused the request \(HTTP 400: no such table: missing: SQLITE_ERROR/);
  const tables = await batch(["SELECT name FROM sqlite_schema"], { env, fetch: fake.fetch });
  assert.deepEqual(tables._tag === "Success" && tables.value[0]!.rows, []);
});

test("without CLOUDFLARE_API_TOKEN a d1:// target fails with the remedy and sends nothing", async () => {
  const fake = fakeD1(token);
  for (const variables of [{}, { CLOUDFLARE_API_TOKEN: "  " }]) {
    const exit = await batch(["SELECT 1"], { env: variables, fetch: fake.fetch });
    assert.equal(exit._tag, "Failure");
    assert.match(String(exit.cause), new RegExp(missingToken));
  }
  assert.equal(fake.requests.length, 0);
  assert.equal(
    missingToken,
    "Set CLOUDFLARE_API_TOKEN to a Cloudflare API token with the D1 Write permission to use d1:// targets",
  );
});

const echo = (status: number) =>
  answering(status, {
    errors: [{ code: 10000, message: `Authentication error for ${token}` }],
    success: false,
  });

const statusCases = [
  [
    401,
    echo(401),
    /refused the API token in CLOUDFLARE_API_TOKEN .*D1 Write permission on account acc 1/,
  ],
  [403, echo(403), /refused the API token .*\[CLOUDFLARE_API_TOKEN\]/],
  [404, echo(404), /D1 database db-1 was not found in account acc 1 .*Check the d1:\/\//],
  [413, echo(413), /too big for the D1 REST API/],
  [429, echo(429), /rate limit was reached .*Wait, then run the command again/],
  [
    500,
    answering(500, {
      errors: [{ code: 7500, message: "D1 DB storage operation exceeded timeout" }],
    }),
    /D1 refused the request \(HTTP 500: D1 DB storage operation exceeded timeout \(7500\)\)/,
  ],
  [
    502,
    () => Promise.resolve({ status: 502, text: async () => "<html>" }),
    /HTTP 502\), so its outcome is unknown/,
  ],
] as const;

for (const [status, fetch, expected] of statusCases) {
  test(`HTTP ${status} is reported with its remedy and without the token`, async () => {
    assert.match(await failure(["SELECT 1"], { env, fetch }), expected);
  });
}

test("no answer within the timeout, or no connection, leaves the outcome unknown", async () => {
  const silent: RemoteFetch = (_url, init) =>
    new Promise((_resolve, reject) =>
      init.signal.addEventListener("abort", () => reject(init.signal.reason)),
    );
  assert.match(
    await failure(["SELECT 1"], { env, fetch: silent, timeoutMs: 20 }),
    /D1 sent no answer within 0\.02 seconds, so its outcome is unknown/,
  );
  const offline: RemoteFetch = () => Promise.reject(new TypeError(`fetch failed (${token})`));
  assert.match(
    await failure(["SELECT 1"], { env, fetch: offline }),
    /could not be reached \(fetch failed \(\[CLOUDFLARE_API_TOKEN\]\)\), so its outcome is unknown/,
  );
  assert.match(
    batchFailure(4, `D1 sent no answer within 90 seconds, so ${unknownOutcome}`),
    /^Migration 4 may have been applied: .* Run the command again: it reads the history/,
  );
});

test("unexpected answers are refused", async () => {
  for (const body of [
    { result: [], success: true },
    { result: [null], success: true },
    { result: [{ results: 1 }], success: true },
    { errors: [], success: false },
  ]) {
    assert.match(
      await failure(["SELECT 1"], { env, fetch: answering(200, body) }),
      /unexpected|D1 refused the request/,
    );
  }
  assert.match(
    await failure(["SELECT 1"], {
      env,
      fetch: answering(200, { result: [{ error: "x", success: false }], success: true }),
    }),
    /D1 refused the request: x/,
  );
});

test("the remote suite runs only when UNCUTSQL_D1_REMOTE and CLOUDFLARE_API_TOKEN are set", () => {
  const reason =
    /set UNCUTSQL_D1_REMOTE=d1:\/\/<account_id>\/<database_id> and CLOUDFLARE_API_TOKEN/;
  assert.match(String(remoteSkip({})), reason);
  assert.match(String(remoteSkip({ UNCUTSQL_D1_REMOTE: "d1://a/b" })), reason);
  assert.match(String(remoteSkip({ CLOUDFLARE_API_TOKEN: token })), reason);
  assert.equal(remoteSkip({ CLOUDFLARE_API_TOKEN: token, UNCUTSQL_D1_REMOTE: "d1://a/b" }), false);
});

// ---------------------------------------------------------------------------
// The executor on d1:// targets, through the fake

const fake = fakeD1(token);
const remote = makeExecutor(targetOpener({ env, fetch: fake.fetch }));

migrationConformance("D1 over the REST transport", {
  dialect,
  executor: remote,
  fromDatabaseSchema,
  schemas,
  targets: {
    skip: false,
    withTarget: async (body) => {
      const id = randomUUID();
      try {
        return await body(`d1://account/${id}`);
      } finally {
        fake.databases.get(id)?.close();
        fake.databases.delete(id);
      }
    },
  },
});

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const model = (sql: string) =>
  Effect.flatMap(dialect.parse(sql), (statements) => dialect.toDatabaseSchema(statements));
const source = async (
  id: number,
  before: string,
  after: string,
  down: string,
): Promise<MigrationSource> => {
  const previous = await run(model(before));
  const next = await run(model(after));
  const plan = planDatabaseMigration(await run(diffDatabases(previous, next)));
  const lowered = await run(dialect.lowerMigration(plan, previous, next));
  const up = `-- uncutsql-chain v1 root ${"a".repeat(64)}\n${await run(dialect.encodeMigration(lowered))}`;
  return migrationSource({ down, id, up });
};
const verify = (actual: DatabaseSchema, expected: DatabaseSchema) =>
  Effect.flatMap(diffDatabases(expected, actual), (diff) =>
    diff.changes.length ? Effect.fail(new Error("live model differs")) : Effect.void,
  );

test("the executor applies, checkpoints and extracts a d1:// target through the REST API", async () => {
  const schema = "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL);";
  const first = await source(1, "", schema, "DROP TABLE t;");
  const desired = await run(model(schema));
  const where = `d1://account/${randomUUID()}`;
  assert.deepEqual(await run(remote.apply(where, [first], desired, verify)), {
    appliedIds: [1],
    lastAppliedId: 1,
  });
  assert.deepEqual(await run(remote.checkpoint(where)), { id: 1, sha256: first.sha256 });
  assert.deepEqual(
    (await run(remote.extract!(where))).parts.map((part) => part.name),
    ["t"],
  );
  const exit = await Effect.runPromiseExit(
    makeExecutor(targetOpener({ env: {}, fetch: fake.fetch })).checkpoint(where),
  );
  assert.equal(exit._tag, "Failure");
  assert.match(String(exit.cause), new RegExp(missingToken));
});

const virtual = `CREATE TABLE t (id INTEGER PRIMARY KEY);
CREATE VIRTUAL TABLE docs USING fts5(a);
CREATE TABLE docs_notes (note TEXT);`;
const virtualDown = "DROP TABLE docs; DROP TABLE docs_notes; DROP TABLE t;";

/** A target whose database already holds `sql`. */
const created = (sql: string) => {
  const id = randomUUID();
  const database = new DatabaseSync(":memory:");
  database.exec(sql);
  fake.databases.set(id, database);
  return `d1://account/${id}`;
};

const tables = (where: string) =>
  fake.databases
    .get(where.slice("d1://account/".length))!
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);

const partNames = async (where: string) =>
  (await run(remote.extract!(where))).parts.map((part) => part.name).sort();

test("a database with an FTS5 table applies, extracts, rolls back and drops it", async () => {
  const first = await source(1, "", virtual, virtualDown);
  const desired = await run(model(virtual));
  const where = `d1://account/${randomUUID()}`;
  assert.deepEqual(await run(remote.apply(where, [first], desired, verify)), {
    appliedIds: [1],
    lastAppliedId: 1,
  });
  assert.ok(tables(where).includes("docs_data"));
  assert.deepEqual(await run(remote.apply(where, [first], desired, verify)), {
    appliedIds: [],
    lastAppliedId: 1,
  });
  const tip = await run(remote.checkpoint(where));
  assert.deepEqual(tip, { id: 1, sha256: first.sha256 });
  assert.deepEqual(await partNames(where), ["docs", "docs_notes", "t"]);
  await run(remote.rollback!(where, [first], await run(model("")), verify, tip));
  assert.deepEqual(tables(where), ["__uncutsql_migrations"]);
});

test("an adopted database with an FTS5 table takes the migration that drops it", async () => {
  const first = await source(1, "", virtual, virtualDown);
  const kept = "CREATE TABLE t (id INTEGER PRIMARY KEY); CREATE TABLE docs_notes (note TEXT);";
  const second = await source(2, virtual, kept, "CREATE VIRTUAL TABLE docs USING fts5(a);");
  const where = created(virtual);
  await run(remote.adopt!(where, [first], verify, await run(model(virtual))));
  assert.deepEqual(await run(remote.checkpoint(where)), { id: 1, sha256: first.sha256 });
  assert.deepEqual(
    await run(remote.apply(where, [first, second], await run(model(kept)), verify)),
    {
      appliedIds: [2],
      lastAppliedId: 2,
    },
  );
  assert.deepEqual(tables(where), ["__uncutsql_migrations", "docs_notes", "t"]);
});

test("a user table with a name FTS5 reserves but did not create is kept", async () => {
  // The user's table comes first: after the virtual table, the name is reserved.
  const schema = `CREATE TABLE docs_docsize (x);
CREATE VIRTUAL TABLE docs USING fts5(a, columnsize=0);`;
  const where = `d1://account/${randomUUID()}`;
  const first = await source(1, "", schema, "DROP TABLE docs; DROP TABLE docs_docsize;");
  await run(remote.apply(where, [first], await run(model(schema)), verify));
  assert.deepEqual(await partNames(where), ["docs", "docs_docsize"]);
});

test("apply refuses a virtual table without history, and a desired one it cannot hold", async () => {
  const schema = "CREATE VIRTUAL TABLE docs USING fts5(a);";
  const first = await source(1, "", schema, "DROP TABLE docs;");
  const desired = await run(model(schema));
  const where = created(schema);
  const refused = await Effect.runPromiseExit(remote.apply(where, [first], desired, verify));
  assert.equal(refused._tag, "Failure");
  assert.match(String(refused.cause), /Refusing to adopt a nonempty database/);
  for (const identity of [
    { catalog: "temp", name: "docs" },
    { catalog: "main", name: "__uncutsql_apply_guard" },
  ]) {
    const held = { ...desired, virtualTables: [{ ...desired.virtualTables![0]!, identity }] };
    const exit = await Effect.runPromiseExit(remote.apply(where, [first], held, verify));
    assert.equal(exit._tag, "Failure");
    assert.match(String(exit.cause), /D1 migrations use the main database only/);
  }
});

test("a migration refused by D1 over REST names the migration, D1's message and a remedy", async () => {
  const first = await source(1, "", "CREATE TABLE t (id INTEGER PRIMARY KEY);", "DROP TABLE t;");
  const refusing: RemoteFetch = async (url, init) =>
    /apply_guard/.test(init.body)
      ? respond(400, {
          errors: [{ code: 7500, message: "not authorized to use function: x: SQLITE_AUTH" }],
          success: false,
        })
      : fake.fetch(url, init);
  const exit = await Effect.runPromiseExit(
    makeExecutor(targetOpener({ env, fetch: refusing })).apply(
      `d1://account/${randomUUID()}`,
      [first],
      await run(model("CREATE TABLE t (id INTEGER PRIMARY KEY);")),
      verify,
    ),
  );
  assert.equal(exit._tag, "Failure");
  assert.match(
    String(exit.cause),
    /Migration 1 was not applied: D1 refused an operation or function: D1 refused the request \(HTTP 400: not authorized/,
  );
});
