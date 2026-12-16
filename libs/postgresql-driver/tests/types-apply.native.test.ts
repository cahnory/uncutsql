// `applyMigrations` and `rollbackMigration` with collations, composite and range types and domains
// (ADR 0046 Decision 2.1, ADR 0057 Decision 5.10, PGE-11-2-d). The environment variables of
// `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { applyMigrations, rollbackMigration } from "../src/index.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const script = (...statements: readonly string[]): string =>
  ["BEGIN", ...statements, "COMMIT"].map((statement) => `${statement};\n`).join("");

const replayed = (sql: string): Promise<DatabaseSchema> =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const first = [
  "CREATE SCHEMA app",
  "CREATE COLLATION app.german (provider = icu, locale = 'de')",
  "CREATE COLLATION app.spare (provider = icu, locale = 'fr')",
  "CREATE TYPE app.pair AS (a integer, b text)",
  "CREATE TYPE app.span AS RANGE (subtype = integer)",
  "CREATE DOMAIN app.positive AS integer CHECK (VALUE > 0)",
  `CREATE TABLE app.items (
    id app.positive PRIMARY KEY,
    p app.pair,
    s app.span,
    name text COLLATE app.german
  )`,
];
const second = [
  "ALTER DOMAIN app.positive ADD CONSTRAINT small CHECK (VALUE < 1000)",
  "ALTER TYPE app.pair ADD ATTRIBUTE c integer",
  // Replay refuses to rename a collation that a column uses (DependentObject), so the spare one.
  "ALTER COLLATION app.spare RENAME TO reserve",
];
const firstDown = [
  "DROP TABLE app.items",
  "DROP DOMAIN app.positive",
  "DROP TYPE app.span",
  "DROP TYPE app.pair",
  "DROP COLLATION app.german",
  "DROP COLLATION app.spare",
  "DROP SCHEMA app",
];
const secondDown = [
  "ALTER COLLATION app.reserve RENAME TO spare",
  "ALTER TYPE app.pair DROP ATTRIBUTE c",
  "ALTER DOMAIN app.positive DROP CONSTRAINT small",
];

const migrations: readonly MigrationSource[] = [
  migrationSource({ down: script(...firstDown), id: 1, up: script(...first) }),
  migrationSource({ down: script(...secondDown), id: 2, up: script(...second) }),
];

native("types, domains and collations are applied, altered and rolled back", async () => {
  const models = [
    await replayed(first.map((statement) => `${statement};`).join("\n")),
    await replayed([...first, ...second].map((statement) => `${statement};`).join("\n")),
  ];
  await server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const stages: string[] = [];
    const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
      Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
        diff.changes.length
          ? Effect.fail(
              new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
            )
          : Effect.sync(() => {
              stages.push(stage);
            }),
      );
    const applied = await Effect.runPromise(applyMigrations(url, migrations, models[1]!, verify));
    assert.deepEqual(applied, { appliedIds: [1, 2], lastAppliedId: 2 });
    assert.ok(stages.includes("applied"), stages.join());
    assert.ok(stages.includes("desired"), stages.join());
    const attributes = await client.query(
      `SELECT count(*)::int AS n FROM pg_attribute a JOIN pg_type t ON t.typrelid = a.attrelid
       WHERE t.typname = 'pair' AND a.attnum > 0`,
    );
    assert.equal(attributes.rows[0]!.n, 3);
    const collation = await client.query("SELECT 1 FROM pg_collation WHERE collname = 'reserve'");
    assert.equal(collation.rows.length, 1);

    const down = (desired: DatabaseSchema) =>
      Effect.runPromise(rollbackMigration(url, migrations, desired, verify));
    assert.equal((await down(models[0]!)).rolledBackId, 2);
    assert.equal((await down(dialect.emptyDatabaseSchema!)).rolledBackId, 1);
    const left = await client.query(
      "SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'app'",
    );
    assert.equal(left.rows.length, 0);
  });
});
