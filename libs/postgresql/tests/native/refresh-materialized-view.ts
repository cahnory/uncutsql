// `REFRESH MATERIALIZED VIEW` and population (ADR 0061 Decisions 5.3 to 5.5, PGO-05-4): the
// replay's population is PostgreSQL 18.7's `pg_class.relispopulated`, what PostgreSQL refuses is
// refused with its SQLSTATE and message, and the locks are those the costs report (`pg_locks`).
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { messageOf, rejected } from "./alter-index.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import { refusedBy, run } from "./materialized-view-indexes.ts";
import type { NativeServer } from "./server.ts";
import { replay } from "./table-properties.ts";

const setup = `CREATE TABLE t (a integer NOT NULL, b integer);
INSERT INTO t VALUES (1, 2), (3, 4);
CREATE MATERIALIZED VIEW v AS SELECT a, b FROM t;
CREATE UNIQUE INDEX v_a ON v (a);
CREATE MATERIALIZED VIEW e AS SELECT a, b FROM t WITH NO DATA;
CREATE MATERIALIZED VIEW u AS SELECT a FROM t;
CREATE VIEW p AS SELECT a FROM e;\n`;

/** Forms PostgreSQL 18.7 accepts, and what they leave populated. */
const forms: readonly string[] = [
  "REFRESH MATERIALIZED VIEW e",
  "REFRESH MATERIALIZED VIEW public.e WITH DATA",
  "REFRESH MATERIALIZED VIEW v WITH NO DATA",
  "REFRESH MATERIALIZED VIEW CONCURRENTLY v",
  "REFRESH MATERIALIZED VIEW CONCURRENTLY v WITH DATA",
  "REFRESH MATERIALIZED VIEW v",
  "REFRESH MATERIALIZED VIEW e WITH NO DATA",
  "REFRESH MATERIALIZED VIEW v WITH NO DATA; REFRESH MATERIALIZED VIEW v",
  "REFRESH MATERIALIZED VIEW e; REFRESH MATERIALIZED VIEW e WITH NO DATA",
  "ALTER MATERIALIZED VIEW e RENAME TO f",
  "ALTER MATERIALIZED VIEW v RENAME TO w; ALTER MATERIALIZED VIEW w RENAME TO v",
  "CREATE SCHEMA s; ALTER MATERIALIZED VIEW e SET SCHEMA s",
  "DROP MATERIALIZED VIEW e CASCADE; CREATE MATERIALIZED VIEW e AS SELECT a FROM t",
  "DROP MATERIALIZED VIEW u; CREATE MATERIALIZED VIEW u AS SELECT a FROM t WITH NO DATA",
  "CREATE MATERIALIZED VIEW w AS SELECT a FROM t WITH NO DATA",
  "CREATE MATERIALIZED VIEW w AS SELECT a FROM t WITH NO DATA; REFRESH MATERIALIZED VIEW w",
  "DROP VIEW p; DROP MATERIALIZED VIEW e CASCADE",
  "CREATE MATERIALIZED VIEW w AS SELECT a FROM e WITH NO DATA",
  "CREATE VIEW q AS SELECT a FROM e",
  "CREATE TABLE c AS SELECT a FROM e WITH NO DATA",
];

/** Reads of `e`, which has no data, that PostgreSQL refuses with 55000. */
const reads: readonly string[] = [
  "SELECT a FROM e",
  "SELECT * FROM p",
  "SELECT a FROM t WHERE a IN (SELECT a FROM e)",
  "INSERT INTO t SELECT a, b FROM e",
  "UPDATE t SET b = 1 WHERE a IN (SELECT a FROM e)",
  "DELETE FROM t USING e WHERE t.a = e.a",
  "CREATE TABLE c AS SELECT a FROM e",
  "SELECT a INTO c FROM e",
  "CREATE MATERIALIZED VIEW w AS SELECT a FROM e",
  "CREATE MATERIALIZED VIEW r AS SELECT a FROM e WITH NO DATA; REFRESH MATERIALIZED VIEW r",
  "CREATE MATERIALIZED VIEW r AS SELECT a FROM p WITH NO DATA; REFRESH MATERIALIZED VIEW r",
  "WITH x AS (SELECT a FROM e) SELECT a FROM x",
];

/** What PostgreSQL refuses of `REFRESH`, with the SQLSTATE it gives and the code replay reports. */
const refusals: readonly (readonly [sql: string, state: string, code: string])[] = [
  ["REFRESH MATERIALIZED VIEW CONCURRENTLY e", "0A000", "IncompatibleChange"],
  ["REFRESH MATERIALIZED VIEW CONCURRENTLY u", "55000", "IncompatibleChange"],
  [
    "CREATE INDEX u_a ON u (a); REFRESH MATERIALIZED VIEW CONCURRENTLY u",
    "55000",
    "IncompatibleChange",
  ],
  [
    "CREATE UNIQUE INDEX u_a ON u ((a + 1)); REFRESH MATERIALIZED VIEW CONCURRENTLY u",
    "55000",
    "IncompatibleChange",
  ],
  [
    "CREATE UNIQUE INDEX u_a ON u (a) WHERE a > 0; REFRESH MATERIALIZED VIEW CONCURRENTLY u",
    "55000",
    "IncompatibleChange",
  ],
  [
    "CREATE UNIQUE INDEX e_a ON e (a); REFRESH MATERIALIZED VIEW CONCURRENTLY e",
    "0A000",
    "IncompatibleChange",
  ],
  ["REFRESH MATERIALIZED VIEW nope", "42P01", "UndeclaredView"],
  ["REFRESH MATERIALIZED VIEW t", "0A000", "WrongObjectKind"],
  ["REFRESH MATERIALIZED VIEW p", "42809", "WrongObjectKind"],
  ["REFRESH MATERIALIZED VIEW v_a", "42809", "WrongObjectKind"],
  ["REFRESH MATERIALIZED VIEW CONCURRENTLY nope", "42P01", "UndeclaredView"],
];

const populations = (client: Parameters<typeof values>[0]) =>
  values(
    client,
    `SELECT n.nspname, c.relname, c.relispopulated FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'm' ORDER BY 1, 2`,
  );

/** The diagnostics of the replay of `sql`, as `code: message`. */
const failures = async (sql: string) =>
  (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;

export const refreshMaterializedViewTests = (native: Native, server: NativeServer): void => {
  for (const sql of forms) {
    native(`${sql}: replay's population is relispopulated`, () =>
      server.withDatabase(async (client) => {
        await run(client, setup + sql);
        for (const [schema, name, populated] of await populations(client)) {
          const read = `SELECT 1 FROM ${String(schema)}.${String(name)}`;
          // Replay accepts a read of a view exactly when PostgreSQL says it holds data.
          const found = await Effect.runPromise(
            Effect.match(replay(`${setup}${sql}; ${read}`), {
              onFailure: () => false,
              onSuccess: () => true,
            }),
          );
          assert.equal(found, populated, `${sql}: ${read}`);
        }
      }),
    );
  }

  for (const sql of reads) {
    native(`${sql}: a read of a view without data is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        await run(client, setup);
        const refusal = (await refusedBy(client, sql)) as {
          code: string;
          hint?: string;
          message: string;
        };
        assert.equal(refusal.code, "55000", sql);
        const error = await failures(`${setup}${sql}`);
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          ["IncompatibleChange"],
          sql,
        );
        assert.deepEqual(messageOf(error), [`${refusal.message}. ${refusal.hint}`], sql);
      }),
    );
  }

  for (const [sql, state, code] of refusals) {
    native(`${sql}: refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        await run(client, setup);
        const refusal = (await refusedBy(client, sql)) as {
          code: string;
          hint?: string;
          message: string;
        };
        assert.equal(refusal.code, state, sql);
        const error = await failures(`${setup}${sql}`);
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          [code],
          sql,
        );
        if (code === "IncompatibleChange" || code === "WrongObjectKind") {
          const expected =
            refusal.hint === undefined ? refusal.message : `${refusal.message}. ${refusal.hint}`;
          assert.deepEqual(messageOf(error), [expected], sql);
        }
      }),
    );
  }

  native("CONCURRENTLY with WITH NO DATA is refused with 42601 and PostgreSQL's text", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      const refusal = await refusedBy(
        client,
        "REFRESH MATERIALIZED VIEW CONCURRENTLY v WITH NO DATA",
      );
      assert.equal(refusal.code, "42601");
      assert.equal(
        refusal.message,
        "CONCURRENTLY and WITH NO DATA options cannot be used together",
      );
    }),
  );

  native("a BEGIN ATOMIC body refuses REFRESH with 0A000 as a utility command", () =>
    server.withDatabase(async (client) => {
      await run(client, setup);
      const sql =
        "CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC REFRESH MATERIALIZED VIEW v; END";
      const refusal = await rejected(client, sql);
      assert.equal(refusal.code, "0A000");
      const error = await failures(`${setup}${sql}`);
      assert.ok(messageOf(error).includes(refusal.message), messageOf(error).join("\n"));
    }),
  );

  /** `CONCURRENTLY` runs in a transaction block and takes EXCLUSIVE; the plain form ACCESS EXCLUSIVE. */
  for (const [sql, mode] of [
    ["REFRESH MATERIALIZED VIEW CONCURRENTLY v", "ExclusiveLock"],
    ["REFRESH MATERIALIZED VIEW v", "AccessExclusiveLock"],
    ["REFRESH MATERIALIZED VIEW v WITH NO DATA", "AccessExclusiveLock"],
  ] as const) {
    native(`${sql}: takes ${mode} inside a transaction`, () =>
      server.withDatabase(async (client) => {
        await run(client, setup);
        await client.query("BEGIN");
        await client.query(sql);
        // The strongest lock held is the one the cost preview reports.
        const held = (
          await values(
            client,
            "SELECT mode FROM pg_locks WHERE relation = 'v'::regclass AND pid = pg_backend_pid() ORDER BY 1",
          )
        ).map(([item]) => String(item));
        assert.ok(held.includes(mode), `${sql}: ${held.join(", ")}`);
        assert.equal(held.includes("AccessExclusiveLock"), mode === "AccessExclusiveLock", sql);
        await client.query("COMMIT");
      }),
    );
  }
};
