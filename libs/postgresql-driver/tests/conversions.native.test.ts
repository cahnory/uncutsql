// Conversions in the driver (ADR 0073 Decisions 2.1 and 5.4 to 5.6, PGC-02-9-c): `inspectDatabase`
// reads the `pg_conversion` rows of managed schemas that are not extension members as replay
// records them, the fingerprint covers them, a migration creates, changes and drops a conversion
// in its transaction, and `extract` writes them back after their function. The environment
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

// The engine runs the function at creation, so it is the library's own, under names of our own.
const fn = (name: string, symbol = "iso8859_1_to_utf8") =>
  `CREATE FUNCTION ${name}(integer, integer, cstring, internal, integer, boolean) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', '${symbol}'`;
const functions = `${fn("cf")}; ${fn("cf2", "utf8_to_iso8859_1")}`;
const create = `CREATE DEFAULT CONVERSION c1 FOR 'LATIN1' TO 'UTF8' FROM cf`;

const cases: readonly (readonly [name: string, sql: string])[] = [
  ["a default conversion", `${functions}; ${create}`],
  [
    "a conversion in a schema, by alias",
    `CREATE SCHEMA s; ${fn("s.cf")}; CREATE CONVERSION s.c2 FOR 'latin1' TO 'unicode' FROM s.cf`,
  ],
  [
    "two conversions for a pair, one default",
    `${functions}; ${create}; CREATE CONVERSION c2 FOR 'LATIN1' TO 'UTF8' FROM cf`,
  ],
];

for (const [name, sql] of cases) {
  native(`inspect reads like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await Effect.runPromise(canonicalDatabaseSchema(await replayedModel(sql)));
      assert.ok((read.conversions ?? []).length > 0);
      assert.deepEqual(read.conversions, replayed.conversions);
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
    }),
  );
}

native("a database without conversions has none in its model", () =>
  server.withDatabase(async (client) => {
    assert.equal((await inspectedModel(client)).conversions, undefined);
  }),
);

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("the fingerprint covers the encodings, the default flag, the function and the owner", () =>
  server.withDatabase(async (client) => {
    await client.query(`${functions}; ${create}`);
    const first = await fingerprintOf(client);
    assert.deepEqual(first.conversions, [
      {
        default: true,
        destination: "UTF8",
        function: "public.cf",
        name: "c1",
        role: null,
        schema: "public",
        source: "LATIN1",
      },
    ]);
    await client.query("ALTER CONVERSION c1 OWNER TO pg_read_all_data");
    assert.equal((await fingerprintOf(client)).conversions[0]?.["role"], "pg_read_all_data");
  }),
);

native("apply creates, changes and drops a conversion and compares the catalog rows", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const rows = async () =>
      (
        await client.query(
          `SELECT conname AS name, pg_encoding_to_char(conforencoding) AS source,
             pg_encoding_to_char(contoencoding) AS destination, condefault AS "default",
             conproc::regproc::text AS function
           FROM pg_conversion WHERE connamespace = 'public'::regnamespace ORDER BY 1`,
        )
      ).rows;
    const first = [functions, create];
    await Effect.runPromise(
      applyMigrations(url, [source(1, ...first)], await replayedModel(first.join(";\n")), verify),
    );
    assert.deepEqual(await rows(), [
      { default: true, destination: "UTF8", function: "cf", name: "c1", source: "LATIN1" },
    ]);
    const change = [
      "DROP CONVERSION c1",
      "CREATE CONVERSION c1 FOR 'UTF8' TO 'LATIN1' FROM cf2",
      "ALTER CONVERSION c1 OWNER TO pg_read_all_data",
    ];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...change)],
        await replayedModel([...first.slice(0, 1), change[1]!, change[2]!].join(";\n")),
        verify,
      ),
    );
    assert.deepEqual(await rows(), [
      { default: false, destination: "LATIN1", function: "cf2", name: "c1", source: "UTF8" },
    ]);
    const drops = ["DROP CONVERSION c1"];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...change), source(3, ...drops)],
        await replayedModel(first[0]!),
        verify,
      ),
    );
    assert.deepEqual(await rows(), []);
  }),
);

native("extract writes a conversion after its function and applies on an empty database", () =>
  server.withDatabase(async (client) => {
    await client.query(`${functions}; ${create}; ALTER CONVERSION c1 OWNER TO pg_read_all_data`);
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
    assert.deepEqual(result.omitted, []);
    const written = result.parts.map((part) => part.sql).join("\n");
    assert.ok(written.indexOf("FUNCTION public.cf") < written.indexOf("CREATE DEFAULT CONVERSION"));
    await server.withDatabase(async (empty) => {
      await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
      const { rows } = await empty.query(
        "SELECT count(*)::int AS n FROM pg_conversion WHERE oid >= 16384",
      );
      assert.deepEqual(rows, [{ n: 1 }]);
    });
  }),
);
