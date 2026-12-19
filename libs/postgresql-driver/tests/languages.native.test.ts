// User languages in the driver (ADR 0073 Decision 2.1, PGC-02-8): `inspectDatabase` reads the
// `pg_language` rows that are neither built in nor extension members as replay records them, the
// fingerprint covers their functions, trusted flag, owner and comment, a migration runs
// `CREATE [OR REPLACE] LANGUAGE` and `DROP LANGUAGE` in its transaction, and
// `extract` writes them back. The environment variables of `native.test.ts` apply.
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

// The handlers are C functions of the `plpgsql` library, which the embedded server loads.
const functions = `
  CREATE FUNCTION pl_handler() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_call_handler';
  CREATE FUNCTION pl_inline(internal) RETURNS void LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_inline_handler';
  CREATE FUNCTION pl_validator(oid) RETURNS void LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_validator';`;

const cases: readonly (readonly [name: string, sql: string])[] = [
  ["a handler", `${functions} CREATE LANGUAGE pl_a HANDLER pl_handler`],
  [
    "an inline handler, a validator and trusted",
    `${functions} CREATE TRUSTED LANGUAGE pl_b HANDLER pl_handler INLINE pl_inline VALIDATOR pl_validator`,
  ],
  [
    "an owner, which the model leaves out",
    `${functions} CREATE LANGUAGE pl_c HANDLER pl_handler;
     ALTER LANGUAGE pl_c OWNER TO pg_monitor`,
  ],
  [
    "a routine in the language",
    `${functions} CREATE LANGUAGE pl_d HANDLER pl_handler;
     CREATE FUNCTION f() RETURNS integer LANGUAGE pl_d AS $$ BEGIN RETURN 1; END $$`,
  ],
];

for (const [name, sql] of cases) {
  native(`inspect reads like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await Effect.runPromise(canonicalDatabaseSchema(await replayedModel(sql)));
      assert.ok((read.languages ?? []).length > 0);
      assert.deepEqual(read.languages, replayed.languages);
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
    }),
  );
}

native("built-in languages and those of extensions are not user languages", () =>
  server.withDatabase(async (client) => {
    const read = await inspectedModel(client);
    assert.equal(read.languages, undefined);
    const { rows } = await client.query(
      "SELECT lanname FROM pg_language WHERE oid >= 16384 ORDER BY 1",
    );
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

native(
  "the fingerprint covers the functions, trusted flag, owner and comment of a language (the comment set directly)",
  () =>
    server.withDatabase(async (client) => {
      await client.query(`${functions} CREATE LANGUAGE pl HANDLER pl_handler`);
      const first = await fingerprintOf(client);
      assert.deepEqual(first.languages, [
        {
          handler: "public.pl_handler",
          inline: null,
          name: "pl",
          role: null,
          trusted: false,
          validator: null,
        },
      ]);
      const seen = new Set([JSON.stringify(first)]);
      const statements = [
        "CREATE OR REPLACE LANGUAGE pl HANDLER pl_handler INLINE pl_inline",
        "CREATE OR REPLACE LANGUAGE pl HANDLER pl_handler INLINE pl_inline VALIDATOR pl_validator",
        "CREATE OR REPLACE TRUSTED LANGUAGE pl HANDLER pl_handler INLINE pl_inline VALIDATOR pl_validator",
        "ALTER LANGUAGE pl OWNER TO pg_monitor",
        "COMMENT ON LANGUAGE pl IS 'about'",
      ];
      for (const statement of statements) {
        await client.query(statement);
        seen.add(JSON.stringify(await fingerprintOf(client)));
      }
      assert.equal(seen.size, statements.length + 1);
    }),
);

native("apply runs CREATE, CREATE OR REPLACE and DROP LANGUAGE with history and verification", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const statements = [
      ...functions.split(";").flatMap((item) => (item.trim() === "" ? [] : [item.trim()])),
      "CREATE LANGUAGE pl_one HANDLER pl_handler",
      "CREATE OR REPLACE TRUSTED LANGUAGE pl_one HANDLER pl_handler INLINE pl_inline",
      "CREATE FUNCTION f() RETURNS integer LANGUAGE pl_one AS $$ BEGIN RETURN 1; END $$",
      "CREATE LANGUAGE pl_two HANDLER pl_handler",
      "DROP LANGUAGE pl_two",
    ];
    const model = await replayedModel(statements.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
    const history = await client.query("SELECT id FROM public.__uncutsql_migrations");
    assert.deepEqual(history.rows, [{ id: 1 }]);
    const { rows } = await client.query(`
      SELECT lanname AS name, lanpltrusted AS trusted FROM pg_language WHERE oid >= 16384 ORDER BY 1`);
    assert.deepEqual(rows, [{ name: "pl_one", trusted: true }]);
    const read = await inspectedModel(client);
    assert.deepEqual(
      (read.languages ?? []).map(({ name }) => name),
      ["pl_one"],
    );
  }),
);

native("extract writes languages after their functions and the first migration applies them", () =>
  server.withDatabase(async (client) => {
    await client.query(`${functions}
      CREATE TRUSTED LANGUAGE pl_x HANDLER pl_handler INLINE pl_inline VALIDATOR pl_validator;
      CREATE FUNCTION f() RETURNS integer LANGUAGE pl_x AS $$ BEGIN RETURN 1; END $$`);
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
    assert.deepEqual(result.omitted, []);
    const written = result.parts.map((part) => part.sql).join("\n");
    assert.match(written, /CREATE TRUSTED LANGUAGE pl_x HANDLER public\.pl_handler/);
    assert.ok(written.indexOf("LANGUAGE pl_x HANDLER") < written.indexOf("LANGUAGE pl_x AS"));
    await server.withDatabase(async (empty) => {
      const target = (await server.cluster()).url(empty.database!);
      await applyExtracted(target, result.parts);
      const { rows } = await empty.query(
        "SELECT lanname FROM pg_language WHERE oid >= 16384 ORDER BY lanname",
      );
      assert.deepEqual(rows, [{ lanname: "pl_x" }]);
    });
  }),
);
