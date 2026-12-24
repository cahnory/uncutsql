// Tablespaces in the driver (ADR 0074 planner decision J9, PGP-08): `inspectDatabase` reads the
// tablespace of tables, partitions, indexes and materialized views as replay records it, the
// fingerprint reports a move made by hand, and `extract` declares the tablespace. The environment
// variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import {
  diffDatabases,
  diffStructures,
  planDatabaseMigration,
  planDownMigration,
} from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import {
  canonicalDatabaseSchema,
  dialect,
  encodeMigration,
  lowerMigration,
} from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { setUpTransaction } from "../src/connection.ts";
import { applyMigrations, extract, inspectDatabase } from "../src/index.ts";
import { wholeScope } from "./whole-scope.ts";

const server = nativeServer();

/** In place: the server keeps the files in its data directory, so no path is needed. */
const space = `uncutsql_space_${process.pid}`;

/** Runs `body` on an empty database of a server that has the tablespace. */
const native = (name: string, body: (client: pg.Client) => Promise<void>): void => {
  test(name, { skip: server.skip }, async (context) => {
    await server.withDatabase(async (admin) => {
      try {
        await admin.query("SET allow_in_place_tablespaces = on");
        await admin.query(`CREATE TABLESPACE ${space} LOCATION ''`);
      } catch (error) {
        context.skip(`the server refuses an in-place tablespace: ${String(error)}`);
        return;
      }
      try {
        // Its database is dropped before the tablespace.
        await server.withDatabase(body);
      } finally {
        await admin.query(`DROP TABLESPACE ${space}`);
      }
    });
  });
};

const inspected = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const read = await Effect.runPromise(inspectDatabase(client, await wholeScope(client)));
  await client.query("COMMIT");
  return read;
};

const modelOf = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const declaration = `DECLARE EXTERNAL TABLESPACE ${space}`;

const replayed = async (statements: readonly string[]) =>
  Effect.runPromise(canonicalDatabaseSchema(await modelOf(statements.join(";\n"))));

const run = async (client: pg.Client, statements: readonly string[]) => {
  for (const statement of statements) {
    await client.query(statement);
  }
};

const assertSame = async (actual: DatabaseSchema, expected: DatabaseSchema) =>
  assert.deepEqual(
    (await Effect.runPromise(diffStructures(dialect, actual, expected))).changes,
    [],
  );

const urlOf = async (client: pg.Client) => (await server.cluster()).url(client.database!);

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(
          new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
        )
      : Effect.void,
  );

/** The generated files between the successive `schemas`, and the models of each. */
const chain = async (schemas: readonly string[]) => {
  const models = await Promise.all(
    ["", ...schemas].map((sql) => modelOf([declaration, sql].join(";\n"))),
  );
  const encode = (
    migration: Parameters<typeof lowerMigration>[0],
    before: DatabaseSchema,
    after: DatabaseSchema,
  ) => Effect.runPromise(Effect.flatMap(lowerMigration(migration, before, after), encodeMigration));
  const files: MigrationSource[] = [];
  for (const [index, after] of models.slice(1).entries()) {
    const before = models[index]!;
    const up = planDatabaseMigration(await Effect.runPromise(diffDatabases(before, after)));
    const down = planDownMigration(up);
    assert.ok(typeof down !== "string", String(down));
    files.push(
      migrationSource({
        down: await encode(down, after, before),
        id: index + 1,
        up: await encode(up, before, after),
      }),
    );
  }
  return { files, models: models.slice(1) };
};

const placed = [
  `CREATE TABLE a (id integer, n integer,
    CONSTRAINT a_pkey PRIMARY KEY (id) USING INDEX TABLESPACE ${space}) TABLESPACE ${space}`,
  `CREATE INDEX a_n ON a (n) TABLESPACE ${space}`,
  "CREATE INDEX a_default ON a (n) TABLESPACE pg_default",
  "CREATE TABLE copy (LIKE a INCLUDING INDEXES) TABLESPACE pg_default",
  `CREATE MATERIALIZED VIEW m TABLESPACE ${space} AS SELECT 1 AS one`,
  `CREATE INDEX m_one ON m (one) TABLESPACE ${space}`,
  `CREATE TABLE p (id integer, n integer) PARTITION BY RANGE (id) TABLESPACE ${space}`,
  `CREATE INDEX p_n ON p (n) TABLESPACE ${space}`,
  // A partition takes the tablespace of its parent, and its index that of the parent's index.
  "CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10)",
  "CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (10) TO (20) TABLESPACE pg_default",
  "CREATE TABLE p3 PARTITION OF p FOR VALUES FROM (20) TO (30) PARTITION BY RANGE (id)",
  "CREATE TABLE p31 PARTITION OF p3 FOR VALUES FROM (20) TO (25)",
  "CREATE TABLE p4 (id integer, n integer)",
  "ALTER TABLE p ATTACH PARTITION p4 FOR VALUES FROM (30) TO (40)",
  `ALTER TABLE p ADD CONSTRAINT p_key UNIQUE (id) USING INDEX TABLESPACE ${space}`,
];

native("inspect equals replay for the tablespaces of tables and indexes", async (client) => {
  await run(client, placed);
  const read = await inspected(client);
  const expected = await replayed([declaration, ...placed]);
  await assertSame(read, expected);
  const tablespaceOf = (name: string) =>
    read.tables.find((table) => table.name === name)?.options["postgresql:tablespace"];
  assert.deepEqual(["a", "copy", "p", "p1", "p2", "p3", "p31", "p4"].map(tablespaceOf), [
    space,
    undefined,
    space,
    space,
    undefined,
    space,
    space,
    undefined,
  ]);
  const indexes = read.tables.find((table) => table.name === "p1")?.indexes;
  assert.ok(indexes?.some((index) => index.options?.["postgresql:tablespace"] === space));
});

const table = "CREATE TABLE a (id integer PRIMARY KEY, n integer); CREATE INDEX a_n ON a (n)";

native("apply moves objects to a tablespace, and a move by hand is drift", async (client) => {
  const parent = `CREATE TABLE p (id integer) PARTITION BY RANGE (id) TABLESPACE ${space}`;
  const moved = [
    table,
    `ALTER TABLE a SET TABLESPACE ${space}`,
    `ALTER INDEX a_n SET TABLESPACE ${space}`,
    parent,
  ].join(";\n");
  // The generated migration writes `pg_default` for this partition, which would take its parent's.
  const partitioned = `${moved};
    CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10) TABLESPACE pg_default`;
  const next = `${partitioned}; CREATE TABLE b (id integer)`;
  const { files, models } = await chain([table, moved, partitioned, next]);
  const url = await urlOf(client);
  await Effect.runPromise(applyMigrations(url, files.slice(0, 1), models[0]!, verify));
  await Effect.runPromise(applyMigrations(url, files.slice(0, 3), models[2]!, verify));
  await assertSame(
    await inspected(client),
    await Effect.runPromise(canonicalDatabaseSchema(models[2]!)),
  );
  const drift = async () =>
    (
      await Effect.runPromise(
        Effect.flip(applyMigrations(url, files, models[3]!, () => Effect.void)),
      )
    ).message;
  await client.query("ALTER TABLE a SET TABLESPACE pg_default");
  assert.match(await drift(), /changed table public\.a: tablespace none instead of /);
  await client.query(`ALTER TABLE a SET TABLESPACE ${space}`);
  await client.query("ALTER INDEX a_pkey SET TABLESPACE " + space);
  assert.match(await drift(), /changed index public\.a_pkey: tablespace /);
  await client.query("ALTER INDEX a_pkey SET TABLESPACE pg_default");
  await Effect.runPromise(applyMigrations(url, files, models[3]!, verify));
});

native("extract declares each tablespace once and reads back", async (client) => {
  // A table made by `LIKE` keeps the `NOT NULL` names of its source, which extract reports.
  await run(
    client,
    placed.filter((statement) => !statement.includes("LIKE")),
  );
  const result = await Effect.runPromise(
    extract(await urlOf(client), { managedSchemas: ["public"] }),
  );
  assert.deepEqual(result.omitted, []);
  const written = result.parts.map((part) => part.sql).join("\n");
  assert.equal(written.match(/DECLARE EXTERNAL TABLESPACE/g)?.length, 1);
  await assertSame(await inspected(client), await replayed([written]));
});

native("a database without tablespaces is unchanged", async (client) => {
  await run(client, table.split("; "));
  const read = await inspected(client);
  assert.doesNotMatch(JSON.stringify(read), /tablespace/i);
  const result = await Effect.runPromise(
    extract(await urlOf(client), { managedSchemas: ["public"] }),
  );
  assert.doesNotMatch(result.parts.map((part) => part.sql).join("\n"), /tablespace/i);
});
