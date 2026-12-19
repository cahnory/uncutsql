// Casts in the driver (ADR 0073 Decisions 2.1 and 5.1, PGC-03-8): `inspectDatabase` reads the
// `pg_cast` rows of OID 16384 and above that no extension owns, as replay records them, the fingerprint
// covers them, a migration creates, changes and drops casts in its transaction (the script allowlist
// takes `CAST`), and `extract` writes them back after their function. The environment variables of
// `native.test.ts` apply.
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

const types = `CREATE TYPE e AS ENUM ('a', 'b');
  CREATE FUNCTION ef(e) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1'`;

const cases: readonly (readonly [name: string, sql: string])[] = [
  [
    "a function, with its context",
    `${types}; CREATE CAST (e AS integer) WITH FUNCTION ef(e) AS ASSIGNMENT`,
  ],
  ["the I/O conversion, implicit", `${types}; CREATE CAST (e AS bigint) WITH INOUT AS IMPLICIT`],
  ["no function between built-in types", "CREATE CAST (xid8 AS bigint) WITHOUT FUNCTION"],
];

for (const [name, sql] of cases) {
  native(`inspect reads like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await Effect.runPromise(canonicalDatabaseSchema(await replayedModel(sql)));
      assert.ok((read.casts ?? []).length > 0);
      assert.deepEqual(read.casts, replayed.casts);
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
    }),
  );
}

native("a database without casts has none in its model", () =>
  server.withDatabase(async (client) => {
    assert.equal((await inspectedModel(client)).casts, undefined);
  }),
);

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("the fingerprint covers the types, the function, the method and the context", () =>
  server.withDatabase(async (client) => {
    await client.query(
      `${types}; CREATE CAST (e AS integer) WITH FUNCTION ef(e) AS ASSIGNMENT; CREATE CAST (e AS bigint) WITH INOUT`,
    );
    assert.deepEqual((await fingerprintOf(client)).casts, [
      { context: "e", function: null, method: "i", source: "public.e", target: "bigint" },
      { context: "a", function: "public.ef", method: "f", source: "public.e", target: "integer" },
    ]);
  }),
);

native("apply creates, changes and drops casts and compares the catalog rows", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const rows = async () =>
      (
        await client.query(
          `SELECT castsource::regtype::text AS source, casttarget::regtype::text AS target,
             castcontext AS context, castmethod AS method
           FROM pg_cast WHERE oid >= 16384 ORDER BY 1, 2`,
        )
      ).rows;
    const base = types.split(";").map((item) => item.trim());
    const first = [...base, "CREATE CAST (e AS integer) WITH FUNCTION ef(e)"];
    await Effect.runPromise(
      applyMigrations(url, [source(1, ...first)], await replayedModel(first.join(";\n")), verify),
    );
    assert.deepEqual(await rows(), [{ context: "e", method: "f", source: "e", target: "integer" }]);
    const change = [
      "DROP CAST (e AS integer)",
      "CREATE CAST (e AS integer) WITH FUNCTION ef(e) AS IMPLICIT",
    ];
    const second = [...base, change[1]!];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...change)],
        await replayedModel(second.join(";\n")),
        verify,
      ),
    );
    assert.deepEqual(await rows(), [{ context: "i", method: "f", source: "e", target: "integer" }]);
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...change), source(3, "DROP CAST (e AS integer)")],
        await replayedModel(base.join(";\n")),
        verify,
      ),
    );
    assert.deepEqual(await rows(), []);
  }),
);

native(
  "extract writes a cast after its function, or with its source type, and applies on an empty database",
  () =>
    server.withDatabase(async (client) => {
      await client.query(
        `${types}; CREATE CAST (e AS integer) WITH FUNCTION ef(e) AS ASSIGNMENT; CREATE CAST (e AS bigint) WITH INOUT; CREATE CAST (xid8 AS bigint) WITHOUT FUNCTION`,
      );
      const url = (await server.cluster()).url(client.database!);
      const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
      assert.deepEqual(result.omitted, []);
      const written = result.parts.map((part) => part.sql).join("\n");
      assert.ok(
        written.indexOf("CREATE FUNCTION public.ef") < written.indexOf("WITH FUNCTION public.ef"),
      );
      await server.withDatabase(async (empty) => {
        await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
        const { rows } = await empty.query(
          "SELECT count(*)::int AS n FROM pg_cast WHERE oid >= 16384",
        );
        assert.deepEqual(rows, [{ n: 3 }]);
      });
    }),
);
