// Partitioned tables (ADR 0056 Decisions 5.1, 5.7 and 5.9, PGT-08-2): the replay of CREATE TABLE …
// PARTITION BY and of what a partitioned table refuses, compared with PostgreSQL 18's catalog
// (`pg_partitioned_table`: strategy, key columns and expressions, collations, operator classes),
// written back by `fromDatabaseSchema` and applied to a second database, and each refusal with
// PostgreSQL's message. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { refusals } from "../fixtures/partitioned-cases.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const cols = "(a INTEGER, b TEXT, c INTEGER, d INTEGER)";

/** What the catalog shows for a key: its strategy, the column of each element and, when they matter, collations and classes. */
interface Key {
  readonly classes?: readonly string[];
  readonly collations?: readonly string[];
  readonly columns: readonly (string | null)[];
  readonly expressions?: string;
  readonly strategy: "h" | "l" | "r";
}

/** Each form of the key, with the row PostgreSQL's catalog shows for the table `t`. */
const forms: readonly (readonly [name: string, sql: string, key: Key])[] = [
  ["RANGE", `CREATE TABLE t ${cols} PARTITION BY RANGE (a)`, { columns: ["a"], strategy: "r" }],
  ["LIST", `CREATE TABLE t ${cols} PARTITION BY LIST (b)`, { columns: ["b"], strategy: "l" }],
  [
    "HASH of two columns",
    `CREATE TABLE t ${cols} PARTITION BY HASH (a, c)`,
    { classes: ["int4_ops", "int4_ops"], columns: ["a", "c"], strategy: "h" },
  ],
  [
    "an expression and a function call",
    `CREATE TABLE t ${cols} PARTITION BY RANGE ((a + 1), lower(b), (c))`,
    {
      columns: [null, null, "c"],
      expressions: "(a + 1), lower(b)",
      strategy: "r",
    },
  ],
  [
    "COLLATE",
    `CREATE TABLE t ${cols} PARTITION BY LIST (b COLLATE "C")`,
    { collations: ["C"], columns: ["b"], strategy: "l" },
  ],
  [
    "COLLATE that is the column's own",
    `CREATE TABLE t (a INTEGER, b TEXT COLLATE "C") PARTITION BY LIST (b COLLATE "C")`,
    { collations: ["C"], columns: ["b"], strategy: "l" },
  ],
  [
    "COLLATE default on a column of another collation",
    `CREATE TABLE t (a INTEGER, b TEXT COLLATE "C") PARTITION BY LIST (b COLLATE "default")`,
    { collations: ["default"], columns: ["b"], strategy: "l" },
  ],
  [
    "an operator class",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (b text_pattern_ops)`,
    { classes: ["text_pattern_ops"], columns: ["b"], strategy: "r" },
  ],
  [
    "a hash operator class",
    `CREATE TABLE t ${cols} PARTITION BY HASH (b text_pattern_ops)`,
    { classes: ["text_pattern_ops"], columns: ["b"], strategy: "h" },
  ],
  [
    "COLLATE and an operator class on an expression",
    `CREATE TABLE t ${cols} PARTITION BY RANGE ((lower(b)) COLLATE "C" text_pattern_ops)`,
    {
      classes: ["text_pattern_ops"],
      collations: ["C"],
      columns: [null],
      expressions: "lower(b)",
      strategy: "r",
    },
  ],
  [
    "a column twice",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a, a)`,
    { columns: ["a", "a"], strategy: "r" },
  ],
  [
    "the keys that name every key column",
    `CREATE TABLE t (a INTEGER, b INTEGER, PRIMARY KEY (a, b), UNIQUE (b, a), EXCLUDE (a WITH =, b WITH =)) PARTITION BY RANGE (a, b)`,
    { columns: ["a", "b"], strategy: "r" },
  ],
  [
    "a key with more than the key column",
    `CREATE TABLE t (a INTEGER, b INTEGER, c INTEGER PRIMARY KEY, UNIQUE (a, c)) PARTITION BY RANGE (c)`,
    { columns: ["c"], strategy: "r" },
  ],
  [
    "a unique constraint of the key's collation",
    `CREATE TABLE t (a TEXT COLLATE "C", UNIQUE (a)) PARTITION BY RANGE (a COLLATE "C")`,
    { collations: ["C"], columns: ["a"], strategy: "r" },
  ],
  [
    "a key that is a column in parentheses",
    `CREATE TABLE t ${cols} PARTITION BY RANGE ((a), (b))`,
    { columns: ["a", "b"], strategy: "r" },
  ],
  [
    "a temporary partitioned table",
    `CREATE TEMPORARY TABLE t ${cols} PARTITION BY LIST (a)`,
    { columns: ["a"], strategy: "l" },
  ],
  [
    "properties PostgreSQL accepts",
    `CREATE TABLE t ${cols} PARTITION BY LIST (a) WITH (toast.autovacuum_enabled = false); ALTER TABLE t REPLICA IDENTITY FULL; ALTER TABLE t ENABLE ROW LEVEL SECURITY; ALTER TABLE t SET TABLESPACE pg_default`,
    { columns: ["a"], strategy: "l" },
  ],
  [
    "ADD PRIMARY KEY with the key column and a renamed key column",
    `CREATE TABLE t ${cols} PARTITION BY RANGE (a, (c + 1)); ALTER TABLE t RENAME COLUMN a TO x; ALTER TABLE t RENAME COLUMN c TO y`,
    { columns: ["x", null], expressions: "(y + 1)", strategy: "r" },
  ],
];

type Client = Parameters<Parameters<NativeServer["withDatabase"]>[0]>[0];

/** The error PostgreSQL gives for `sql`. */
const refusedBy = async (client: Client, sql: string) =>
  (await client.query(sql).then(
    () => assert.fail(`${sql} was accepted`),
    (cause: unknown) => cause,
  )) as { code: string; message: string };

/** The SQL the model of `sql` writes back, applied to a second database, gives the catalog `direct`. */
const sameWhenWrittenBack = async (
  server: NativeServer,
  sql: string,
  direct: Awaited<ReturnType<typeof catalogSnapshot>>,
) => {
  const written = await throughModel(sql);
  await server.withDatabase(async (other) => {
    await other.query(written);
    assert.deepEqual(await catalogSnapshot(other), direct, `${sql}\n${written}`);
  });
};

export const partitionedTableTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, key] of forms) {
    native(`partitioned tables: ${name} replays as PostgreSQL's catalog and writes back`, () =>
      server.withDatabase(async (client) => {
        await client.query(sql);
        const direct = await catalogSnapshot(client);
        const row = (direct.partitioned as readonly Record<string, unknown>[])[0];
        // A temporary table is in pg_temp, which the snapshot leaves out.
        if (!sql.startsWith("CREATE TEMPORARY")) {
          assert.ok(row, sql);
          assert.equal(row["strategy"], key.strategy);
          assert.deepEqual(row["columns"], key.columns);
          assert.equal(row["expressions"], key.expressions ?? null);
          if (key.collations !== undefined) {
            assert.deepEqual(row["collations"], key.collations);
          }
          if (key.classes !== undefined) {
            assert.deepEqual(row["operatorClasses"], key.classes);
          }
          await sameWhenWrittenBack(server, sql, direct);
        } else {
          await Effect.runPromise(replay(sql));
        }
      }),
    );
  }

  // PostgreSQL stores no access method for a partitioned table that has none and `heap` for one that
  // names it; the model holds `heap` as absent (ADR 0056 Decision 2.1), so only acceptance is checked.
  native(
    "partitioned tables: USING and SET ACCESS METHOD are accepted, as PostgreSQL accepts them",
    () =>
      server.withDatabase(async (client) => {
        const sql = `CREATE TABLE t ${cols} PARTITION BY LIST (a) USING heap; ALTER TABLE t SET ACCESS METHOD heap; CREATE TABLE u ${cols} PARTITION BY LIST (a); ALTER TABLE u SET ACCESS METHOD heap`;
        await client.query(sql);
        await Effect.runPromise(replay(sql));
      }),
  );

  native(
    "partitioned tables: LIKE of a partitioned table copies as for a table, never the key",
    () =>
      server.withDatabase(async (client) => {
        const sql = `CREATE TABLE s (a INTEGER, b INTEGER, c TEXT DEFAULT 'x' CHECK (c <> ''), PRIMARY KEY (a, b), UNIQUE (b, a)) PARTITION BY RANGE (a, b); CREATE INDEX si ON s (c); CREATE TABLE t (LIKE s INCLUDING ALL)`;
        await client.query(sql);
        const direct = await catalogSnapshot(client);
        assert.deepEqual(
          (direct.partitioned as readonly Record<string, unknown>[]).map((row) => row["table"]),
          ["s"],
        );
        await sameWhenWrittenBack(server, sql, direct);
      }),
  );

  for (const [name, sql, expected] of refusals) {
    native(`partitioned tables: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        const [, code, message] = /^(\w+): .*?\bpublic\.t[^:]*: (.*)$/.exec(expected)!;
        const error = await refusedBy(client, sql);
        assert.equal(error.message, message, sql);
        const failure = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
        const last = failure.diagnostics.at(-1)!;
        assert.equal(last.code, code, sql);
        assert.ok(last.message.endsWith(`: ${error.message}`), `${sql}: ${last.message}`);
      }),
    );
  }
};
