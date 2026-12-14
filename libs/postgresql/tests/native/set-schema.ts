// `ALTER TABLE … SET SCHEMA` (ADR 0056 Decision 3, PGT-03-6): the replay, written back by
// `fromDatabaseSchema`, gives PostgreSQL's catalog, and the refusals carry PostgreSQL's messages.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

/** A table with an identity column, an owned sequence, an index, a reader and a referencing key. */
const base = `CREATE SCHEMA s;
CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, n integer NOT NULL, name text UNIQUE);
CREATE SEQUENCE q OWNED BY t.n;
ALTER TABLE t ALTER COLUMN n SET DEFAULT nextval('q');
CREATE INDEX t_name ON t (name);
CREATE TABLE c (t_id integer REFERENCES t (id), other integer REFERENCES t (id));
CREATE VIEW v AS SELECT id, name FROM t;
COMMENT ON TABLE t IS 'moved';
COMMENT ON COLUMN t.name IS 'the name';
COMMENT ON SEQUENCE q IS 'owned';
COMMENT ON INDEX t_name IS 'by name';\n`;

const moves: readonly string[] = [
  "ALTER TABLE t SET SCHEMA s",
  "ALTER TABLE public.t SET SCHEMA s",
  "ALTER TABLE ONLY t SET SCHEMA s",
  "ALTER TABLE t * SET SCHEMA s",
  "ALTER TABLE IF EXISTS t SET SCHEMA s",
  // The schema the table is in: no effect.
  "ALTER TABLE t SET SCHEMA public",
  "ALTER TABLE c SET SCHEMA s; ALTER TABLE s.c RENAME TO d",
  "ALTER TABLE c RENAME TO d; ALTER TABLE d SET SCHEMA s",
  "ALTER TABLE t SET SCHEMA s; ALTER TABLE s.t SET SCHEMA public",
  "ALTER TABLE t SET SCHEMA s; INSERT INTO s.t (n, name) VALUES (1, 'a')",
  "ALTER TABLE c SET SCHEMA s",
];

/** Changes PostgreSQL refuses, with the setup that makes them so. */
const refusals: readonly (readonly [setup: string, sql: string])[] = [
  ["CREATE TABLE s.t (a integer);", "ALTER TABLE t SET SCHEMA s"],
  ["CREATE VIEW s.t AS SELECT 1 AS a;", "ALTER TABLE t SET SCHEMA s"],
  ["CREATE TYPE s.t AS ENUM ('a');", "ALTER TABLE t SET SCHEMA s"],
  ["CREATE TABLE s.o (a integer); CREATE INDEX t_name ON s.o (a);", "ALTER TABLE t SET SCHEMA s"],
  [
    "CREATE TABLE s.o (a integer UNIQUE); ALTER TABLE s.o RENAME CONSTRAINT o_a_key TO t_pkey;",
    "ALTER TABLE t SET SCHEMA s",
  ],
  ["CREATE SEQUENCE s.t_id_seq;", "ALTER TABLE t SET SCHEMA s"],
  ["CREATE SEQUENCE s.q;", "ALTER TABLE t SET SCHEMA s"],
];

export const setSchemaTests = (native: Native, server: NativeServer): void => {
  for (const sql of moves) {
    native(`${sql}: the catalog is the model's, replayed and written back`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${base}${sql}`);
        const direct = await catalogSnapshot(client);
        const written = await throughModel(`${base}${sql};`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), direct, written);
        });
      }),
    );
  }

  native("a schema no statement declares is UndeclaredNamespace, as PostgreSQL refuses it", () =>
    server.withDatabase(async (client) => {
      const sql = "ALTER TABLE t SET SCHEMA nowhere";
      await client.query(base);
      await assert.rejects(client.query(sql), /schema "nowhere" does not exist/);
      const error = (await Effect.runPromise(
        Effect.flip(replay(`${base}${sql}`)),
      )) as SchemaDiffError;
      assert.deepEqual(
        error.diagnostics.map((item) => item.code),
        ["UndeclaredNamespace"],
      );
    }),
  );

  for (const [setup, sql] of refusals) {
    native(`${setup} ${sql}: refused with PostgreSQL's message`, () =>
      server.withDatabase(async (client) => {
        const given = `${base}${setup}\n`;
        await client.query(given);
        const refusal = (await client.query(sql).then(
          () => assert.fail(`${sql} was accepted`),
          (error: unknown) => error,
        )) as { message: string };
        const error = (await Effect.runPromise(
          Effect.flip(replay(`${given}${sql}`)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.message.slice(item.message.indexOf(": ") + 2)),
          [refusal.message],
          sql,
        );
      }),
    );
  }
};
