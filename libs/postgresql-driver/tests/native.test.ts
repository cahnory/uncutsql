// Native checks against the dialect's test server (ADR 0003 Decision 6, ADR 0004 Decision 8).
// Every native check of the driver lives in this one file so that a test run starts one cluster
// (`node --test` runs each file in its own process). `UNCUTSQL_POSTGRES=off` skips them with
// their reason; `UNCUTSQL_POSTGRES_URL` selects an external server.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { canonicalDatabaseSchema, dialect } from "@uncutsql/postgresql";
import { nativeServer, pinnedVersionNum } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import {
  openClient,
  parseTarget,
  setUpTransaction,
  verifyServerVersion,
} from "../src/connection.ts";
import { inspectDatabase } from "../src/inspect.ts";

const server = nativeServer();

/** A check against the native server, skipped with its reason under `UNCUTSQL_POSTGRES=off`. */
const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

// ---------------------------------------------------------------------------
// Version: always the first test.

native(
  `the server is the pinned PostgreSQL 18.7 (server_version_num ${pinnedVersionNum})`,
  async () => {
    const version = await server.withDatabase(
      async (client) =>
        (await client.query("SELECT current_setting('server_version_num') AS version")).rows[0]
          ?.version,
    );
    assert.equal(version, pinnedVersionNum);
  },
);

native("a url() target connects, passes the version check and sets up a transaction", async () => {
  const cluster = await server.cluster();
  const target = Effect.runSync(parseTarget(cluster.url(cluster.adminDatabase)));
  const client = await Effect.runPromise(openClient(target));
  try {
    await Effect.runPromise(verifyServerVersion(client, target));
    await client.query("BEGIN");
    await Effect.runPromise(setUpTransaction(client, target));
    const shown = async (name: string) =>
      (await client.query(`SHOW ${name}`)).rows[0]?.[name] as string;
    assert.equal(await shown("search_path"), "public");
    assert.equal(await shown("standard_conforming_strings"), "on");
    assert.equal(await shown("client_encoding"), "UTF8");
    assert.equal(await shown("lock_timeout"), "5s");
    await client.query("ROLLBACK");
    // SET LOCAL lasts until the end of the transaction only.
    assert.equal(await shown("lock_timeout"), "0");
  } finally {
    await client.end();
  }
});

// ---------------------------------------------------------------------------
// Live canonical model (ADR 0004 Decision 8, item 1).

const fixtures = new URL("../../postgresql/tests/fixtures/schema/valid/", import.meta.url);
const valid = globSync("*.sql", { cwd: fixtures }).toSorted();
const source = (file: string): string => readFileSync(new URL(file, fixtures), "utf8");

const declared = (text: string) =>
  Effect.runSync(
    Effect.gen(function* () {
      const statements = yield* dialect.parse(text);
      return yield* canonicalDatabaseSchema(yield* dialect.toDatabaseSchema(statements));
    }),
  );

/** The live canonical model and fingerprint, read in one transaction as the driver does. */
const read = async (client: pg.Client) => {
  await client.query("BEGIN");
  try {
    await Effect.runPromise(setUpTransaction(client));
    const model = await Effect.runPromise(inspectDatabase(client));
    const fingerprint = await Effect.runPromise(catalogFingerprint(client));
    // The previous search_path is restored.
    assert.equal((await client.query("SHOW search_path")).rows[0]?.search_path, "public");
    return { fingerprint, model };
  } finally {
    await client.query("COMMIT");
  }
};

const live = (text: string) =>
  server.withDatabase(async (client) => {
    await client.query(text);
    return read(client);
  });

const failure = async (text: string): Promise<string> =>
  server.withDatabase(async (client) => {
    await client.query(text);
    const result = await Effect.runPromise(Effect.flip(inspectDatabase(client)));
    return result.message;
  });

test("the valid fixture corpus is not empty", () => {
  assert.ok(valid.length >= 5, String(valid.length));
});

for (const file of valid) {
  native(`${file}: the live canonical model equals the declared canonical model`, async () => {
    const text = source(file);
    const { model } = await live(text);
    assert.deepEqual(model, declared(text));
  });
}

native("an empty database has the canonical model of an empty schema", async () => {
  const { model } = await live("SELECT 1");
  assert.deepEqual(model, declared(""));
});

// ---------------------------------------------------------------------------
// Unsupported live objects.

const table = "CREATE TABLE t (a integer);";
const unsupportedCases: readonly (readonly [string, string])[] = [
  ["CREATE MATERIALIZED VIEW mv AS SELECT 1 AS a", "materialized view public.mv"],
  ["CREATE SEQUENCE s", "sequence public.s"],
  ["CREATE TYPE pair AS (a integer, b integer)", "composite type public.pair"],
  ["CREATE TABLE p (a integer) PARTITION BY RANGE (a)", "partitioned table public.p"],
  ["CREATE UNLOGGED TABLE u (a integer)", "unlogged table public.u"],
  ["CREATE TABLE p (a integer); CREATE TABLE c () INHERITS (p)", "inheritance public.c"],
  [
    `${table} CREATE TRIGGER tr BEFORE UPDATE ON t FOR EACH ROW
      EXECUTE FUNCTION suppress_redundant_updates_trigger()`,
    "trigger public.t.tr",
  ],
  [`${table} CREATE RULE r AS ON INSERT TO t DO INSTEAD NOTHING`, "rule public.t.r"],
  [`${table} CREATE POLICY pol ON t USING (true)`, "policy public.t.pol"],
  [`${table} ALTER TABLE t ENABLE ROW LEVEL SECURITY`, "row-level security public.t"],
  ["CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1'", "function public.f"],
  ["CREATE PROCEDURE pr() LANGUAGE sql AS 'SELECT 1'", "procedure public.pr"],
  ["CREATE SCHEMA app; CREATE TYPE app.mood AS ENUM ('ok')", "type app.mood"],
  ["CREATE DOMAIN positive AS integer CHECK (VALUE > 0)", "domain public.positive"],
  [`CREATE COLLATION c2 FROM "C"`, "collation public.c2"],
  ["CREATE TABLE t (a inet)", "column type inet public.t.a"],
  ["CREATE TABLE t (a interval year)", "column type interval year public.t.a"],
  [`${table} CREATE INDEX h ON t USING hash (a)`, "index public.h"],
  [`CREATE TABLE t (a text); CREATE INDEX o ON t (a text_pattern_ops)`, "index public.o"],
  [`${table} CREATE INDEX i ON t (a) INCLUDE (a)`, "index public.i"],
  [`${table} CREATE INDEX i ON t (a) WITH (fillfactor = 50)`, "index public.i"],
  [`${table} CREATE UNIQUE INDEX i ON t (a) NULLS NOT DISTINCT`, "index public.i"],
  [`CREATE TABLE t (a integer, EXCLUDE USING btree (a WITH =))`, "constraint public.t.t_a_excl"],
  [`${table} ALTER TABLE t ADD CONSTRAINT k CHECK (a > 0) NOT VALID`, "constraint public.t.k"],
  [`${table} ALTER TABLE t ADD CONSTRAINT k CHECK (a > 0) NOT ENFORCED`, "constraint public.t.k"],
];

for (const [text, object] of unsupportedCases) {
  native(`introspection refuses an unsupported ${object}`, async () => {
    assert.equal(await failure(text), `Unsupported live schema object ${object}`);
  });
}

native("introspection ignores grants and comments", async () => {
  const text = "CREATE SCHEMA app; CREATE TABLE app.t (a integer PRIMARY KEY)";
  const { model } = await live(`${text};
    GRANT USAGE ON SCHEMA app TO PUBLIC; GRANT SELECT ON app.t TO PUBLIC;
    COMMENT ON SCHEMA app IS 'app'; COMMENT ON TABLE app.t IS 'note';
    COMMENT ON COLUMN app.t.a IS 'key'; COMMENT ON CONSTRAINT t_pkey ON app.t IS 'pk'`);
  assert.deepEqual(model, declared(text));
});

// ---------------------------------------------------------------------------
// Exclusions: the history table, its constraints and index, and the session's temporary schema.

const historyTable = `CREATE TABLE public."__uncutsql_migrations" (
  id integer CONSTRAINT "__uncutsql_migrations_pkey" PRIMARY KEY CHECK (id > 0),
  sha256 text NOT NULL,
  dialect text NOT NULL,
  format_version integer NOT NULL,
  database_json text NOT NULL,
  catalog_json text NOT NULL,
  server_version_num integer NOT NULL,
  applied_at timestamptz NOT NULL
)`;

native("the history table and the session's temporary objects are excluded", async () => {
  const text = source("table-constraints.sql");
  const plain = await live(text);
  const extended = await server.withDatabase(async (client) => {
    await client.query(text);
    await client.query(historyTable);
    await client.query(
      "CREATE TEMPORARY TABLE scratch (a integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, b inet)",
    );
    await client.query("CREATE INDEX ON scratch (b)");
    await client.query("CREATE TEMPORARY VIEW scratch_view AS SELECT a FROM scratch");
    return read(client);
  });
  assert.deepEqual(extended.model, plain.model);
  assert.deepEqual(extended.model, declared(text));
  assert.deepEqual(extended.fingerprint, plain.fingerprint);
});

// ---------------------------------------------------------------------------
// Catalog fingerprint (ADR 0004 Decision 8, item 2).

for (const file of valid) {
  native(`${file}: the fingerprint is stable across databases and no-op transactions`, async () => {
    const text = source(file);
    const first = await live(text);
    const second = await server.withDatabase(async (client) => {
      await client.query(text);
      const before = await read(client);
      await client.query("BEGIN");
      await client.query("CREATE TABLE no_op (a integer GENERATED ALWAYS AS IDENTITY)");
      await client.query("DROP TABLE no_op");
      await client.query("COMMIT");
      await client.query("BEGIN; SELECT 1; COMMIT");
      const after = await read(client);
      assert.deepEqual(after, before);
      return after;
    });
    assert.deepEqual(second.fingerprint, first.fingerprint);
    // JSON-safe, for `catalog_json`.
    assert.deepEqual(JSON.parse(JSON.stringify(first.fingerprint)), first.fingerprint);
  });
}

native(
  "the fingerprint tells apart what the canonical model drops, the canonical model does not",
  async () => {
    const base = `CREATE TABLE t (a integer NOT NULL DEFAULT 1 CHECK (a > 0),
      b integer GENERATED ALWAYS AS (a * 2) STORED);
      CREATE INDEX i ON t ((a + 1)) WHERE a > 5;
      CREATE VIEW v AS SELECT a FROM t WHERE a > 1`;
    const reference = await live(base);
    assert.ok(
      reference.fingerprint.constraints.some(
        (row) => row["type"] === "n" && row["name"] === "t_a_not_null",
      ),
    );
    for (const changed of [
      base.replace("DEFAULT 1", "DEFAULT 2"),
      base.replace("a > 0", "a >= 0"),
      base.replace("a * 2", "a * 3"),
      base.replace("(a + 1)", "(a + 2)"),
      base.replace("a > 5", "a > 6"),
      base.replace("a > 1", "a > 2"),
      `${base}; ALTER TABLE t RENAME CONSTRAINT t_a_not_null TO a_present`,
    ]) {
      const other = await live(changed);
      assert.deepEqual(other.model, reference.model, changed);
      assert.notDeepEqual(other.fingerprint, reference.fingerprint, changed);
    }
  },
);

native(
  "the fingerprint uses ordinal positions and leaves out identity sequence names",
  async () => {
    const reference = await live("CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY, b text)");
    // Another sequence name (`t_a_seq1`) and attnum 3 for `b`.
    const other = await live(`CREATE SEQUENCE t_a_seq;
    CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY, x integer, b text);
    ALTER TABLE t DROP COLUMN x; DROP SEQUENCE t_a_seq`);
    assert.deepEqual(other.fingerprint, reference.fingerprint);
    assert.ok(!reference.fingerprint.relations.some((row) => row["kind"] === "S"));
    assert.equal(reference.fingerprint.identitySequences.length, 1);
  },
);

native("the fingerprint is read inside a transaction only", async () => {
  await server.withDatabase(async (client) => {
    const error = await Effect.runPromise(Effect.flip(catalogFingerprint(client)));
    assert.match(error.message, /inside a transaction/);
  });
});
