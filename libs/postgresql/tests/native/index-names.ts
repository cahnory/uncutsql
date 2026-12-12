// Unnamed indexes and `NULLS [NOT] DISTINCT` (ADR 0056 Decisions 2 and 10.2, PGT-06): the names
// replay derives equal the names PostgreSQL gives in `pg_class`, and the model written back
// builds the same catalog. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { catalogSnapshot } from "./catalog.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const long = "c".repeat(40);
const longer = "d".repeat(40);

/** Setups with unnamed indexes and the index names PostgreSQL gives them, in creation order. */
const cases: readonly (readonly [sql: string, names: readonly string[]])[] = [
  ["CREATE TABLE t (a integer); CREATE INDEX ON t (a)", ["t_a_idx"]],
  ["CREATE TABLE t (a integer, b integer); CREATE UNIQUE INDEX ON t (b, a)", ["t_b_a_idx"]],
  ["CREATE TABLE t (a integer); CREATE INDEX CONCURRENTLY ON t (a)", ["t_a_idx"]],
  ["CREATE TABLE t (a integer); CREATE INDEX ON t USING hash (a)", ["t_a_idx"]],
  // Repeated column names count up, as ChooseIndexColumnNames does.
  ["CREATE TABLE t (a integer); CREATE INDEX ON t (a, a, a)", ["t_a_a1_a2_idx"]],
  [
    "CREATE TABLE t (a integer, b integer); CREATE INDEX ON t ((a + b), (a * b))",
    ["t_expr_expr1_idx"],
  ],
  ["CREATE TABLE t (a text); CREATE INDEX ON t (lower(a), upper(a), a)", ["t_lower_upper_a_idx"]],
  ["CREATE TABLE t (a text); CREATE INDEX ON t (lower(a), lower(a))", ["t_lower_lower1_idx"]],
  ["CREATE TABLE t (a integer); CREATE INDEX ON t (CAST(a AS bigint), (a + 1))", ["t_a_expr_idx"]],
  ["CREATE TABLE t (a integer, b integer); CREATE INDEX ON t (a) INCLUDE (b)", ["t_a_b_idx"]],
  ["CREATE TABLE t (a integer); CREATE INDEX ON t (a) INCLUDE (a)", ["t_a_a1_idx"]],
  ['CREATE TABLE t ("A b" integer); CREATE INDEX ON t ("A b")', ["t_A b_idx"]],
  ["CREATE TABLE t (a integer); CREATE INDEX ON t (a) WHERE a > 0", ["t_a_idx"]],
  ["CREATE TABLE s.t (a integer); CREATE INDEX ON s.t (a)", ["t_a_idx"]],
  [
    `CREATE TABLE t (${long} integer, ${longer} integer); CREATE INDEX ON t (${long}, ${longer})`,
    [`t_${`${long}_${longer}`.slice(0, 57)}_idx`],
  ],
  // A name in use, by any relation of the schema, takes the smallest free numeric suffix.
  [
    "CREATE TABLE t (a integer, b integer); CREATE INDEX t_a_idx ON t (b); CREATE INDEX ON t (a)",
    ["t_a_idx", "t_a_idx1"],
  ],
  [
    "CREATE TABLE t (a integer); CREATE INDEX ON t (a); CREATE INDEX ON t (a); CREATE INDEX ON t (a)",
    ["t_a_idx", "t_a_idx1", "t_a_idx2"],
  ],
  [
    "CREATE TABLE t (a integer, b integer); CREATE INDEX t_a_idx1 ON t (b); CREATE INDEX ON t (a); CREATE INDEX ON t (a)",
    ["t_a_idx1", "t_a_idx", "t_a_idx2"],
  ],
  [
    "CREATE TABLE t_a_idx (x integer); CREATE TABLE t (a integer); CREATE INDEX ON t (a)",
    ["t_a_idx1"],
  ],
  [
    "CREATE TABLE t (a integer); CREATE VIEW t_a_idx AS SELECT a FROM t; CREATE INDEX ON t (a)",
    ["t_a_idx1"],
  ],
  ["CREATE TABLE t (a integer); CREATE SEQUENCE t_a_idx; CREATE INDEX ON t (a)", ["t_a_idx1"]],
  [
    "CREATE TABLE t (a integer, b integer, CONSTRAINT t_a_idx UNIQUE (b)); CREATE INDEX ON t (a)",
    ["t_a_idx1"],
  ],
  [
    "CREATE TABLE t (a integer, b integer, CONSTRAINT t_a_idx PRIMARY KEY (b)); CREATE INDEX ON t (a)",
    ["t_a_idx1"],
  ],
  // Another table of the schema takes the name too; another schema does not.
  [
    "CREATE TABLE u (a integer); CREATE TABLE t (a integer); CREATE INDEX t_a_idx ON u (a); CREATE INDEX ON t (a)",
    ["t_a_idx", "t_a_idx1"],
  ],
  [
    "CREATE TABLE s.t (a integer); CREATE TABLE t (a integer); CREATE INDEX t_a_idx ON s.t (a); CREATE INDEX ON t (a)",
    ["t_a_idx", "t_a_idx"],
  ],
  // IF NOT EXISTS names the index; the second statement is skipped.
  [
    "CREATE TABLE t (a integer); CREATE INDEX IF NOT EXISTS i ON t (a); CREATE INDEX IF NOT EXISTS i ON t (a)",
    ["i"],
  ],
  // NULLS [NOT] DISTINCT.
  ["CREATE TABLE t (a integer); CREATE UNIQUE INDEX ON t (a) NULLS NOT DISTINCT", ["t_a_idx"]],
  ["CREATE TABLE t (a integer); CREATE UNIQUE INDEX ON t (a) NULLS DISTINCT", ["t_a_idx"]],
  ["CREATE TABLE t (a integer); CREATE INDEX ON t (a) NULLS NOT DISTINCT", ["t_a_idx"]],
  ["CREATE TABLE t (a integer); CREATE INDEX ON t (a) NULLS DISTINCT", ["t_a_idx"]],
  [
    "CREATE TABLE t (a integer, b integer); CREATE UNIQUE INDEX i ON t (a) INCLUDE (b) NULLS NOT DISTINCT WHERE a > 0",
    ["i"],
  ],
];

export const indexNamesTests = (native: Native, server: NativeServer): void => {
  for (const [sql, names] of cases) {
    native(`${sql}: replay derives the names of pg_class`, () =>
      server.withDatabase(async (client) => {
        await client.query("CREATE SCHEMA s");
        for (const statement of sql.split("; ")) {
          await client.query(statement);
        }
        const catalog = (
          await values(
            client,
            `SELECT n.nspname, i.relname FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
             JOIN pg_namespace n ON n.oid = i.relnamespace
             WHERE n.nspname IN ('public', 's')
               AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = x.indexrelid)
             ORDER BY 1, 2`,
          )
        ).map(([schema, name]) => `${schema as string}.${name as string}`);
        const model = await Effect.runPromise(replay(`CREATE SCHEMA s;\n${sql};`));
        const modelled = model.tables
          .flatMap((table) =>
            (table.indexes ?? []).map(
              (index) => `${table.identity.schema ?? "public"}.${index.name}`,
            ),
          )
          .sort();
        assert.deepEqual(modelled, [...catalog].sort(), sql);
        assert.deepEqual(
          catalog.map((item) => item.slice(item.indexOf(".") + 1)).sort(),
          [...names].sort(),
          sql,
        );
        // The model written back, with explicit names, builds the same catalog.
        const written = await throughModel(`CREATE SCHEMA s;\n${sql};`);
        await server.withDatabase(async (other) => {
          // One statement at a time: CONCURRENTLY cannot run in a multi-statement query.
          for (const statement of written.split(/;\s*\n/).filter((item) => item.trim() !== "")) {
            await other.query(statement);
          }
          assert.deepEqual(await catalogSnapshot(other), await catalogSnapshot(client), written);
        });
      }),
    );
  }
};

/** `indnullsnotdistinct` as PostgreSQL stores it, unique or not. */
const nullTreatments: readonly (readonly [sql: string, notDistinct: boolean])[] = [
  ["CREATE UNIQUE INDEX ON t (a) NULLS NOT DISTINCT", true],
  ["CREATE UNIQUE INDEX ON t (a) NULLS DISTINCT", false],
  ["CREATE INDEX ON t (a) NULLS NOT DISTINCT", true],
  ["CREATE INDEX ON t (a) NULLS DISTINCT", false],
  ["CREATE INDEX ON t (a)", false],
];

export const nullTreatmentTests = (native: Native, server: NativeServer): void => {
  for (const [sql, notDistinct] of nullTreatments) {
    native(`${sql}: indnullsnotdistinct is ${notDistinct}, as the model has it`, () =>
      server.withDatabase(async (client) => {
        await client.query("CREATE TABLE t (a integer)");
        await client.query(sql);
        assert.deepEqual(
          await values(
            client,
            "SELECT indnullsnotdistinct FROM pg_index x JOIN pg_class c ON c.oid = x.indrelid WHERE c.relname = 't'",
          ),
          [[notDistinct]],
        );
        const model = await Effect.runPromise(replay(`CREATE TABLE t (a integer);\n${sql};`));
        assert.deepEqual(
          model.tables[0]!.indexes!.map((index) => index.options?.["postgresql:nullsNotDistinct"]),
          [notDistinct ? true : undefined],
        );
      }),
    );
  }
};
