// Indexes on materialized views (ADR 0061 Decision 5.2, PGO-05-2): the replay, written back by
// `fromDatabaseSchema`, gives PostgreSQL 18.7's catalog (`pg_class`, `pg_index`, `pg_indexes`,
// comments), and what PostgreSQL refuses is refused with its SQLSTATE. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DatabaseIndex, SchemaDiffError } from "@uncutsql/core";

import { messageOf, rejected } from "./alter-index.ts";
import { catalogSnapshot } from "./catalog.ts";
import { values } from "./expand-contract.ts";
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const setup = `CREATE TABLE t (a integer, b text, c integer);
CREATE VIEW p AS SELECT a FROM t;
CREATE MATERIALIZED VIEW v AS SELECT a, b, c FROM t;\n`;

/** Statements one at a time: `CONCURRENTLY` cannot run in a multi-statement query. */
export const statementsOf = (sql: string): readonly string[] =>
  sql
    .split(/;\s*\n|;\s+(?=[A-Z])/)
    .map((item) => item.trim().replace(/;$/, ""))
    .filter((item) => item !== "");

export const run = async (client: Client, sql: string): Promise<void> => {
  for (const statement of statementsOf(sql)) {
    await client.query(statement);
  }
};

/** Forms PostgreSQL accepts on a materialized view. */
const forms: readonly string[] = [
  "CREATE INDEX i ON v (a)",
  "CREATE UNIQUE INDEX i ON v (a)",
  "CREATE INDEX ON v (a); CREATE INDEX ON v (a); CREATE INDEX ON v (a, b)",
  "CREATE INDEX IF NOT EXISTS i ON v (a); CREATE INDEX IF NOT EXISTS i ON v (a)",
  "CREATE INDEX i ON v USING hash (b); CREATE INDEX j ON v USING brin (a)",
  'CREATE INDEX i ON v (a DESC NULLS LAST, (c + 1)); CREATE INDEX j ON v (lower(b) text_pattern_ops, b COLLATE "C")',
  "CREATE UNIQUE INDEX i ON v (a) INCLUDE (b) NULLS NOT DISTINCT WITH (fillfactor = 70) TABLESPACE pg_default WHERE a > 0",
  "CREATE INDEX CONCURRENTLY i ON v (a)",
  "CREATE INDEX i ON ONLY v (a)",
  "CREATE MATERIALIZED VIEW u AS SELECT a FROM t WITH NO DATA; CREATE UNIQUE INDEX i ON u (a)",
  "CREATE INDEX i ON v (a); ALTER INDEX i RENAME TO j",
  "CREATE INDEX i ON v (a); ALTER INDEX IF EXISTS i SET (fillfactor = 60); ALTER INDEX i SET TABLESPACE pg_default",
  "CREATE INDEX i ON v (a) WITH (fillfactor = 60); ALTER INDEX i RESET (fillfactor)",
  "CREATE INDEX i ON v ((a + c)); ALTER INDEX i ALTER COLUMN 1 SET STATISTICS 300",
  "CREATE EXTENSION pg_trgm; CREATE INDEX i ON v (a); ALTER INDEX i DEPENDS ON EXTENSION pg_trgm; ALTER INDEX i NO DEPENDS ON EXTENSION pg_trgm",
  "CREATE EXTENSION pg_trgm; CREATE INDEX i ON v (a); ALTER INDEX i DEPENDS ON EXTENSION pg_trgm; DROP EXTENSION pg_trgm",
  "CREATE INDEX i ON v (a); COMMENT ON INDEX i IS 'the index'",
  "CREATE INDEX i ON v (a); COMMENT ON INDEX i IS 'x'; COMMENT ON INDEX i IS NULL",
  "CREATE INDEX a ON v (a); CREATE INDEX b ON v (b); DROP INDEX a, b",
  "CREATE INDEX a ON v (a); DROP INDEX IF EXISTS a, nothing CASCADE; DROP INDEX IF EXISTS a",
  "CREATE INDEX i ON v (a); DROP INDEX CONCURRENTLY i",
  "CREATE INDEX i ON v (a); COMMENT ON INDEX i IS 'x'; DROP MATERIALIZED VIEW v; CREATE MATERIALIZED VIEW v AS SELECT a FROM t",
  "CREATE INDEX i ON v (a); DROP MATERIALIZED VIEW IF EXISTS v CASCADE",
  "CREATE INDEX i ON v (a); DROP TABLE t CASCADE",
  "CREATE INDEX i ON v (a); CREATE TABLE l (LIKE v INCLUDING INDEXES)",
  "CREATE INDEX i ON v (a); CREATE TABLE l (LIKE v)",
];

/** Setups PostgreSQL refuses, with the SQLSTATE it gives and the code replay reports. */
const refusals: readonly (readonly [sql: string, state: string, code: string])[] = [
  ["CREATE INDEX i ON v (a); CREATE INDEX i ON v (b)", "42P07", "RelationNameCollision"],
  ["CREATE INDEX i ON t (a); CREATE INDEX i ON v (b)", "42P07", "RelationNameCollision"],
  ["CREATE INDEX i ON v (a); CREATE INDEX i ON t (b)", "42P07", "RelationNameCollision"],
  ["CREATE INDEX t ON v (a)", "42P07", "RelationNameCollision"],
  ["CREATE INDEX p ON v (a)", "42P07", "RelationNameCollision"],
  ["CREATE INDEX v ON v (a)", "42P07", "RelationNameCollision"],
  ["CREATE SEQUENCE i; CREATE INDEX i ON v (a)", "42P07", "RelationNameCollision"],
  ["CREATE INDEX i ON v (a); CREATE SEQUENCE i", "42P07", "RelationNameCollision"],
  ["CREATE INDEX i ON v (a); CREATE TABLE i (x integer)", "42P07", "RelationNameCollision"],
  ["CREATE INDEX i ON v (a); CREATE VIEW i AS SELECT 1", "42P07", "RelationNameCollision"],
  [
    "CREATE INDEX i ON v (a); CREATE MATERIALIZED VIEW i AS SELECT 1",
    "42P07",
    "RelationNameCollision",
  ],
  ["CREATE INDEX i ON v (a); CREATE INDEX IF NOT EXISTS i ON v (b)", "00000", "IgnoredIfNotExists"],
  ["CREATE INDEX i ON v (nope)", "42703", "UndeclaredColumn"],
  ["CREATE INDEX i ON v (a) INCLUDE (nope)", "42703", "UndeclaredColumn"],
  ["CREATE INDEX i ON v (a) WHERE nope > 0", "42703", "UndeclaredColumn"],
  ["CREATE INDEX i ON v USING hash (a, b)", "0A000", "UnsupportedIndexMethodOption"],
  ["CREATE INDEX i ON v (a) WITH (nope = 1)", "22023", "IncompatibleChange"],
  ["CREATE INDEX i ON v (a); ALTER INDEX i RENAME TO t", "42P07", "RelationNameCollision"],
  ["CREATE INDEX i ON v (a); ALTER INDEX i RENAME TO v", "42P07", "RelationNameCollision"],
  ["CREATE INDEX i ON v (a); ALTER INDEX i RENAME TO p", "42P07", "RelationNameCollision"],
  [
    "CREATE INDEX i ON v (a); CREATE INDEX j ON v (b); ALTER INDEX i RENAME TO j",
    "42P07",
    "RelationNameCollision",
  ],
  [
    "CREATE INDEX i ON v (a); ALTER INDEX i ALTER 1 SET STATISTICS 5",
    "0A000",
    "IncompatibleChange",
  ],
  [
    "CREATE INDEX i ON v ((a + c)); ALTER INDEX i ALTER 2 SET STATISTICS 5",
    "42703",
    "IncompatibleChange",
  ],
  ["CREATE INDEX i ON v (a); ALTER INDEX i SET (nope = 1)", "22023", "IncompatibleChange"],
  ["CREATE INDEX i ON v (a); ALTER INDEX i SET (fillfactor = 5)", "22023", "IncompatibleChange"],
  ["CREATE INDEX i ON v (a); ALTER INDEX i RESET (fillfactor = 70)", "42601", "IncompatibleChange"],
  ["CREATE INDEX i ON v (a); ALTER INDEX i ATTACH PARTITION i", "42809", "WrongObjectKind"],
  [
    "CREATE INDEX i ON v (a); ALTER INDEX i DEPENDS ON EXTENSION nope",
    "42704",
    "UndeclaredExtension",
  ],
  ["ALTER INDEX nope SET (fillfactor = 70)", "42P01", "UndeclaredIndex"],
  ["DROP INDEX nope", "42704", "UndeclaredIndex"],
  ["DROP INDEX v", "42809", "WrongObjectKind"],
  ["CREATE INDEX i ON v (a); DROP TABLE v", "42809", "WrongObjectKind"],
  ["CREATE INDEX i ON v (a); DROP VIEW v", "42809", "WrongObjectKind"],
  ["CREATE INDEX i ON v (a); DROP MATERIALIZED VIEW i", "42809", "WrongObjectKind"],
  ["CREATE INDEX i ON v (a); COMMENT ON TABLE i IS 'x'", "42809", "InvalidCommentTarget"],
  ["CREATE INDEX i ON v (a); COMMENT ON INDEX v IS 'x'", "42809", "InvalidCommentTarget"],
  ["COMMENT ON INDEX nope IS 'x'", "42P01", "UndeclaredCommentTarget"],
];

/** The `ALTER INDEX` messages replay takes from PostgreSQL itself. */
const sameMessage = /^(ALTER INDEX|CREATE INDEX i ON v \(a\); ALTER INDEX)/;

/** Runs all but the last statement of `sql`, and returns the refusal of the last. */
export const refusedBy = async (client: Client, sql: string) => {
  const list = statementsOf(sql);
  await run(client, list.slice(0, -1).join(";\n"));
  return rejected(client, list.at(-1)!);
};

export const materializedViewIndexTests = (native: Native, server: NativeServer): void => {
  for (const sql of forms) {
    native(`${sql}: the catalog is the model's, replayed and written back`, () =>
      server.withDatabase(async (client) => {
        await run(client, setup + sql);
        const direct = await catalogSnapshot(client);
        const model = await Effect.runPromise(replay(`${setup}${sql}`));
        // The indexes of the views: the catalog's `pg_class` rows are the model's.
        const catalog = await values(
          client,
          `SELECT t.relname, t.relkind, i.relname, i.relkind, x.indisunique
           FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid
           WHERE t.relkind = 'm' ORDER BY 1, 3`,
        );
        const modelled = (model.views ?? []).flatMap((view) =>
          ((view.options?.["postgresql:indexes"] ?? []) as unknown as readonly DatabaseIndex[]).map(
            (index) => [view.name, "m", index.name, "i", index.unique],
          ),
        );
        assert.deepEqual(
          modelled.toSorted((left, right) =>
            `${left[0]}.${left[2]}` < `${right[0]}.${right[2]}` ? -1 : 1,
          ),
          catalog,
          sql,
        );
        // Comments are the model's.
        const comments = await values(
          client,
          `SELECT i.relname, obj_description(i.oid, 'pg_class') FROM pg_index x
           JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid
           WHERE t.relkind = 'm' AND obj_description(i.oid, 'pg_class') IS NOT NULL ORDER BY 1`,
        );
        assert.deepEqual(
          (model.views ?? [])
            .flatMap((view) =>
              (
                (view.options?.["postgresql:indexes"] ?? []) as unknown as readonly DatabaseIndex[]
              ).flatMap((index) =>
                index.comment === undefined ? [] : [[index.name, index.comment]],
              ),
            )
            .toSorted(),
          comments,
          sql,
        );
        // The model written back builds the same catalog.
        const written = await throughModel(`${setup}${sql}`);
        await server.withDatabase(async (other) => {
          await run(other, written);
          assert.deepEqual(await catalogSnapshot(other), direct, written);
        });
      }),
    );
  }

  /** The diagnostics replay reports for `sql` after the setup. */
  const replayed = async (sql: string) =>
    (await Effect.runPromise(Effect.flip(replay(`${setup}${sql}`)))) as SchemaDiffError;

  for (const [sql, state, code] of refusals) {
    native(`${sql}: refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        await run(client, setup);
        // PostgreSQL skips an IF NOT EXISTS of another definition; replay refuses to skip it.
        const refusal = state === "00000" ? undefined : await refusedBy(client, sql);
        if (refusal === undefined) {
          await run(client, sql);
        } else {
          assert.equal(refusal.code, state, sql);
        }
        const error = await replayed(sql);
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          [code],
          sql,
        );
        if (
          refusal !== undefined &&
          sameMessage.test(sql) &&
          code !== "UndeclaredIndex" &&
          code !== "UndeclaredExtension"
        ) {
          assert.deepEqual(messageOf(error), [refusal.message], sql);
        }
      }),
    );
  }

  native("DROP MATERIALIZED VIEW drops the indexes and their comments from pg_class", () =>
    server.withDatabase(async (client) => {
      await run(
        client,
        `${setup}CREATE INDEX i ON v (a); COMMENT ON INDEX i IS 'x'; DROP MATERIALIZED VIEW v`,
      );
      assert.deepEqual(
        await values(client, "SELECT relname FROM pg_class WHERE relname IN ('v', 'i')"),
        [],
      );
      assert.deepEqual(
        await values(client, "SELECT count(*) FROM pg_description WHERE description = 'x'"),
        [["0"]],
      );
    }),
  );
};
