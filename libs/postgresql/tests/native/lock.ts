// `LOCK TABLE` (ADR 0075 Decision 10.4, PGS-07-2): the relations and the mode of replay's flow are
// those of PostgreSQL 18.7's `pg_locks`, and what it refuses is refused with its message.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { messageOf, rejected } from "./alter-index.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import { run } from "./materialized-view-indexes.ts";
import type { NativeServer } from "./server.ts";
import { replay } from "./table-properties.ts";

const setup = `CREATE TABLE p (a integer) PARTITION BY RANGE (a);
CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10) PARTITION BY RANGE (a);
CREATE TABLE p11 PARTITION OF p1 FOR VALUES FROM (0) TO (5);
CREATE TABLE base (a integer);
CREATE TABLE child () INHERITS (base);
CREATE TABLE grand () INHERITS (child);
CREATE TABLE s (a integer);
CREATE TABLE u (a integer);
CREATE FOREIGN DATA WRAPPER w;
CREATE SERVER srv FOREIGN DATA WRAPPER w;
CREATE FOREIGN TABLE f (a integer) SERVER srv;
CREATE FOREIGN TABLE fc () INHERITS (u) SERVER srv;
CREATE SEQUENCE sq;
CREATE MATERIALIZED VIEW m AS SELECT a FROM s;
CREATE INDEX s_a ON s (a);
CREATE TYPE comp AS (a integer);
CREATE VIEW v1 AS SELECT a FROM base;
CREATE VIEW v2 AS WITH x AS (SELECT a FROM ONLY u), y AS (SELECT a FROM s)
  SELECT a FROM v1 WHERE a IN (SELECT a FROM x) AND a IN (SELECT a FROM p)
    AND EXISTS (SELECT 1 FROM f) AND EXISTS (SELECT 1 FROM m) AND EXISTS (SELECT 1 FROM sq);
CREATE VIEW v3 AS TABLE s;\n`;

const locks: readonly string[] = [
  "LOCK v2",
  "LOCK ONLY v1 IN SHARE MODE",
  "LOCK v3 IN ROW SHARE MODE",
  "LOCK p IN SHARE MODE",
  "LOCK ONLY p IN EXCLUSIVE MODE",
  "LOCK base IN SHARE ROW EXCLUSIVE MODE",
  "LOCK ONLY base IN SHARE UPDATE EXCLUSIVE MODE",
  "LOCK base *, u IN ACCESS SHARE MODE",
  "LOCK u, u IN ROW EXCLUSIVE MODE NOWAIT",
];

/** `ShareRowExclusiveLock` as `LOCK` writes it. */
const modeOf = (lock: unknown) =>
  String(lock)
    .replace(/Lock$/, "")
    .replace(/(?<=[a-z])(?=[A-Z])/g, " ")
    .toUpperCase();

export const lockTests = (native: Native, server: NativeServer): void => {
  for (const sql of locks) {
    native(`${sql}: replay's flow locks what pg_locks shows`, () =>
      server.withDatabase(async (client) => {
        await run(client, setup);
        await client.query("BEGIN");
        await client.query(sql);
        const held = await values(
          client,
          `SELECT c.relname, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
             JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE l.pid = pg_backend_pid() AND n.nspname = 'public'
             AND c.relkind IN ('r', 'p', 'v', 'f', 'm', 'S')`,
        );
        await client.query("ROLLBACK");
        const ast = await Effect.runPromise(dialect.parse(`${setup}BEGIN;\n${sql}`));
        const flow = (await Effect.runPromise(dialect.toDataFlow!(ast))).at(-1)!;
        assert.ok(flow._tag === "DataFlow", sql);
        const mode = (ast.at(-1) as { readonly mode: string }).mode;
        assert.deepEqual(
          flow.rows.sources.map((table) => `${table.name} ${mode}`).toSorted(),
          held.map(([name, lock]) => `${String(name)} ${modeOf(lock)}`).toSorted(),
          sql,
        );
      }),
    );
  }

  for (const name of ["f", "m", "sq", "s_a", "comp", "nothing"]) {
    native(`LOCK s, ${name}: refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        await run(client, setup);
        await client.query("BEGIN");
        const sql = `LOCK s, ${name}`;
        const refusal = await rejected(client, sql);
        await client.query("ROLLBACK");
        const error = (await Effect.runPromise(
          Effect.flip(replay(`${setup}BEGIN;\n${sql}`)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          [name === "nothing" ? "UndeclaredTable" : "WrongObjectKind"],
        );
        assert.equal(refusal.code, name === "nothing" ? "42P01" : "42809");
        if (name !== "nothing") {
          assert.deepEqual(messageOf(error), [refusal.message]);
        }
      }),
    );
  }
};
