// INCLUDE, WITH (…) and USING INDEX TABLESPACE of UNIQUE and PRIMARY KEY (ADR 0056 Decision 2.1,
// PGT-05): the replay, written back by `fromDatabaseSchema`, gives the catalog of the constraint
// index (definition, `reloptions`, tablespace), the refusals carry PostgreSQL's messages, and the
// columns of INCLUDE follow renames, drops and retypes as PostgreSQL has them. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const setup = "CREATE TABLE t (a integer, b integer, c text, d integer, e integer);\n";

/** Each form, with the `reloptions` PostgreSQL stores for the constraint index, when it has any. */
const forms: readonly (readonly [name: string, sql: string, parameters?: readonly string[]])[] = [
  [
    "column UNIQUE WITH",
    "ALTER TABLE t ADD COLUMN u integer UNIQUE WITH (deduplicate_items = off, fillfactor = 70)",
    ["deduplicate_items=off", "fillfactor=70"],
  ],
  [
    "column PRIMARY KEY WITH and the default tablespace",
    "CREATE TABLE u (id integer PRIMARY KEY WITH (fillfactor = '80') USING INDEX TABLESPACE pg_default)",
    ["fillfactor=80"],
  ],
  [
    "column UNIQUE NULLS NOT DISTINCT WITH DEFERRABLE",
    "CREATE TABLE u (id integer UNIQUE NULLS NOT DISTINCT WITH (fillfactor = 90) DEFERRABLE INITIALLY DEFERRED)",
    ["fillfactor=90"],
  ],
  ["table UNIQUE INCLUDE", "ALTER TABLE t ADD CONSTRAINT k UNIQUE (a, b) INCLUDE (e, c)"],
  [
    "table PRIMARY KEY INCLUDE WITH",
    "ALTER TABLE t ADD PRIMARY KEY (a) INCLUDE (b, c) WITH (fillfactor = 100)",
    ["fillfactor=100"],
  ],
  [
    "table UNIQUE NULLS NOT DISTINCT INCLUDE WITH TABLESPACE",
    "ALTER TABLE t ADD UNIQUE NULLS NOT DISTINCT (a, b) INCLUDE (c) WITH (deduplicate_items) USING INDEX TABLESPACE pg_default",
    ["deduplicate_items=true"],
  ],
  [
    "CREATE TABLE with every clause",
    "CREATE TABLE u (a integer, b integer, c integer, CONSTRAINT p PRIMARY KEY (a, b) INCLUDE (c) WITH (fillfactor = 50) USING INDEX TABLESPACE pg_default DEFERRABLE, CONSTRAINT q UNIQUE NULLS NOT DISTINCT (c) INCLUDE (a) WITH (vacuum_cleanup_index_scale_factor = 0.5) NOT DEFERRABLE)",
  ],
  [
    "INCLUDE column renamed",
    "ALTER TABLE t ADD UNIQUE (a) INCLUDE (b); ALTER TABLE t RENAME COLUMN b TO z",
  ],
  [
    "INCLUDE column retyped",
    "ALTER TABLE t ADD UNIQUE (a) INCLUDE (b) DEFERRABLE; ALTER TABLE t ALTER COLUMN b TYPE bigint",
  ],
  [
    "INCLUDE column dropped drops the constraint",
    "ALTER TABLE t ADD CONSTRAINT k UNIQUE (a) INCLUDE (b); ALTER TABLE t DROP COLUMN b",
  ],
  [
    "CLUSTER ON a constraint index with INCLUDE",
    "ALTER TABLE t ADD CONSTRAINT k UNIQUE (a) INCLUDE (b); ALTER TABLE t CLUSTER ON k",
  ],
  [
    "REPLICA IDENTITY on a primary key with INCLUDE",
    "ALTER TABLE t ADD CONSTRAINT k PRIMARY KEY (a) INCLUDE (b); ALTER TABLE t REPLICA IDENTITY USING INDEX k",
  ],
];

/** Statements PostgreSQL refuses with SQLSTATE 22023; replay refuses them with its message. */
const refusals: readonly (readonly [name: string, sql: string])[] = [
  ["a missing parameter", "ALTER TABLE t ADD UNIQUE (a) WITH (nope = 1)"],
  ["a heap parameter", "ALTER TABLE t ADD PRIMARY KEY (a) WITH (autovacuum_enabled = true)"],
  ["a parameter of another method", "ALTER TABLE t ADD UNIQUE (a) WITH (fastupdate = on)"],
  ["fillfactor below its range", "ALTER TABLE t ADD UNIQUE (a) WITH (fillfactor = 9)"],
  ["a repeated parameter", "ALTER TABLE t ADD UNIQUE (a) WITH (fillfactor = 70, fillfactor = 80)"],
];

/** Statements PostgreSQL's grammar refuses (42601), which the parser refuses too. */
const unparsed: readonly string[] = [
  "ALTER TABLE t ADD UNIQUE (a) WITH (toast.fillfactor = 70)",
  "CREATE TABLE u (a integer PRIMARY KEY WITH (toast.fillfactor = 70))",
  "ALTER TABLE t ADD UNIQUE (a) WITH ()",
  "ALTER TABLE t ADD UNIQUE (a) INCLUDE ()",
  "ALTER TABLE t ADD UNIQUE (a) WITH (fillfactor = 70) INCLUDE (b)",
  "ALTER TABLE t ADD UNIQUE (a) USING INDEX TABLESPACE pg_default WITH (fillfactor = 70)",
  "CREATE TABLE u (a integer UNIQUE INCLUDE (b), b integer)",
];

const rejected = async (client: { query: (sql: string) => Promise<unknown> }, sql: string) =>
  (await client.query(sql).then(
    () => assert.fail(`${sql} was accepted`),
    (error: unknown) => error,
  )) as { code: string; message: string };

export const constraintIndexParametersTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, parameters] of forms) {
    native(
      `constraint index parameters: ${name}, replayed and written back, give the catalog of the SQL`,
      () =>
        server.withDatabase(async (client) => {
          await client.query(setup + sql);
          const direct = await catalogSnapshot(client);
          if (parameters !== undefined) {
            const reported = (direct.indexes as readonly { parameters: unknown }[]).filter(
              (item) => item.parameters !== null,
            );
            assert.deepEqual(
              reported.map((item) => item.parameters),
              [parameters],
            );
          }
          const written = await throughModel(setup + sql);
          await server.withDatabase(async (other) => {
            await other.query(written);
            assert.deepEqual(await catalogSnapshot(other), direct, written);
          });
        }),
    );
  }

  for (const [name, sql] of refusals) {
    native(`constraint index parameters: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        await client.query(setup);
        const refusal = await rejected(client, sql);
        assert.equal(refusal.code, "22023");
        const error = (await Effect.runPromise(
          Effect.flip(replay(setup + sql)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => [item.code, item.message]),
          [["IncompatibleChange", `ALTER TABLE public.t: ${refusal.message}`]],
        );
      }),
    );
  }

  native("constraint index parameters: the parser refuses what PostgreSQL's grammar refuses", () =>
    server.withDatabase(async (client) => {
      for (const sql of unparsed) {
        await client.query(setup);
        assert.equal((await rejected(client, sql)).code, "42601", sql);
        await client.query("DROP TABLE t");
        assert.ok(await Effect.runPromise(Effect.flip(dialect.parse(setup + sql))), sql);
      }
    }),
  );

  native("constraint index parameters: a refused list in CREATE TABLE", () =>
    server.withDatabase(async (client) => {
      const sql = "CREATE TABLE u (a integer UNIQUE WITH (nope = 1))";
      const refusal = await rejected(client, sql);
      assert.equal(refusal.code, "22023");
      const error = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
      assert.ok(
        error.diagnostics.some(
          (item) => item.code === "IncompatibleChange" && item.message.includes(refusal.message),
        ),
        JSON.stringify(error.diagnostics),
      );
    }),
  );

  native("constraint index parameters: a tablespace is a property of the constraint index", () =>
    server.withDatabase(async (client) => {
      const directory = await mkdtemp(join(tmpdir(), "uncutsql-key-tablespace-"));
      const space = `uncutsql_kts_${process.pid}`;
      try {
        await client.query(`CREATE TABLESPACE ${space} LOCATION '${directory}'`);
        const sql = `${setup}ALTER TABLE t ADD CONSTRAINT k UNIQUE (a) INCLUDE (b) WITH (fillfactor = 70) USING INDEX TABLESPACE ${space}`;
        await client.query(sql);
        const direct = await catalogSnapshot(client);
        const row = (direct.indexes as readonly { name: string; tablespace: string }[]).find(
          (item) => item.name === "k",
        );
        assert.equal(row?.tablespace, space);
        const written = await throughModel(sql);
        await client.query("DROP TABLE t");
        await client.query(written);
        assert.deepEqual(await catalogSnapshot(client), direct, written);
        await client.query("DROP TABLE t");
      } finally {
        await client.query(`DROP TABLESPACE IF EXISTS ${space}`).catch(() => undefined);
        await rm(directory, { force: true, recursive: true });
      }
    }),
  );
};
