// Publications in the driver (ADR 0073 Decisions 2.1 and 11, PGC-08-6): `inspectDatabase` reads
// `pg_publication`, `pg_publication_rel` and `pg_publication_namespace` as replay records them, the
// fingerprint covers them, a migration creates, changes and drops them in its transaction (the
// script allowlist takes `CREATE`, `ALTER` and `DROP PUBLICATION`), and `extract` writes them back
// after their tables. The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, diffStructures } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { setUpTransaction } from "../src/connection.ts";
import { applyMigrations, extract, inspectDatabase } from "../src/index.ts";
import { listUserNamespaces } from "../src/inspect.ts";
import { applyExtracted } from "./first-migration.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const inspectedModel = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const read = await inspectDatabase(client, scope).pipe(Effect.runPromise);
  await client.query("COMMIT");
  return read;
};

const replayedModel = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const source = (id: number, ...statements: readonly string[]): MigrationSource =>
  migrationSource({
    down: { reason: "Fixture has no rollback SQL." },
    id,
    up: ["BEGIN", ...statements, "COMMIT"].map((statement) => `${statement};\n`).join(""),
  });

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(
          new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
        )
      : Effect.void,
  );

const tables = [
  "CREATE SCHEMA app",
  "CREATE TABLE app.u (id integer PRIMARY KEY)",
  "CREATE TABLE t (id integer PRIMARY KEY, name text, active boolean)",
  "CREATE TABLE w (id integer PRIMARY KEY)",
];
const all = [
  ...tables,
  "CREATE PUBLICATION p_all FOR ALL TABLES WITH (publish = 'insert, update')",
  "CREATE PUBLICATION p_tables FOR TABLE t (name, id) WHERE (active AND name <> 'x'), w",
  "CREATE PUBLICATION p_schema FOR TABLES IN SCHEMA app WITH (publish_via_partition_root = true)",
  "CREATE PUBLICATION p_empty",
  "COMMENT ON PUBLICATION p_empty IS 'nothing yet'",
];

native("inspect reads like replay: parameters, members, schemas and comments", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const read = await inspectedModel(client);
    const replayed = await Effect.runPromise(
      canonicalDatabaseSchema(await replayedModel(all.join(";\n"))),
    );
    assert.deepEqual(
      (read.publications ?? []).map((item) => item.name),
      ["p_all", "p_empty", "p_schema", "p_tables"],
    );
    assert.deepEqual(
      await Effect.runPromise(canonicalDatabaseSchema(read)).then((model) => model.publications),
      replayed.publications,
    );
    const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
    assert.deepEqual(diff.changes, []);
  }),
);

native("a database without publications has none in its model", () =>
  server.withDatabase(async (client) => {
    assert.equal((await inspectedModel(client)).publications, undefined);
  }),
);

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("the fingerprint covers parameters, members, filters, schemas and the owner", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const first = await fingerprintOf(client);
    assert.deepEqual(
      first.publications.map((row) => row["name"]),
      ["p_all", "p_empty", "p_schema", "p_tables"],
    );
    await client.query("ALTER PUBLICATION p_all SET (publish = 'insert')");
    await client.query("ALTER PUBLICATION p_tables SET TABLE t (id, name) WHERE (active), w");
    await client.query("ALTER PUBLICATION p_schema ADD TABLES IN SCHEMA public");
    await client.query("ALTER PUBLICATION p_empty OWNER TO pg_read_all_data");
    const second = (await fingerprintOf(client)).publications;
    for (const name of ["p_all", "p_tables", "p_schema", "p_empty"]) {
      const find = (rows: readonly Record<string, unknown>[]) =>
        rows.find((row) => row["name"] === name);
      assert.notDeepEqual(find(second), find(first.publications), name);
    }
  }),
);

native("apply creates, alters and drops publications and compares the catalog rows", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const rows = async () =>
      (
        await client.query(
          `SELECT p.pubname AS name, p.puballtables AS "all", p.pubviaroot AS "viaRoot",
             (SELECT string_agg(c.relname, ',' ORDER BY c.relname) FROM pg_publication_rel r
               JOIN pg_class c ON c.oid = r.prrelid WHERE r.prpubid = p.oid) AS tables
           FROM pg_publication p ORDER BY 1`,
        )
      ).rows;
    const first = [
      ...tables,
      "CREATE PUBLICATION p1 FOR TABLE t (id, name) WITH (publish_via_partition_root = true)",
      "CREATE PUBLICATION p2 FOR TABLES IN SCHEMA app",
    ];
    await Effect.runPromise(
      applyMigrations(url, [source(1, ...first)], await replayedModel(first.join(";\n")), verify),
    );
    assert.deepEqual(await rows(), [
      { all: false, name: "p1", tables: "t", viaRoot: true },
      { all: false, name: "p2", tables: null, viaRoot: false },
    ]);
    const change = [
      "ALTER PUBLICATION p1 DROP TABLE t",
      "ALTER PUBLICATION p1 ADD TABLE w",
      "ALTER PUBLICATION p1 SET (publish_via_partition_root = false)",
      "DROP PUBLICATION p2",
      "CREATE PUBLICATION p3 FOR ALL TABLES",
    ];
    const second = [
      ...tables,
      "CREATE PUBLICATION p1 FOR TABLE w",
      "CREATE PUBLICATION p3 FOR ALL TABLES",
    ];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...change)],
        await replayedModel(second.join(";\n")),
        verify,
      ),
    );
    assert.deepEqual(await rows(), [
      { all: false, name: "p1", tables: "w", viaRoot: false },
      { all: true, name: "p3", tables: null, viaRoot: false },
    ]);
  }),
);

native("extract writes publications after their tables and applies on an empty database", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public", "app"] }));
    assert.deepEqual(result.omitted, []);
    const written = result.parts.map((part) => part.sql).join("\n");
    const at = (text: string) => written.indexOf(text);
    assert.ok(at("CREATE TABLE public.t") < at("CREATE PUBLICATION p_tables"));
    assert.ok(at("CREATE TABLE public.w") < at("CREATE PUBLICATION p_tables"));
    assert.match(written, /WHERE \(/);
    await server.withDatabase(async (empty) => {
      await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
      const { rows } = await empty.query(
        `SELECT p.pubname AS name, obj_description(p.oid, 'pg_publication') AS comment,
           (SELECT count(*)::int FROM pg_publication_rel r WHERE r.prpubid = p.oid) AS members,
           (SELECT count(*)::int FROM pg_publication_namespace s WHERE s.pnpubid = p.oid) AS schemas
         FROM pg_publication p ORDER BY 1`,
      );
      assert.deepEqual(rows, [
        { comment: null, members: 0, name: "p_all", schemas: 0 },
        { comment: "nothing yet", members: 0, name: "p_empty", schemas: 0 },
        { comment: null, members: 0, name: "p_schema", schemas: 1 },
        { comment: null, members: 2, name: "p_tables", schemas: 0 },
      ]);
    });
  }),
);
