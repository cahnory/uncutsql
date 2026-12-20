// Foreign tables on PostgreSQL 18.7 (ADR 0073 Decisions 9.1, 9.2 and 10, PGC-07-1): `CREATE | DROP
// FOREIGN TABLE`, the refusals of keys, indexes and cross-kind drops, the drops of servers and
// wrappers that meet them, each with the engine's SQLSTATE and message; and the rows of
// `pg_foreign_table` and `attfdwoptions` against the model. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { schema, toDatabaseSchema } from "../../src/index.ts";
import { serverOf } from "../../src/model/foreign-tables.ts";
import { trivia } from "../../src/tokens.ts";
import type { Native } from "./expand-contract.ts";
import { diagnosticsOf, outcome } from "./function-languages.ts";
import type { NativeServer } from "./server.ts";

interface Case {
  /** Statements run before `sql`, on the engine and in the model. */
  readonly before?: string;
  /** Our diagnostic code, when we refuse. */
  readonly code?: string;
  /** What our message holds, when it is not the engine's. */
  readonly ours?: string;
  /** The engine's SQLSTATE and message (with its detail), when it refuses. */
  readonly refused?: readonly [string, string];
  readonly sql: string;
}

const schemaDocument = document(schema, trivia);

const base = "CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w";
const withTable = `${base}; CREATE FOREIGN TABLE ft (a int) SERVER s`;
const rich = `${base}; CREATE FOREIGN TABLE ft (a int OPTIONS (o '1'), b text) SERVER s OPTIONS (w '1')`;
const partitioned = `${base}; CREATE TABLE p (a int, b text) PARTITION BY LIST (a)`;
const hint = "Use DROP FOREIGN TABLE to remove a foreign table.";
const notSupported = "foreign tables";

const cases: readonly Case[] = [
  { before: base, sql: "CREATE FOREIGN TABLE ft (a int) SERVER s" },
  { before: base, sql: "CREATE FOREIGN TABLE ft () SERVER s OPTIONS (a '1', b '2')" },
  {
    before: base,
    sql: `CREATE FOREIGN TABLE ft (a int OPTIONS (c 'x') NOT NULL, t text COLLATE "C" DEFAULT 'x', CONSTRAINT k CHECK (a > 0) NOT ENFORCED, NOT NULL t) SERVER s`,
  },
  {
    before: `${base}; CREATE TABLE src (a int PRIMARY KEY, b int UNIQUE)`,
    // The indexes of a LIKE are left out.
    sql: "CREATE FOREIGN TABLE ft (LIKE src INCLUDING ALL) SERVER s",
  },
  {
    before: `${base}; CREATE TABLE t (a int)`,
    sql: "CREATE FOREIGN TABLE ft (b int) INHERITS (t) SERVER s",
  },
  {
    before: partitioned,
    sql: "CREATE FOREIGN TABLE fp PARTITION OF p (b NOT NULL) FOR VALUES IN (1) SERVER s OPTIONS (o '1')",
  },
  {
    before: `${partitioned}; CREATE INDEX ON p (a)`,
    sql: "CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s",
  },
  {
    before: `${partitioned}; CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s`,
    sql: "CREATE INDEX ON p (a)",
  },
  {
    before: withTable,
    code: "IgnoredIfNotExists",
    ours: "differs from the existing relation",
    sql: "CREATE FOREIGN TABLE IF NOT EXISTS ft (a int PRIMARY KEY) SERVER s",
  },
  // Keys and exclusion constraints.
  ...(
    [
      ["a int PRIMARY KEY", "primary key"],
      ["a int, PRIMARY KEY (a)", "primary key"],
      ["a int UNIQUE", "unique"],
      ["a int, UNIQUE (a)", "unique"],
      ["a int REFERENCES t", "foreign key"],
      ["a int, FOREIGN KEY (a) REFERENCES t", "foreign key"],
      ["a int, EXCLUDE (a WITH =)", "exclusion"],
    ] as const
  ).map(([columns, word]): Case => ({
    before: `${base}; CREATE TABLE t (a int PRIMARY KEY)`,
    code: "IncompatibleChange",
    refused: ["0A000", `${word} constraints are not supported on ${notSupported}`],
    sql: `CREATE FOREIGN TABLE ft (${columns}) SERVER s`,
  })),
  {
    before: base,
    code: "UndeclaredServer",
    refused: ["42704", 'server "nosuch" does not exist'],
    sql: "CREATE FOREIGN TABLE ft (a int) SERVER nosuch",
  },
  {
    before: withTable,
    code: "RelationNameCollision",
    ours: "declared twice",
    refused: ["42P07", 'relation "ft" already exists'],
    sql: "CREATE FOREIGN TABLE ft (a int) SERVER s",
  },
  {
    before: base,
    code: "IncompatibleChange",
    ours: 'option "x" provided more than once',
    refused: ["42710", 'option "x" provided more than once'],
    sql: "CREATE FOREIGN TABLE ft (a int) SERVER s OPTIONS (x '1', x '2')",
  },
  // Indexes.
  {
    before: withTable,
    code: "WrongObjectKind",
    refused: [
      "42809",
      'cannot create index on relation "ft". This operation is not supported for foreign tables.',
    ],
    sql: "CREATE INDEX ON ft (a)",
  },
  {
    before: withTable,
    code: "WrongObjectKind",
    refused: [
      "42809",
      'cannot create index on relation "ft". This operation is not supported for foreign tables.',
    ],
    sql: "CREATE UNIQUE INDEX ON ft (a)",
  },
  {
    before: `${partitioned}; CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s`,
    code: "WrongObjectKind",
    refused: [
      "42809",
      'cannot create unique index on partitioned table "p". Table "p" contains partitions that are foreign tables.',
    ],
    sql: "CREATE UNIQUE INDEX ON p (a)",
  },
  {
    before: `${partitioned}; CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s`,
    code: "WrongObjectKind",
    refused: [
      "42809",
      'cannot create unique index on partitioned table "p". Table "p" contains partitions that are foreign tables.',
    ],
    sql: "ALTER TABLE p ADD PRIMARY KEY (a)",
  },
  {
    before: `${partitioned}; CREATE UNIQUE INDEX ON p (a)`,
    code: "WrongObjectKind",
    refused: [
      "42809",
      'cannot create foreign partition of partitioned table "p". Table "p" contains indexes that are unique.',
    ],
    sql: "CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s",
  },
  {
    before: `${partitioned}; CREATE UNIQUE INDEX ON p (a); CREATE FOREIGN TABLE ft (a int, b text) SERVER s`,
    code: "WrongObjectKind",
    refused: [
      "42809",
      'cannot attach foreign table "ft" as partition of partitioned table "p". Partitioned table "p" contains unique indexes.',
    ],
    sql: "ALTER TABLE p ATTACH PARTITION ft FOR VALUES IN (1)",
  },
  {
    before: `${base}; CREATE TABLE p (a int PRIMARY KEY) PARTITION BY LIST (a); CREATE FOREIGN TABLE ft (a int NOT NULL) SERVER s`,
    code: "WrongObjectKind",
    refused: [
      "42809",
      'cannot attach foreign table "ft" as partition of partitioned table "p". Partitioned table "p" contains unique indexes.',
    ],
    sql: "ALTER TABLE p ATTACH PARTITION ft FOR VALUES IN (1)",
  },
  {
    before: `${base}; CREATE TABLE r (a int PRIMARY KEY); CREATE TABLE p (a int) PARTITION BY LIST (a); ALTER TABLE p ADD FOREIGN KEY (a) REFERENCES r (a); CREATE FOREIGN TABLE ft (a int) SERVER s`,
    code: "WrongObjectKind",
    refused: ["42809", "foreign key constraints are not supported on foreign tables"],
    sql: "ALTER TABLE p ATTACH PARTITION ft FOR VALUES IN (1)",
  },
  {
    before: `${partitioned}; CREATE FOREIGN TABLE ft (a int, b text) SERVER s`,
    sql: "ALTER TABLE p ATTACH PARTITION ft FOR VALUES IN (1)",
  },
  // DROP.
  { before: withTable, sql: "DROP FOREIGN TABLE ft" },
  { before: withTable, sql: "DROP FOREIGN TABLE IF EXISTS ft, nosuch" },
  {
    before: `${withTable}; CREATE FOREIGN TABLE g (a int) SERVER s`,
    sql: "DROP FOREIGN TABLE ft, g CASCADE",
  },
  {
    before: withTable,
    code: "UndeclaredTable",
    ours: "foreign table public.nosuch is not declared",
    refused: ["42704", 'foreign table "nosuch" does not exist'],
    sql: "DROP FOREIGN TABLE nosuch",
  },
  {
    before: withTable,
    code: "WrongObjectKind",
    ours: `"ft" is not a table. ${hint}`,
    refused: ["42809", '"ft" is not a table'],
    sql: "DROP TABLE ft",
  },
  {
    before: withTable,
    code: "WrongObjectKind",
    ours: `"ft" is not a table. ${hint}`,
    refused: ["42809", '"ft" is not a table'],
    sql: "DROP TABLE IF EXISTS ft",
  },
  {
    before: `${withTable}; CREATE VIEW v AS SELECT a FROM ft`,
    code: "WrongObjectKind",
    ours: `"ft" is not a view. ${hint}`,
    refused: ["42809", '"ft" is not a view'],
    sql: "DROP VIEW ft",
  },
  {
    before: `${base}; CREATE TABLE t (a int)`,
    code: "WrongObjectKind",
    ours: '"t" is not a foreign table. Use DROP TABLE to remove a table.',
    refused: ["42809", '"t" is not a foreign table'],
    sql: "DROP FOREIGN TABLE t",
  },
  {
    before: `${base}; CREATE TABLE t (a int)`,
    code: "WrongObjectKind",
    ours: '"t" is not a foreign table',
    refused: ["42809", '"t" is not a foreign table'],
    sql: "DROP FOREIGN TABLE IF EXISTS t",
  },
  {
    before: `${withTable}; CREATE VIEW v AS SELECT a FROM ft`,
    code: "DependentObject",
    ours: "view public.v depends on foreign table public.ft",
    refused: [
      "2BP01",
      "cannot drop foreign table ft because other objects depend on it. view v depends on foreign table ft",
    ],
    sql: "DROP FOREIGN TABLE ft",
  },
  {
    before: `${withTable}; CREATE VIEW v AS SELECT a FROM ft`,
    sql: "DROP FOREIGN TABLE ft CASCADE",
  },
  {
    before: `${withTable}; CREATE FOREIGN TABLE g () INHERITS (ft) SERVER s`,
    code: "DependentObject",
    ours: "foreign table public.g depends on foreign table public.ft",
    refused: [
      "2BP01",
      "cannot drop foreign table ft because other objects depend on it. foreign table g depends on foreign table ft",
    ],
    sql: "DROP FOREIGN TABLE ft",
  },
  // ALTER FOREIGN TABLE (PGC-07-2).
  {
    before: rich,
    sql: "ALTER FOREIGN TABLE ft ADD COLUMN c int OPTIONS (o 'x'), ADD COLUMN d text NOT NULL DEFAULT 'x'",
  },
  {
    before: rich,
    sql: "ALTER FOREIGN TABLE IF EXISTS ONLY ft ALTER COLUMN a TYPE bigint, ALTER COLUMN a SET DEFAULT 1, ALTER COLUMN a SET STATISTICS 100, ALTER COLUMN a SET (n_distinct = 10)",
  },
  {
    before: rich,
    sql: "ALTER FOREIGN TABLE ft * ADD CONSTRAINT k CHECK (a > 0) NOT VALID, VALIDATE CONSTRAINT k",
  },
  {
    before: `${rich}; ALTER FOREIGN TABLE ft ADD CONSTRAINT k CHECK (a > 0)`,
    sql: "ALTER FOREIGN TABLE ft DROP CONSTRAINT k, ADD COLUMN c int",
  },
  { before: rich, sql: "ALTER FOREIGN TABLE IF EXISTS nosuch ADD COLUMN c int" },
  { before: rich, sql: "ALTER FOREIGN TABLE ft OPTIONS (ADD x '1', ADD y '2', SET x '3', DROP y)" },
  {
    before: rich,
    sql: "ALTER FOREIGN TABLE ft ALTER COLUMN a OPTIONS (ADD x '1'), ALTER COLUMN a OPTIONS (SET x '2', ADD y '3'), OPTIONS (ADD z '1')",
  },
  { before: rich, sql: "ALTER FOREIGN TABLE ft ALTER COLUMN a OPTIONS (ADD x '1', DROP x)" },
  { before: rich, sql: "ALTER FOREIGN TABLE ft RENAME COLUMN a TO z" },
  { before: rich, sql: "ALTER FOREIGN TABLE ft RENAME TO g" },
  { before: `${rich}; CREATE SCHEMA s2`, sql: "ALTER FOREIGN TABLE ft SET SCHEMA s2" },
  {
    before: rich,
    sql: "ALTER TABLE ft OPTIONS (ADD x '1'), ALTER COLUMN a OPTIONS (ADD x '1'), ADD COLUMN c int",
  },
  {
    before: rich,
    code: "IncompatibleChange",
    refused: ["42710", 'option "x" provided more than once'],
    sql: "ALTER FOREIGN TABLE ft OPTIONS (ADD x '1'), OPTIONS (ADD x '2')",
  },
  {
    before: rich,
    code: "IncompatibleChange",
    refused: ["42704", 'option "x" not found'],
    sql: "ALTER FOREIGN TABLE ft OPTIONS (SET x '1')",
  },
  {
    before: rich,
    code: "IncompatibleChange",
    refused: ["42704", 'option "x" not found'],
    sql: "ALTER FOREIGN TABLE ft ALTER COLUMN a OPTIONS (DROP x)",
  },
  {
    before: rich,
    code: "IncompatibleChange",
    refused: ["42710", 'option "x" provided more than once'],
    sql: "ALTER FOREIGN TABLE ft ALTER COLUMN a OPTIONS (ADD x '1', ADD x '2')",
  },
  {
    before: rich,
    code: "UndeclaredColumn",
    ours: "does not declare column z",
    refused: ["42703", 'column "z" of relation "ft" does not exist'],
    sql: "ALTER FOREIGN TABLE ft ALTER COLUMN z OPTIONS (ADD x '1')",
  },
  ...(
    [
      ["ADD PRIMARY KEY (a)", "primary key"],
      ["ADD UNIQUE (a)", "unique"],
      ["ADD FOREIGN KEY (a) REFERENCES t", "foreign key"],
      ["ADD EXCLUDE (a WITH =)", "exclusion"],
      ["ADD COLUMN c int UNIQUE", "unique"],
      ["ADD CONSTRAINT k UNIQUE USING INDEX nosuch", "unique"],
    ] as const
  ).flatMap(([action, word]) =>
    ["ALTER FOREIGN TABLE", "ALTER TABLE"].map((head): Case => ({
      before: `${rich}; CREATE TABLE t (a int PRIMARY KEY)`,
      code: "IncompatibleChange",
      refused: ["0A000", `${word} constraints are not supported on ${notSupported}`],
      sql: `${head} ft ${action}`,
    })),
  ),
  {
    before: rich,
    code: "WrongObjectKind",
    refused: ["42809", '"ft" is not a table'],
    sql: "ALTER FOREIGN TABLE ft ALTER COLUMN a TYPE bigint USING a::bigint",
  },
  ...(
    [
      ["SET TABLESPACE pg_default", "SET TABLESPACE"],
      ["SET (fillfactor = 10)", "SET"],
      ["RESET (fillfactor)", "RESET"],
      ["SET LOGGED", "SET LOGGED"],
      ["SET UNLOGGED", "SET UNLOGGED"],
      ["CLUSTER ON i", "CLUSTER ON"],
      ["SET WITHOUT CLUSTER", "SET WITHOUT CLUSTER"],
      ["REPLICA IDENTITY FULL", "REPLICA IDENTITY"],
      ["ENABLE ROW LEVEL SECURITY", "ENABLE ROW SECURITY"],
      ["DISABLE ROW LEVEL SECURITY", "DISABLE ROW SECURITY"],
      ["FORCE ROW LEVEL SECURITY", "FORCE ROW SECURITY"],
      ["NO FORCE ROW LEVEL SECURITY", "NO FORCE ROW SECURITY"],
      ["SET ACCESS METHOD heap", "SET ACCESS METHOD"],
      ["ALTER COLUMN a SET COMPRESSION pglz", "ALTER COLUMN ... SET COMPRESSION"],
      ["ENABLE RULE r", "ENABLE RULE"],
      ["ENABLE ALWAYS RULE r", "ENABLE ALWAYS RULE"],
      ["ENABLE REPLICA RULE r", "ENABLE REPLICA RULE"],
      ["DISABLE RULE r", "DISABLE RULE"],
      ["ALTER CONSTRAINT k NOT ENFORCED", "ALTER CONSTRAINT"],
      ["OF ty", "OF"],
      ["NOT OF", "NOT OF"],
    ] as const
  ).flatMap(([action, word]) =>
    ["ALTER FOREIGN TABLE", "ALTER TABLE"].map((head): Case => ({
      before: rich,
      code: "WrongObjectKind",
      refused: [
        "42809",
        `ALTER action ${word} cannot be performed on relation "ft". This operation is not supported for foreign tables.`,
      ],
      sql: `${head} ft ${action}`,
    })),
  ),
  {
    before: rich,
    code: "WrongObjectKind",
    refused: [
      "42809",
      'ALTER action ATTACH PARTITION cannot be performed on relation "ft". This operation is not supported for foreign tables.',
    ],
    sql: "ALTER TABLE ft ATTACH PARTITION ft FOR VALUES IN (1)",
  },
  // Across kinds: ALTER FOREIGN TABLE on another relation, OPTIONS on a table.
  ...["t", "v", "sq"].map((name): Case => ({
    before: `${rich}; CREATE TABLE t (a int); CREATE VIEW v AS SELECT 1 AS a; CREATE SEQUENCE sq`,
    code: "WrongObjectKind",
    refused: ["42809", `"${name}" is not a foreign table`],
    sql: `ALTER FOREIGN TABLE IF EXISTS ${name} ADD COLUMN c int`,
  })),
  {
    before: `${rich}; CREATE TABLE t (a int)`,
    code: "WrongObjectKind",
    refused: ["42809", '"t" is not a foreign table'],
    sql: "ALTER FOREIGN TABLE t RENAME TO t2",
  },
  {
    before: `${rich}; CREATE TABLE t (a int)`,
    code: "WrongObjectKind",
    refused: [
      "42809",
      'ALTER action OPTIONS cannot be performed on relation "t". This operation is not supported for tables.',
    ],
    sql: "ALTER TABLE t OPTIONS (ADD x '1')",
  },
  {
    before: `${rich}; CREATE TABLE t (a int)`,
    code: "WrongObjectKind",
    refused: [
      "42809",
      'ALTER action ALTER COLUMN ... OPTIONS cannot be performed on relation "t". This operation is not supported for tables.',
    ],
    sql: "ALTER TABLE t ALTER COLUMN a OPTIONS (ADD x '1')",
  },
  {
    before: `${partitioned}`,
    code: "WrongObjectKind",
    refused: [
      "42809",
      'ALTER action OPTIONS cannot be performed on relation "p". This operation is not supported for partitioned tables.',
    ],
    sql: "ALTER TABLE p OPTIONS (ADD x '1')",
  },
  // Servers and wrappers.
  {
    before: withTable,
    code: "DependentObject",
    ours: "foreign table ft depends on server s",
    refused: [
      "2BP01",
      "cannot drop server s because other objects depend on it. foreign table ft depends on server s",
    ],
    sql: "DROP SERVER s",
  },
  { before: withTable, sql: "DROP SERVER s CASCADE" },
  {
    before: withTable,
    code: "DependentObject",
    ours: "server s depends on foreign-data wrapper w",
    refused: [
      "2BP01",
      "cannot drop foreign-data wrapper w because other objects depend on it. server s depends on foreign-data wrapper w\nforeign table ft depends on server s",
    ],
    sql: "DROP FOREIGN DATA WRAPPER w",
  },
  { before: withTable, sql: "DROP FOREIGN DATA WRAPPER w CASCADE" },
  {
    before: withTable,
    code: "DependentObject",
    ours: "foreign table ft depends on server s2",
    refused: [
      "2BP01",
      "cannot drop server s2 because other objects depend on it. foreign table ft depends on server s2",
    ],
    sql: "ALTER SERVER s RENAME TO s2; DROP SERVER s2",
  },
];

/** The foreign tables of the engine's catalog, in the form the model gives. */
const catalogRows = async (client: import("pg").Client): Promise<readonly string[]> => {
  const tables = await client.query(
    `SELECT c.relname AS name, s.srvname AS server, t.ftoptions AS options
       FROM pg_foreign_table t
       JOIN pg_class c ON c.oid = t.ftrelid
       JOIN pg_foreign_server s ON s.oid = t.ftserver
       ORDER BY c.relname`,
  );
  const columns = await client.query(
    `SELECT c.relname AS table, a.attname AS name, a.attfdwoptions AS options
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
       WHERE c.relkind = 'f' AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY c.relname, a.attnum`,
  );
  return tables.rows.map((row) =>
    JSON.stringify({
      columns: columns.rows
        .filter((column) => column.table === row.name)
        .map((column) => ({ name: column.name, options: column.options ?? [] })),
      name: row.name,
      options: row.options ?? [],
      server: row.server,
    }),
  );
};

/** The same rows from the model of `sql`. */
const modelRows = (sql: string): readonly string[] => {
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(Effect.runSync(schemaDocument.decode(sql)))),
  );
  assert.ok(Result.isSuccess(result), `model accepts ${sql}`);
  const model: DatabaseSchema = result.success;
  const text = (items: unknown) =>
    ((items ?? []) as readonly { name: string; value: string }[]).map(
      (option) => `${option.name}=${option.value}`,
    );
  return model.tables
    .filter((table) => table.options?.["postgresql:server"] !== undefined)
    .toSorted((left, right) => (left.name < right.name ? -1 : 1))
    .map((table) =>
      JSON.stringify({
        columns: table.columns.map((column) => ({
          name: column.name,
          options: text(
            column.constraints.find((item) => item.kind === "FdwOptions")?.properties["options"],
          ),
        })),
        name: table.name,
        options: text(table.options?.["postgresql:options"]),
        server: serverOf(table),
      }),
    );
};

export const foreignTableTests = (native: Native, server: NativeServer): void => {
  native("foreign tables: acceptance and messages match the engine", async () => {
    const failures: string[] = [];
    for (const item of cases) {
      try {
        const before = item.before === undefined ? "" : `${item.before};`;
        await server.withDatabase(async (client) => {
          if (before !== "") {
            await client.query(before);
          }
          const engine = await outcome(client, item.sql);
          const ours = diagnosticsOf(`${before}${item.sql}`);
          if (item.refused === undefined) {
            assert.equal(engine, undefined, `engine accepts ${item.sql}`);
            const [first] = ours.refusals;
            if (item.code === "IgnoredIfNotExists") {
              assert.equal(first?.[0], item.code, item.sql);
              assert.ok(first![1]!.includes(item.ours!), `${item.sql}: ${first![1]}`);
            } else {
              assert.deepEqual(ours.refusals, [], `model accepts ${item.sql}`);
            }
            return;
          }
          assert.deepEqual(
            engine && [engine.code, engine.text],
            item.refused,
            `engine refuses ${item.sql}`,
          );
          const [first] = ours.refusals;
          assert.ok(first !== undefined, `model refuses ${item.sql}`);
          assert.equal(first[0], item.code, item.sql);
          assert.ok(first[1]!.includes(item.ours ?? item.refused[1]), `${item.sql}: ${first[1]}`);
        });
      } catch (error) {
        failures.push(
          String((error as Error).message)
            .split("\n")
            .slice(0, 6)
            .join(" | "),
        );
      }
    }
    assert.deepEqual(failures, []);
  });

  native("foreign tables: the model holds pg_foreign_table and attfdwoptions rows", async () => {
    for (const sql of [
      `${base}; CREATE FOREIGN TABLE ft (a int) SERVER s`,
      `${base}; CREATE FOREIGN TABLE ft (a int OPTIONS (z '1', c 'x') NOT NULL, b text OPTIONS (o 'it''s')) SERVER s OPTIONS (o '1', a '2')`,
      `${base}; CREATE TABLE t (a int); CREATE FOREIGN TABLE ft (b int) INHERITS (t) SERVER s`,
      `${partitioned}; CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES IN (1) SERVER s OPTIONS (o '1'); CREATE FOREIGN TABLE fq PARTITION OF p DEFAULT SERVER s`,
      `${base}; CREATE SERVER s2 FOREIGN DATA WRAPPER w; CREATE FOREIGN TABLE ft (a int) SERVER s; ALTER SERVER s RENAME TO s3; CREATE FOREIGN TABLE g (a int) SERVER s2`,
      `${withTable}; CREATE FOREIGN TABLE g (a int) SERVER s; DROP FOREIGN TABLE g`,
      `${withTable}; DROP SERVER s CASCADE; CREATE SERVER s FOREIGN DATA WRAPPER w; CREATE FOREIGN TABLE ft (b int) SERVER s`,
      `${rich}; ALTER FOREIGN TABLE ft OPTIONS (ADD x '1', ADD y '2', SET x '3', DROP y), ALTER COLUMN a OPTIONS (SET o 'x', ADD p 'y'), ADD COLUMN c int OPTIONS (q '1')`,
      `${rich}; ALTER FOREIGN TABLE ft ALTER COLUMN a OPTIONS (DROP o); ALTER FOREIGN TABLE ft ALTER COLUMN b OPTIONS (ADD o 'x'); ALTER FOREIGN TABLE ft OPTIONS (ADD z '1'), OPTIONS (DROP z, DROP w)`,
      `${rich}; ALTER FOREIGN TABLE ft ALTER COLUMN a OPTIONS (ADD p 'y'); ALTER FOREIGN TABLE ft RENAME COLUMN a TO z; ALTER FOREIGN TABLE ft RENAME TO g; ALTER FOREIGN TABLE g DROP COLUMN b`,
      `${rich}; ALTER TABLE ft OPTIONS (ADD y '2'), ALTER COLUMN b OPTIONS (ADD o 'x')`,
    ]) {
      await server.withDatabase(async (client) => {
        await client.query(`${sql};`);
        assert.deepEqual(modelRows(sql), await catalogRows(client), sql);
      });
    }
  });
};
