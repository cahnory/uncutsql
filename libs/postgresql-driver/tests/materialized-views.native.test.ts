// Materialized views in the driver (ADR 0061 Decision 5, PGO-05-6): `inspectDatabase` reads their
// properties, column properties and indexes as replay records them, the fingerprint covers them,
// a migration runs `ALTER MATERIALIZED VIEW` and `REFRESH MATERIALIZED VIEW [CONCURRENTLY]` in its
// transaction, and `extract` writes them back. The environment variables of `native.test.ts` apply.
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

const film = `CREATE TABLE film (id integer PRIMARY KEY, category text NOT NULL, rate numeric(4, 2));
  INSERT INTO film VALUES (1, 'a', 0.5), (2, 'a', 2), (3, 'b', NULL);`;
const view = `CREATE MATERIALIZED VIEW by_category AS
  SELECT category, count(*) AS total FROM film GROUP BY category`;

const cases: readonly (readonly [name: string, sql: string])[] = [
  ["a plain materialized view", `${film} ${view}`],
  ["WITH NO DATA", `${film} ${view} WITH NO DATA`],
  [
    "storage parameters and their TOAST ones",
    `${film} CREATE MATERIALIZED VIEW by_category WITH (fillfactor = 70, toast.autovacuum_enabled = false)
       AS SELECT category, count(*) AS total FROM film GROUP BY category`,
  ],
  [
    "the access method",
    `${film} CREATE MATERIALIZED VIEW by_category USING heap AS SELECT category FROM film`,
  ],
  [
    "indexes, a clustering index and comments",
    `${film} ${view};
     CREATE UNIQUE INDEX by_category_name ON by_category (category);
     CREATE INDEX by_category_total ON by_category (total DESC) WHERE total > 1;
     COMMENT ON INDEX by_category_name IS 'One row per category';
     ALTER MATERIALIZED VIEW by_category CLUSTER ON by_category_name`,
  ],
  [
    "column properties",
    `${film} ${view};
     ALTER MATERIALIZED VIEW by_category ALTER COLUMN category SET STATISTICS 200;
     ALTER MATERIALIZED VIEW by_category ALTER COLUMN category SET STORAGE MAIN;
     ALTER MATERIALIZED VIEW by_category ALTER COLUMN total SET (n_distinct = 10)`,
  ],
  [
    "a column storage equal to the type's",
    `${film} ${view};
     ALTER MATERIALIZED VIEW by_category ALTER COLUMN category SET STORAGE EXTENDED`,
  ],
  [
    "properties set by ALTER, then reset",
    `${film} ${view};
     ALTER MATERIALIZED VIEW by_category SET (fillfactor = 80);
     ALTER MATERIALIZED VIEW by_category RESET (fillfactor);
     CREATE INDEX i ON by_category (total);
     ALTER MATERIALIZED VIEW by_category CLUSTER ON i;
     ALTER MATERIALIZED VIEW by_category SET WITHOUT CLUSTER`,
  ],
  [
    "a materialized view that depends on an extension",
    `CREATE EXTENSION pg_trgm; ${film} ${view};
     ALTER MATERIALIZED VIEW by_category DEPENDS ON EXTENSION pg_trgm`,
  ],
];

for (const [name, sql] of cases) {
  native(`inspect reads like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await Effect.runPromise(canonicalDatabaseSchema(await replayedModel(sql)));
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
      assert.deepEqual(read.views, replayed.views);
      assert.deepEqual(read.tables, replayed.tables);
    }),
  );
}

native("the fingerprint covers every property of a materialized view", () =>
  server.withDatabase(async (client) => {
    const fingerprintOf = async () => {
      await client.query("BEGIN; SET LOCAL search_path = public");
      const scope = await Effect.runPromise(listUserNamespaces(client));
      const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
      await client.query("COMMIT");
      return JSON.stringify(fingerprint);
    };
    await client.query(`CREATE EXTENSION pg_trgm; ${film} ${view}; CREATE INDEX i ON by_category (total);
      CREATE INDEX j ON by_category (category)`);
    const seen = new Set([await fingerprintOf()]);
    const statements = [
      "ALTER MATERIALIZED VIEW by_category SET (fillfactor = 70)",
      "ALTER MATERIALIZED VIEW by_category SET (toast.autovacuum_enabled = false)",
      "ALTER MATERIALIZED VIEW by_category SET TABLESPACE pg_default",
      "ALTER MATERIALIZED VIEW by_category CLUSTER ON i",
      "ALTER MATERIALIZED VIEW by_category CLUSTER ON j",
      "ALTER MATERIALIZED VIEW by_category ALTER COLUMN category SET STATISTICS 100",
      "ALTER MATERIALIZED VIEW by_category ALTER COLUMN category SET STORAGE MAIN",
      "ALTER MATERIALIZED VIEW by_category ALTER COLUMN total SET (n_distinct = 5)",
      "ALTER MATERIALIZED VIEW by_category ALTER COLUMN category SET COMPRESSION pglz",
      "ALTER MATERIALIZED VIEW by_category DEPENDS ON EXTENSION pg_trgm",
      "ALTER MATERIALIZED VIEW by_category OWNER TO pg_monitor",
      "DROP INDEX j",
    ];
    for (const statement of statements) {
      await client.query(statement);
      seen.add(await fingerprintOf());
    }
    // `SET TABLESPACE pg_default` changes nothing, as the default has no catalog entry.
    assert.equal(seen.size, statements.length);
  }),
);

native("apply runs REFRESH MATERIALIZED VIEW CONCURRENTLY in the migration transaction", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const statements = [
      "CREATE TABLE film (id integer PRIMARY KEY, category text NOT NULL)",
      `${view}`,
      "CREATE UNIQUE INDEX by_category_name ON by_category (category)",
      "INSERT INTO film VALUES (1, 'a'), (2, 'a'), (3, 'b')",
      "REFRESH MATERIALIZED VIEW CONCURRENTLY by_category",
    ];
    const model = await replayedModel(statements.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
    const { rows } = await client.query("SELECT count(*)::integer AS n FROM by_category");
    assert.deepEqual(rows, [{ n: 2 }]);
    const history = await client.query("SELECT id FROM public.__uncutsql_migrations");
    assert.deepEqual(history.rows, [{ id: 1 }]);
  }),
);

native("apply runs the plain REFRESH and the ALTER forms", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const statements = [
      "CREATE TABLE film (id integer PRIMARY KEY, category text NOT NULL)",
      `${view} WITH NO DATA`,
      "CREATE INDEX by_category_total ON by_category (total)",
      "INSERT INTO film VALUES (1, 'a'), (2, 'a'), (3, 'b')",
      "REFRESH MATERIALIZED VIEW by_category",
      "ALTER MATERIALIZED VIEW by_category SET (fillfactor = 70)",
      "ALTER MATERIALIZED VIEW by_category CLUSTER ON by_category_total",
      "ALTER MATERIALIZED VIEW by_category ALTER COLUMN category SET STATISTICS 200",
      "ALTER MATERIALIZED VIEW ALL IN TABLESPACE pg_default SET TABLESPACE pg_default",
      "REFRESH MATERIALIZED VIEW by_category WITH NO DATA",
      "REFRESH MATERIALIZED VIEW by_category",
    ];
    const model = await replayedModel(statements.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
    const { rows } = await client.query(
      "SELECT relispopulated, reloptions, (SELECT count(*) FROM by_category) AS n FROM pg_class WHERE relname = 'by_category'",
    );
    assert.deepEqual(rows, [{ n: "2", relispopulated: true, reloptions: ["fillfactor=70"] }]);
  }),
);

native("apply still refuses CALL after a REFRESH", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    await assert.rejects(
      Effect.runPromise(
        applyMigrations(
          url,
          [source(1, "REFRESH app.v", "SELECT 1")],
          await replayedModel("SELECT 1;"),
          verify,
        ),
      ),
      /statement 2 is not allowed in a migration/,
    );
  }),
);

const extracted: readonly (readonly [name: string, sql: string, written: RegExp])[] = [
  [
    "properties, column properties and indexes",
    `${film} ${view};
     CREATE INDEX by_category_total ON by_category (total);
     ALTER MATERIALIZED VIEW by_category SET (fillfactor = 70);
     ALTER MATERIALIZED VIEW by_category CLUSTER ON by_category_total;
     ALTER MATERIALIZED VIEW by_category ALTER COLUMN category SET STATISTICS 200`,
    /CLUSTER ON/,
  ],
];

for (const [name, sql, written] of extracted) {
  native(`extract writes back ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const url = (await server.cluster()).url(client.database!);
      const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
      assert.deepEqual(result.omitted, []);
      assert.match(result.parts.map((part) => part.sql).join("\n"), written);
      await server.withDatabase(async (empty) => {
        await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
      });
    }),
  );
}
