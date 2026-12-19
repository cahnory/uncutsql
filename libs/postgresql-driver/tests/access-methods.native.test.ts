// User access methods in the driver (ADR 0073 Decision 2.1, PGC-02-8): `inspectDatabase` reads the
// `pg_am` rows that are neither built in nor extension members as replay records them, the
// fingerprint covers their kind and handler, a migration runs `CREATE ACCESS METHOD` and
// `DROP ACCESS METHOD` in its transaction, and `extract` writes them back. The environment
// variables of `native.test.ts` apply.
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

// A handler of the table kind that a schema declares: an alias of the built-in heap handler.
const handler = `CREATE FUNCTION am_handler(internal) RETURNS table_am_handler LANGUAGE internal AS 'heap_tableam_handler'`;

const cases: readonly (readonly [name: string, sql: string])[] = [
  [
    "an index method with a built-in handler",
    "CREATE ACCESS METHOD am_i TYPE INDEX HANDLER bthandler",
  ],
  [
    "a table method with a built-in handler",
    "CREATE ACCESS METHOD am_t TYPE TABLE HANDLER heap_tableam_handler",
  ],
  [
    "a table method with a declared handler and a table that uses it",
    `${handler}; CREATE ACCESS METHOD am_d TYPE TABLE HANDLER am_handler;
     CREATE TABLE t (a integer) USING am_d`,
  ],
];

for (const [name, sql] of cases) {
  native(`inspect reads like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await Effect.runPromise(canonicalDatabaseSchema(await replayedModel(sql)));
      assert.ok((read.accessMethods ?? []).length > 0);
      assert.deepEqual(read.accessMethods, replayed.accessMethods);
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
    }),
  );
}

native("built-in access methods are not user access methods", () =>
  server.withDatabase(async (client) => {
    const read = await inspectedModel(client);
    assert.equal(read.accessMethods, undefined);
    const { rows } = await client.query("SELECT amname FROM pg_am WHERE oid >= 16384");
    assert.deepEqual(rows, []);
  }),
);

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("the fingerprint covers the kind and handler of an access method", () =>
  server.withDatabase(async (client) => {
    await client.query(`${handler}; CREATE ACCESS METHOD am TYPE TABLE HANDLER am_handler`);
    const first = await fingerprintOf(client);
    assert.deepEqual(first.accessMethods, [
      { handler: "public.am_handler", kind: "t", name: "am" },
    ]);
    await client.query(
      "DROP ACCESS METHOD am; CREATE ACCESS METHOD am TYPE TABLE HANDLER heap_tableam_handler",
    );
    const second = await fingerprintOf(client);
    assert.deepEqual(second.accessMethods, [
      { handler: "pg_catalog.heap_tableam_handler", kind: "t", name: "am" },
    ]);
    await client.query(
      "DROP ACCESS METHOD am; CREATE ACCESS METHOD am TYPE INDEX HANDLER bthandler",
    );
    const third = await fingerprintOf(client);
    assert.deepEqual(third.accessMethods, [
      { handler: "pg_catalog.bthandler", kind: "i", name: "am" },
    ]);
  }),
);

native("apply runs CREATE and DROP ACCESS METHOD with history and verification", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const statements = [
      "CREATE ACCESS METHOD am_one TYPE TABLE HANDLER heap_tableam_handler",
      "CREATE ACCESS METHOD am_two TYPE INDEX HANDLER bthandler",
      "CREATE TABLE t (a integer) USING am_one",
      "DROP ACCESS METHOD am_two",
    ];
    const model = await replayedModel(statements.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
    const history = await client.query("SELECT id FROM public.__uncutsql_migrations");
    assert.deepEqual(history.rows, [{ id: 1 }]);
    const { rows } = await client.query("SELECT amname FROM pg_am WHERE oid >= 16384 ORDER BY 1");
    assert.deepEqual(rows, [{ amname: "am_one" }]);
    const read = await inspectedModel(client);
    assert.deepEqual(
      (read.accessMethods ?? []).map(({ name }) => name),
      ["am_one"],
    );
  }),
);

native("extract writes access methods after their handler and before their tables", () =>
  server.withDatabase(async (client) => {
    await client.query(`${handler}; CREATE ACCESS METHOD am_x TYPE TABLE HANDLER am_handler;
      CREATE TABLE t (a integer) USING am_x`);
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
    assert.deepEqual(result.omitted, []);
    const written = result.parts.map((part) => part.sql).join("\n");
    assert.match(written, /CREATE ACCESS METHOD am_x TYPE TABLE HANDLER public\.am_handler/);
    assert.ok(
      written.indexOf("FUNCTION public.am_handler") < written.indexOf("ACCESS METHOD am_x"),
    );
    assert.ok(written.indexOf("ACCESS METHOD am_x") < written.indexOf("TABLE public.t"));
    await server.withDatabase(async (empty) => {
      const target = (await server.cluster()).url(empty.database!);
      await applyExtracted(target, result.parts);
      const { rows } = await empty.query("SELECT amname FROM pg_am WHERE oid >= 16384");
      assert.deepEqual(rows, [{ amname: "am_x" }]);
    });
  }),
);

native("the fingerprint and the model carry the access method of a table, absent for heap", () =>
  server.withDatabase(async (client) => {
    await client.query(`${handler}; CREATE ACCESS METHOD am TYPE TABLE HANDLER am_handler;
      CREATE TABLE on_am (a integer) USING am; CREATE TABLE on_heap (a integer)`);
    const { relations } = await fingerprintOf(client);
    assert.deepEqual(
      relations.map(({ method, name }) => [name, method]),
      [
        ["on_am", "am"],
        ["on_heap", null],
      ],
    );
    const read = await inspectedModel(client);
    assert.deepEqual(
      read.tables.map(({ name, options }) => [name, options?.["postgresql:accessMethod"]]),
      [
        ["on_am", "am"],
        ["on_heap", undefined],
      ],
    );
  }),
);
