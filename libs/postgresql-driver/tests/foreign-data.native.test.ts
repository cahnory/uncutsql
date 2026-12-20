// Foreign data in the driver (ADR 0073 Decisions 2.1 and 8, PGC-06-4): `inspectDatabase` reads the
// `pg_foreign_data_wrapper`, `pg_foreign_server` and `pg_user_mappings` rows that no extension owns
// as replay records them, the fingerprint covers them, a migration creates, changes and drops them
// in its transaction (the script allowlist takes `FOREIGN DATA WRAPPER`, `SERVER` and `USER
// MAPPING`), and `extract` writes them back after their functions. The environment variables of
// `native.test.ts` apply. The connection of these tests is a superuser, so every option is visible.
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

const all = [
  "CREATE EXTENSION file_fdw",
  "CREATE FOREIGN DATA WRAPPER w1 HANDLER file_fdw_handler VALIDATOR file_fdw_validator",
  "CREATE FOREIGN DATA WRAPPER w2 OPTIONS (b '2', a '1')",
  "CREATE SERVER s1 TYPE 'files' VERSION '1.0' FOREIGN DATA WRAPPER w2 OPTIONS (host 'h', port '1')",
  "CREATE SERVER s2 FOREIGN DATA WRAPPER file_fdw",
  "CREATE USER MAPPING FOR PUBLIC SERVER s1 OPTIONS (user 'u', password 'p')",
  "CREATE USER MAPPING FOR CURRENT_USER SERVER s1",
];

native("inspect reads like replay, the wrapper of an extension aside", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const read = await inspectedModel(client);
    const replayed = await Effect.runPromise(
      canonicalDatabaseSchema(await replayedModel(all.join(";\n"))),
    );
    assert.deepEqual(
      (read.foreignData ?? []).map((item) => item.kind),
      [
        "foreignDataWrapper",
        "foreignDataWrapper",
        "server",
        "server",
        "userMapping",
        "userMapping",
      ],
    );
    assert.deepEqual(read.foreignData, replayed.foreignData);
    const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
    assert.deepEqual(diff.changes, []);
  }),
);

native("a database without foreign data has none in its model", () =>
  server.withDatabase(async (client) => {
    assert.equal((await inspectedModel(client)).foreignData, undefined);
  }),
);

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("the fingerprint covers functions, wrappers, versions, options and mappings", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const first = await fingerprintOf(client);
    assert.deepEqual(
      first.foreignData.map((row) => [row["kind"], row["name"]]),
      [
        ["mapping", "s1 PUBLIC"],
        ["mapping", `s1 ${await roleOf(client)}`],
        ["server", "s1"],
        ["server", "s2"],
        ["wrapper", "w1"],
        ["wrapper", "w2"],
      ],
    );
    await client.query("ALTER FOREIGN DATA WRAPPER w1 NO VALIDATOR");
    await client.query("ALTER FOREIGN DATA WRAPPER w2 OPTIONS (SET a '3')");
    await client.query("ALTER SERVER s1 VERSION '2.0'");
    await client.query("ALTER USER MAPPING FOR PUBLIC SERVER s1 OPTIONS (DROP password)");
    const second = (await fingerprintOf(client)).foreignData;
    for (const [kind, name] of [
      ["wrapper", "w1"],
      ["wrapper", "w2"],
      ["server", "s1"],
      ["mapping", "s1 PUBLIC"],
    ]) {
      const find = (rows: readonly Record<string, unknown>[]) =>
        rows.find((row) => row["kind"] === kind && row["name"] === name);
      assert.notDeepEqual(find(second), find(first.foreignData), `${kind} ${name}`);
    }
    assert.deepEqual(
      second.find((row) => row["name"] === "s2"),
      first.foreignData.find((row) => row["name"] === "s2"),
    );
  }),
);

const roleOf = async (client: pg.Client): Promise<string> =>
  (await client.query<{ name: string }>("SELECT current_user::text AS name")).rows[0]!.name;

native("apply creates, alters and drops foreign data and compares the catalog rows", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const rows = async () =>
      (
        await client.query(
          `SELECT 'wrapper' AS kind, fdwname AS name, coalesce(fdwoptions::text, '') AS detail
             FROM pg_foreign_data_wrapper w WHERE NOT EXISTS (SELECT 1 FROM pg_depend d
               WHERE d.classid = 'pg_foreign_data_wrapper'::regclass AND d.objid = w.oid AND d.deptype = 'e')
           UNION ALL SELECT 'server', srvname, coalesce(srvversion, '') || coalesce(srvoptions::text, '')
             FROM pg_foreign_server
           UNION ALL SELECT 'mapping', srvname || ' ' || usename, coalesce(umoptions::text, '')
             FROM pg_user_mappings ORDER BY 1, 2`,
        )
      ).rows;
    const first = [
      "CREATE FOREIGN DATA WRAPPER w OPTIONS (a '1')",
      "CREATE SERVER s VERSION '1' FOREIGN DATA WRAPPER w OPTIONS (h 'x')",
      "CREATE USER MAPPING FOR PUBLIC SERVER s OPTIONS (u '1')",
    ];
    await Effect.runPromise(
      applyMigrations(url, [source(1, ...first)], await replayedModel(first.join(";\n")), verify),
    );
    assert.deepEqual(await rows(), [
      { detail: "{u=1}", kind: "mapping", name: "s public" },
      { detail: "1{h=x}", kind: "server", name: "s" },
      { detail: "{a=1}", kind: "wrapper", name: "w" },
    ]);
    const change = [
      "ALTER FOREIGN DATA WRAPPER w OPTIONS (SET a '2', ADD b '3')",
      "ALTER SERVER s VERSION NULL OPTIONS (DROP h)",
      "ALTER USER MAPPING FOR PUBLIC SERVER s OPTIONS (SET u '9')",
    ];
    const second = [
      "CREATE FOREIGN DATA WRAPPER w OPTIONS (a '2', b '3')",
      "CREATE SERVER s FOREIGN DATA WRAPPER w",
      "CREATE USER MAPPING FOR PUBLIC SERVER s OPTIONS (u '9')",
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
      { detail: "{u=9}", kind: "mapping", name: "s public" },
      { detail: "", kind: "server", name: "s" },
      { detail: "{a=2,b=3}", kind: "wrapper", name: "w" },
    ]);
    const drops = [
      "DROP USER MAPPING FOR PUBLIC SERVER s",
      "DROP SERVER s",
      "DROP FOREIGN DATA WRAPPER w",
    ];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...change), source(3, ...drops)],
        await replayedModel(""),
        verify,
      ),
    );
    assert.deepEqual(await rows(), []);
  }),
);

native("extract writes foreign data after its functions and applies on an empty database", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
    assert.deepEqual(result.omitted, []);
    const written = result.parts.map((part) => part.sql).join("\n");
    const at = (text: string) => written.indexOf(text);
    assert.ok(at("CREATE EXTENSION") < at("CREATE FOREIGN DATA WRAPPER w1"));
    assert.ok(at("CREATE FOREIGN DATA WRAPPER w2") < at("CREATE SERVER s1"));
    assert.ok(at("CREATE SERVER s1") < at("CREATE USER MAPPING"));
    await server.withDatabase(async (empty) => {
      await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
      const { rows } = await empty.query(
        `SELECT (SELECT count(*)::int FROM pg_foreign_server) AS servers,
           (SELECT count(*)::int FROM pg_user_mappings) AS mappings`,
      );
      assert.deepEqual(rows, [{ mappings: 2, servers: 2 }]);
    });
  }),
);
