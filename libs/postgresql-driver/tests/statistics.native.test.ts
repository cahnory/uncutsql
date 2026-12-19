// Extended statistics in the driver (ADR 0061 Decision 14.2, PGO-12-7): `inspectDatabase` reads
// them as replay records them (expressions as presence only), the fingerprint covers their owner
// and target, a migration runs `CREATE`, `ALTER` and `COMMENT ON STATISTICS` in its transaction,
// and `extract` writes them back. The environment variables of `native.test.ts` apply.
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

const base = `CREATE TABLE t (a integer, b integer, c text, d integer);
  CREATE MATERIALIZED VIEW m AS SELECT a, b FROM t;`;

const cases: readonly (readonly [name: string, sql: string])[] = [
  ["columns", `${base} CREATE STATISTICS s1 ON a, b FROM t`],
  [
    "expressions",
    `${base} CREATE STATISTICS s2 ON (a + b), lower(c) FROM t; CREATE STATISTICS s3 ON a, (b * 2) FROM t`,
  ],
  ["a single expression, which has no kinds", `${base} CREATE STATISTICS s5 ON (a + b) FROM t`],
  [
    "explicit kinds",
    `${base} CREATE STATISTICS s4 (ndistinct, mcv) ON a, b, d FROM t;
     CREATE STATISTICS s8 (dependencies) ON a, (b + 1) FROM t;
     CREATE STATISTICS s9 (mcv, dependencies, ndistinct) ON a, b FROM t`,
  ],
  [
    "a target and a comment",
    `${base} CREATE STATISTICS s1 ON a, b FROM t; ALTER STATISTICS s1 SET STATISTICS 500;
     CREATE STATISTICS s2 ON a, b FROM t; ALTER STATISTICS s2 SET STATISTICS 0;
     CREATE STATISTICS s3 ON a, b FROM t; ALTER STATISTICS s3 SET STATISTICS 100; ALTER STATISTICS s3 SET STATISTICS DEFAULT;
     COMMENT ON STATISTICS s1 IS 'Joint distribution'`,
  ],
  ["a materialized view", `${base} CREATE STATISTICS s6 ON a, (b + 1) FROM m`],
  [
    "another schema, a function and a derived name",
    `${base} CREATE SCHEMA x; CREATE FUNCTION x.f(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'select $1';
     CREATE STATISTICS x.s7 ON a, x.f(b) FROM t; CREATE STATISTICS ON a, b FROM t; CREATE STATISTICS ON a, c FROM t`,
  ],
  [
    "a partitioned table",
    `CREATE TABLE p (a integer, b integer) PARTITION BY RANGE (a); CREATE STATISTICS sp ON a, b FROM p`,
  ],
  [
    "an owner, which the model leaves out",
    `${base} CREATE STATISTICS s1 ON a, b FROM t; ALTER STATISTICS s1 OWNER TO pg_monitor`,
  ],
];

for (const [name, sql] of cases) {
  native(`inspect reads like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await Effect.runPromise(canonicalDatabaseSchema(await replayedModel(sql)));
      assert.ok((read.statistics ?? []).length > 0);
      assert.deepEqual(read.statistics, replayed.statistics);
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
    }),
  );
}

native("a statistics object that an extension owns is skipped", () =>
  server.withDatabase(async (client) => {
    await client.query(`${base} CREATE EXTENSION pg_trgm; CREATE STATISTICS own ON a, b FROM t;
      CREATE STATISTICS mine ON a, b FROM t`);
    // No `ALTER EXTENSION … ADD STATISTICS` exists: record the membership as a script would.
    await client.query(`INSERT INTO pg_depend
      SELECT 'pg_statistic_ext'::regclass, s.oid, 0, 'pg_extension'::regclass, e.oid, 0, 'e'
      FROM pg_statistic_ext s, pg_extension e WHERE s.stxname = 'own' AND e.extname = 'pg_trgm'`);
    const read = await inspectedModel(client);
    assert.deepEqual(
      (read.statistics ?? []).map((item) => item.name),
      ["mine"],
    );
  }),
);

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("the fingerprint covers the terms, kinds, owner, target and comment of statistics", () =>
  server.withDatabase(async (client) => {
    await client.query(`${base} CREATE STATISTICS s ON a, b FROM t`);
    const first = await fingerprintOf(client);
    assert.equal(first.statistics.length, 1);
    assert.deepEqual(first.statistics[0], {
      kinds: "dfm",
      name: "s",
      role: null,
      schema: "public",
      table: "t",
      tableSchema: "public",
      target: null,
      terms: "a, b",
    });
    const seen = new Set([JSON.stringify(first)]);
    const statements = [
      "ALTER STATISTICS s SET STATISTICS 100",
      "ALTER STATISTICS s SET STATISTICS 200",
      "ALTER STATISTICS s OWNER TO pg_monitor",
      "COMMENT ON STATISTICS s IS 'about'",
      "DROP STATISTICS s",
      "CREATE STATISTICS s (ndistinct) ON a, b FROM t",
      "DROP STATISTICS s; CREATE STATISTICS s ON a, (b + 1) FROM t",
    ];
    for (const statement of statements) {
      await client.query(statement);
      seen.add(JSON.stringify(await fingerprintOf(client)));
    }
    assert.equal(seen.size, statements.length + 1);
  }),
);

native("apply runs CREATE, ALTER and COMMENT ON STATISTICS with history and verification", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const statements = [
      "CREATE TABLE film (id integer PRIMARY KEY, category text NOT NULL, rate integer)",
      "CREATE STATISTICS film_joint (ndistinct, dependencies) ON category, rate FROM film",
      "CREATE STATISTICS film_expression ON (rate * 2), lower(category) FROM film",
      "ALTER STATISTICS film_joint SET STATISTICS 250",
      "COMMENT ON STATISTICS film_joint IS 'Category and rate'",
      "ALTER STATISTICS film_expression RENAME TO film_expr",
    ];
    const model = await replayedModel(statements.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
    const history = await client.query("SELECT id FROM public.__uncutsql_migrations");
    assert.deepEqual(history.rows, [{ id: 1 }]);
    // `pg_statistic_ext` and `pg_description` hold what the model does.
    const { rows } = await client.query(`
      SELECT s.stxname AS name, array_to_string(s.stxkind, '') AS kinds, s.stxstattarget AS target,
        (SELECT d.description FROM pg_description d
          WHERE d.classoid = 'pg_statistic_ext'::regclass AND d.objoid = s.oid) AS comment
      FROM pg_statistic_ext s ORDER BY 1`);
    assert.deepEqual(rows, [
      { comment: null, kinds: "dfme", name: "film_expr", target: null },
      { comment: "Category and rate", kinds: "df", name: "film_joint", target: 250 },
    ]);
    const read = await inspectedModel(client);
    assert.deepEqual(
      (read.statistics ?? []).map(({ comment, definition, name }) => ({
        comment,
        name,
        target: definition["postgresql:statisticsTarget"],
      })),
      [
        { comment: undefined, name: "film_expr", target: undefined },
        { comment: "Category and rate", name: "film_joint", target: 250 },
      ],
    );
  }),
);

native("a database that drifted in a statistics target is refused on the next apply", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const statements = [
      "CREATE TABLE film (id integer PRIMARY KEY, a integer, b integer)",
      "CREATE STATISTICS film_ab ON a, b FROM film",
    ];
    const model = await replayedModel(statements.join(";\n"));
    await Effect.runPromise(applyMigrations(url, [source(1, ...statements)], model, verify));
    await client.query("ALTER STATISTICS film_ab SET STATISTICS 7");
    const failure = await Effect.runPromise(
      Effect.flip(applyMigrations(url, [source(1, ...statements)], model, verify)),
    );
    assert.match(failure.message, /StatisticsChanged.*"postgresql:statisticsTarget":7/);
  }),
);

native("extract writes statistics back and the first migration applies them", () =>
  server.withDatabase(async (client) => {
    await client.query(`${base}
      CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'select $1';
      CREATE STATISTICS s1 (ndistinct) ON a, b FROM t;
      CREATE STATISTICS s2 ON a, f(b), (d + 1), lower(c) FROM t;
      CREATE STATISTICS s3 ON (a + b) FROM m;
      ALTER STATISTICS s1 SET STATISTICS 300; COMMENT ON STATISTICS s2 IS 'with expressions'`);
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
    assert.deepEqual(result.omitted, []);
    const written = result.parts.map((part) => part.sql).join("\n");
    assert.match(written, /CREATE STATISTICS public\.s1 \(ndistinct\) ON a, b FROM public\.t/);
    assert.match(written, /SET STATISTICS 300/);
    assert.match(written, /COMMENT ON STATISTICS public\.s2 IS 'with expressions'/);
    await server.withDatabase(async (empty) => {
      const target = (await server.cluster()).url(empty.database!);
      await applyExtracted(target, result.parts);
      const { rows } = await empty.query("SELECT stxname FROM pg_statistic_ext ORDER BY stxname");
      assert.deepEqual(rows, [{ stxname: "s1" }, { stxname: "s2" }, { stxname: "s3" }]);
    });
  }),
);
