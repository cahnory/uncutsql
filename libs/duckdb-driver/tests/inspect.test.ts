// Native checks of live introspection and the catalog fingerprint (ADR 0014 Decision 7). They
// skip under `UNCUTSQL_DUCKDB=off`.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { DuckDBConnection } from "@duckdb/node-api";
import { Effect } from "effect";

import { canonicalDatabaseSchema, dialect } from "@uncutsql/duckdb";
import { schemas } from "@uncutsql/duckdb/conformance";
import { nativeEngine, withTarget } from "@uncutsql/duckdb/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import type { CatalogFingerprint } from "../src/catalog.ts";
import { withDatabase } from "../src/connection.ts";
import { inspectDatabase } from "../src/inspect.ts";

const engine = nativeEngine();
const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: engine.skip }, body);
};

/** Runs `sql` on `path`, then `read` on the same connection. */
const on = <A>(
  path: string,
  sql: string,
  read: (connection: DuckDBConnection) => Effect.Effect<A, unknown>,
): Promise<A> =>
  Effect.runPromise(
    withDatabase(path, {}, (connection) =>
      Effect.flatMap(
        Effect.promise(async () => {
          if (sql.trim() !== "") {
            await connection.run(sql);
          }
        }),
        () => read(connection),
      ),
    ),
  );

const declared = (sql: string) =>
  Effect.runSync(
    Effect.flatMap(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema), (model) =>
      canonicalDatabaseSchema(model),
    ),
  );

for (const { file, text } of schemas) {
  native(`${file}: the live canonical model equals the declared canonical model`, async () => {
    await withTarget(async (path) => {
      assert.deepEqual(await on(path, text, inspectDatabase), declared(text));
    });
  });
}

const history = `CREATE TABLE main."__uncutsql_migrations" (
  id INTEGER PRIMARY KEY, sha256 VARCHAR NOT NULL UNIQUE CHECK (length(sha256) = 64));
CREATE INDEX history_sha ON main."__uncutsql_migrations" (sha256);
CREATE TEMP TABLE scratch (a INTEGER PRIMARY KEY, b JSON);
CREATE TEMP VIEW scratch_view AS SELECT a FROM scratch;
CREATE TEMP SEQUENCE scratch_ids;
CREATE TEMP MACRO scratch_add(x) AS x + 1`;

native("the history table and the temp catalog are excluded", async () => {
  await withTarget(async (path) => {
    const [empty, emptyFingerprint] = await on(path, "", (connection) =>
      Effect.all([inspectDatabase(connection), catalogFingerprint(connection)]),
    );
    assert.deepEqual(empty, declared(""));
    const [live, fingerprint] = await on(path, history, (connection) =>
      Effect.all([inspectDatabase(connection), catalogFingerprint(connection)]),
    );
    assert.deepEqual(live, empty);
    assert.deepEqual(fingerprint, emptyFingerprint);
  });
});

const refusals: readonly (readonly [string, string])[] = [
  ["CREATE SCHEMA s; CREATE SEQUENCE s.ids", "sequence s.ids"],
  ["CREATE TYPE mood AS ENUM ('sad', 'happy')", "type main.mood"],
  ["CREATE MACRO add_one(x) AS x + 1", "macro main.add_one"],
  ["CREATE MACRO one_row() AS TABLE SELECT 1 AS a", "table macro main.one_row"],
  ["CREATE TABLE docs (body JSON)", "column main.docs.body (data type JSON)"],
  ["CREATE TABLE shapes (shape GEOMETRY)", "column main.shapes.shape (data type GEOMETRY)"],
];

for (const [sql, object] of refusals) {
  native(`introspection refuses ${object}`, async () => {
    await withTarget(async (path) => {
      const error = await on(path, sql, (connection) => Effect.flip(inspectDatabase(connection)));
      assert.equal(error.message, `Unsupported live schema object ${object}`);
    });
  });
}

const forward = `CREATE SCHEMA s;
CREATE TABLE s.p (id INTEGER PRIMARY KEY, code VARCHAR UNIQUE);
CREATE TABLE s.t (a INTEGER NOT NULL CHECK (a > 0), b INTEGER DEFAULT 1, c INTEGER AS (a + b),
  p_id INTEGER REFERENCES s.p (id), CHECK (b < 10));
CREATE INDEX t_b ON s.t (b);
CREATE UNIQUE INDEX t_expr ON s.t ((a * 2));
CREATE VIEW s.v AS SELECT a, b FROM s.t`;

const reordered = `CREATE SCHEMA s;
CREATE TABLE s.p (id INTEGER, code VARCHAR, UNIQUE (code), PRIMARY KEY (id));
CREATE TABLE s.t (a INTEGER NOT NULL, b INTEGER DEFAULT 1, c INTEGER AS (a + b),
  p_id INTEGER, CHECK (b < 10), FOREIGN KEY (p_id) REFERENCES s.p (id), CHECK (a > 0));
CREATE UNIQUE INDEX t_expr ON s.t ((a * 2));
CREATE VIEW s.v AS SELECT a, b FROM s.t;
CREATE INDEX t_b ON s.t (b)`;

const fingerprintOf = (path: string, sql: string): Promise<CatalogFingerprint> =>
  on(path, sql, catalogFingerprint);

native("the fingerprint leaves out constraint_index and duckdb_tables().sql", async () => {
  await withTarget(async (path) => {
    const fingerprint = await fingerprintOf(path, forward);
    assert.ok(fingerprint.constraints.length > 0);
    assert.ok(fingerprint.constraints.every((row) => !("constraint_index" in row)));
    assert.ok(fingerprint.tables.every((row) => !("sql" in row)));
    assert.ok(fingerprint.indexes.every((row) => typeof row["sql"] === "string"));
    assert.ok(fingerprint.columns.some((row) => row["is_generated"] === true));
    assert.ok(fingerprint.columns.every((row) => "generation_expression" in row));
  });
});

native("the fingerprint is stable across reopen and declaration order", async () => {
  await withTarget(async (first) => {
    await withTarget(async (second) => {
      const built = await fingerprintOf(first, forward);
      assert.deepEqual(await fingerprintOf(first, ""), built, "reopen");
      assert.deepEqual(await fingerprintOf(second, reordered), built, "declaration order");
      assert.notDeepEqual(
        await fingerprintOf(second, "ALTER TABLE s.p ALTER code SET DEFAULT 'x'"),
        built,
      );
    });
  });
});
