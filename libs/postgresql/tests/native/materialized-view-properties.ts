// Properties of materialized views and `ALTER MATERIALIZED VIEW` (ADR 0061 Decision 5.1, PGO-05-3):
// the replay, written back by `fromDatabaseSchema`, gives PostgreSQL 18.7's catalog (`pg_class`
// `relam` and `reloptions`, `pg_index` `indisclustered`, `pg_attribute`, `pg_depend`), what
// PostgreSQL refuses is refused with its SQLSTATE and message, and the locks are those the costs
// report (`pg_locks`). Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { Constraint, SchemaDiffError } from "@uncutsql/core";

import { messageOf, rejected } from "./alter-index.ts";
import { values } from "./expand-contract.ts";
import type { Client, Native } from "./expand-contract.ts";
import { refusedBy, run } from "./materialized-view-indexes.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const setup = `CREATE EXTENSION pg_trgm;
CREATE TABLE t (a integer, b text, c integer);
CREATE VIEW p AS SELECT a FROM t;
CREATE MATERIALIZED VIEW v (x, y, z) AS SELECT a, b, c FROM t;
CREATE INDEX vi ON v (x);
CREATE INDEX vp ON v (x) WHERE x > 0;\n`;

/** Forms PostgreSQL 18.7 accepts on a materialized view. */
const forms: readonly string[] = [
  "CREATE MATERIALIZED VIEW m USING heap AS SELECT 1 AS a",
  "CREATE MATERIALIZED VIEW m WITH (fillfactor = 70, autovacuum_enabled) AS SELECT 1 AS a",
  "CREATE MATERIALIZED VIEW m WITH (toast.autovacuum_enabled = false, user_catalog_table = true) AS SELECT 'x'::text AS a",
  "CREATE MATERIALIZED VIEW m TABLESPACE pg_default AS SELECT 1 AS a",
  "CREATE MATERIALIZED VIEW IF NOT EXISTS m (x) USING heap WITH (fillfactor = 70) TABLESPACE pg_default AS SELECT 1 AS a WITH NO DATA",
  "CREATE MATERIALIZED VIEW IF NOT EXISTS v (x, y, z) AS SELECT a, b, c FROM t",
  "ALTER MATERIALIZED VIEW v SET (fillfactor = 70, autovacuum_enabled = false, toast.vacuum_truncate = off)",
  "ALTER MATERIALIZED VIEW v SET (fillfactor = 70); ALTER MATERIALIZED VIEW v SET (fillfactor = 80, parallel_workers = 2)",
  "ALTER MATERIALIZED VIEW v SET (fillfactor = 70, user_catalog_table = true); ALTER MATERIALIZED VIEW v RESET (fillfactor, nope)",
  "ALTER MATERIALIZED VIEW v CLUSTER ON vi",
  "ALTER MATERIALIZED VIEW v CLUSTER ON vi; ALTER MATERIALIZED VIEW v SET WITHOUT CLUSTER",
  "ALTER MATERIALIZED VIEW v CLUSTER ON vi; ALTER INDEX vi RENAME TO vj",
  "ALTER MATERIALIZED VIEW v CLUSTER ON vi; DROP INDEX vi",
  "ALTER MATERIALIZED VIEW v SET ACCESS METHOD heap; ALTER MATERIALIZED VIEW v SET ACCESS METHOD DEFAULT",
  "ALTER MATERIALIZED VIEW v SET TABLESPACE pg_default",
  "ALTER MATERIALIZED VIEW v OWNER TO CURRENT_USER",
  "ALTER MATERIALIZED VIEW v SET (fillfactor = 70), CLUSTER ON vi, SET TABLESPACE pg_default, ALTER y SET STATISTICS 50",
  "ALTER MATERIALIZED VIEW v ALTER COLUMN y SET STATISTICS 100, ALTER x SET STATISTICS 5",
  "ALTER MATERIALIZED VIEW v ALTER y SET STATISTICS 100; ALTER MATERIALIZED VIEW v ALTER y SET STATISTICS DEFAULT",
  "ALTER MATERIALIZED VIEW v ALTER y SET STATISTICS 20000",
  "ALTER MATERIALIZED VIEW v ALTER y SET STORAGE EXTERNAL, ALTER z SET STORAGE PLAIN",
  "ALTER MATERIALIZED VIEW v ALTER y SET STORAGE MAIN; ALTER MATERIALIZED VIEW v ALTER y SET STORAGE DEFAULT",
  "ALTER MATERIALIZED VIEW v ALTER y SET STORAGE EXTENDED",
  "ALTER MATERIALIZED VIEW v ALTER y SET COMPRESSION pglz",
  "ALTER MATERIALIZED VIEW v ALTER y SET COMPRESSION pglz; ALTER MATERIALIZED VIEW v ALTER y SET COMPRESSION default",
  "ALTER MATERIALIZED VIEW v ALTER y SET (n_distinct = 10, n_distinct_inherited = 20), ALTER x SET (n_distinct = 5)",
  "ALTER MATERIALIZED VIEW v ALTER y SET (n_distinct = 10); ALTER MATERIALIZED VIEW v ALTER y RESET (n_distinct)",
  "ALTER MATERIALIZED VIEW v ALTER y SET STATISTICS 7; ALTER MATERIALIZED VIEW v RENAME COLUMN y TO w",
  "ALTER MATERIALIZED VIEW v RENAME COLUMN x TO u; ALTER MATERIALIZED VIEW v RENAME u TO x",
  "ALTER MATERIALIZED VIEW v RENAME TO w",
  "CREATE SCHEMA s; ALTER MATERIALIZED VIEW v SET SCHEMA s",
  "CREATE SCHEMA s; ALTER MATERIALIZED VIEW v ALTER y SET STATISTICS 7, CLUSTER ON vi; ALTER MATERIALIZED VIEW v SET SCHEMA s; ALTER MATERIALIZED VIEW s.v RENAME TO w",
  "ALTER MATERIALIZED VIEW IF EXISTS nope SET (fillfactor = 70)",
  "ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION pg_trgm",
  "ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION pg_trgm; ALTER MATERIALIZED VIEW v NO DEPENDS ON EXTENSION pg_trgm",
  "ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION pg_trgm; DROP EXTENSION pg_trgm",
  "ALTER MATERIALIZED VIEW ALL IN TABLESPACE pg_default SET TABLESPACE pg_default",
  "ALTER MATERIALIZED VIEW ALL IN TABLESPACE pg_default OWNED BY CURRENT_USER SET TABLESPACE pg_default NOWAIT",
];

/** Setups PostgreSQL refuses, with the SQLSTATE it gives and the code replay reports. */
const refusals: readonly (readonly [sql: string, state: string, code: string])[] = [
  ["ALTER MATERIALIZED VIEW v SET (security_barrier = true)", "22023", "IncompatibleChange"],
  ["ALTER MATERIALIZED VIEW v SET (check_option = local)", "22023", "IncompatibleChange"],
  ["ALTER MATERIALIZED VIEW v SET (nope = 1)", "22023", "IncompatibleChange"],
  ["ALTER MATERIALIZED VIEW v RESET (fillfactor = 70)", "42601", "IncompatibleChange"],
  [
    "CREATE MATERIALIZED VIEW m WITH (security_barrier = true) AS SELECT 1 AS a",
    "22023",
    "IncompatibleChange",
  ],
  ["ALTER MATERIALIZED VIEW v CLUSTER ON vp", "0A000", "IncompatibleChange"],
  ["ALTER MATERIALIZED VIEW v CLUSTER ON nope", "42704", "UndeclaredIndex"],
  ["ALTER MATERIALIZED VIEW v ALTER y SET STATISTICS -2", "22023", "IncompatibleChange"],
  ["ALTER MATERIALIZED VIEW v ALTER nope SET STATISTICS 5", "42703", "UndeclaredColumn"],
  ["ALTER MATERIALIZED VIEW v ALTER x SET STORAGE EXTERNAL", "0A000", "IncompatibleChange"],
  ["ALTER MATERIALIZED VIEW v ALTER y SET STORAGE NOPE", "22023", "IncompatibleChange"],
  ["ALTER MATERIALIZED VIEW v ALTER x SET COMPRESSION pglz", "0A000", "IncompatibleChange"],
  ["ALTER MATERIALIZED VIEW v ALTER y SET COMPRESSION nope", "22023", "IncompatibleChange"],
  ["ALTER MATERIALIZED VIEW v ALTER y SET (nope = 1)", "22023", "IncompatibleChange"],
  ["ALTER MATERIALIZED VIEW v RENAME COLUMN x TO y", "42701", "DuplicateColumn"],
  ["ALTER MATERIALIZED VIEW v RENAME COLUMN nope TO q", "42703", "UndeclaredColumn"],
  ["ALTER MATERIALIZED VIEW v RENAME TO t", "42P07", "RelationNameCollision"],
  ["ALTER MATERIALIZED VIEW v RENAME TO vi", "42P07", "RelationNameCollision"],
  [
    "CREATE SCHEMA s; CREATE TABLE s.vi (a integer); ALTER MATERIALIZED VIEW v SET SCHEMA s",
    "42P07",
    "RelationNameCollision",
  ],
  ["ALTER MATERIALIZED VIEW p SET (fillfactor = 70)", "42809", "WrongObjectKind"],
  ["ALTER MATERIALIZED VIEW t SET (fillfactor = 70)", "42809", "WrongObjectKind"],
  ["ALTER MATERIALIZED VIEW vi SET (fillfactor = 70)", "42809", "WrongObjectKind"],
  ["ALTER MATERIALIZED VIEW IF EXISTS p SET (fillfactor = 70)", "42809", "WrongObjectKind"],
  ["ALTER MATERIALIZED VIEW nope SET (fillfactor = 70)", "42P01", "UndeclaredView"],
  ["ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION nope", "42704", "UndeclaredExtension"],
  ["ALTER MATERIALIZED VIEW p DEPENDS ON EXTENSION pg_trgm", "42809", "WrongObjectKind"],
  ["ALTER VIEW v SET (security_barrier = true)", "42809", "WrongObjectKind"],
  [
    "ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION pg_trgm; CREATE VIEW r AS SELECT x FROM v; DROP EXTENSION pg_trgm",
    "2BP01",
    "DependentObject",
  ],
];

/** The properties of the materialized views the catalog holds, and the model holds. */
const catalogRows = (client: Client) =>
  values(
    client,
    `SELECT n.nspname, c.relname, am.amname,
       NULLIF(ARRAY(SELECT o FROM (SELECT unnest(c.reloptions) UNION ALL SELECT 'toast.' || unnest(tc.reloptions)) u(o) ORDER BY o), '{}'),
       c.reltablespace::int,
       (SELECT string_agg(i.relname, ',') FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
         WHERE x.indrelid = c.oid AND x.indisclustered),
       (SELECT string_agg(e.extname, ',' ORDER BY e.extname) FROM pg_depend d
         JOIN pg_extension e ON e.oid = d.refobjid AND d.refclassid = 'pg_extension'::regclass
         WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'x')
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_am am ON am.oid = c.relam
       LEFT JOIN pg_class tc ON tc.oid = c.reltoastrelid
     WHERE c.relkind = 'm' ORDER BY 1, 2`,
  );

/** `pg_attver` is an internal attribute option PostgreSQL 18.7 adds to the columns of a materialized view. */
const columnRows = (client: Client) =>
  values(
    client,
    `SELECT c.relname, a.attname, a.attstattarget, a.attstorage = t.typstorage, a.attstorage::text,
       a.attcompression::text,
       NULLIF(ARRAY(SELECT o FROM unnest(a.attoptions) o WHERE o NOT LIKE 'pg_attver=%'), '{}')
     FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_type t ON t.oid = a.atttypid
     WHERE c.relkind = 'm' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1, a.attnum`,
  );

const storageLetters: Readonly<Record<string, string>> = {
  EXTENDED: "x",
  EXTERNAL: "e",
  MAIN: "m",
  PLAIN: "p",
};

export const materializedViewPropertyTests = (native: Native, server: NativeServer): void => {
  for (const sql of forms) {
    native(`${sql}: the catalog is the model's, replayed and written back`, () =>
      server.withDatabase(async (client) => {
        await run(client, setup + sql);
        const model = await Effect.runPromise(replay(`${setup}${sql}`));
        const catalog = await catalogRows(client);
        const modelled = (model.views ?? [])
          .filter((view) => view.options?.["postgresql:materialized"] === true)
          .map((view) => {
            const options = view.options!;
            const parameters = options["postgresql:parameters"] as readonly string[] | undefined;
            const clustered = options["postgresql:clusterOn"] as string | undefined;
            const depends = options["postgresql:dependsOn"] as readonly string[] | undefined;
            return [
              view.identity.schema,
              view.name,
              (options["postgresql:accessMethod"] as string | undefined) ?? "heap",
              parameters === undefined ? null : [...parameters].sort(),
              0,
              clustered ?? null,
              depends?.join(",") ?? null,
            ];
          });
        assert.deepEqual(
          modelled.toSorted((left, right) =>
            `${left[0]}.${left[1]}` < `${right[0]}.${right[1]}` ? -1 : 1,
          ),
          catalog.map((row) => [
            row[0],
            row[1],
            row[2],
            row[3] === null ? null : [...(row[3] as string[])].sort(),
            row[4],
            row[5],
            row[6],
          ]),
          sql,
        );
        // The column properties: an entry is a property that differs from the type's default.
        const entries = (model.views ?? []).flatMap((view) =>
          Object.entries(
            (view.options?.["postgresql:columnProperties"] ?? {}) as unknown as Record<
              string,
              readonly Constraint[]
            >,
          ).map(([column, list]) => [view.name, column, list] as const),
        );
        const columns = await columnRows(client);
        for (const row of columns) {
          const found = entries.find(([view, column]) => view === row[0] && column === row[1]);
          const kind = (name: string) => found?.[2].find((item) => item.kind === name);
          assert.equal(
            row[2],
            kind("Statistics") === undefined ? null : kind("Statistics")!.properties["target"],
            `${sql}: statistics of ${String(row[1])}`,
          );
          const storage = kind("Storage")?.properties["storage"] as string | undefined;
          assert.equal(
            storage === undefined ? row[3] : row[4],
            storage === undefined ? true : storageLetters[storage],
            `${sql}: storage of ${String(row[1])}`,
          );
          const method = kind("Compression")?.properties["method"];
          assert.equal(row[5], method === "pglz" ? "p" : method === "lz4" ? "l" : "", sql);
          const options = kind("Options")?.properties["options"] as readonly string[] | undefined;
          assert.deepEqual(
            row[6] === null ? null : [...(row[6] as string[])].sort(),
            options === undefined ? null : [...options].sort(),
            `${sql}: options of ${String(row[1])}`,
          );
        }
        // The model written back builds the same catalog.
        const written = await throughModel(`${setup}${sql}`);
        await server.withDatabase(async (other) => {
          await run(other, written);
          assert.deepEqual(await catalogRows(other), catalog, written);
          assert.deepEqual(await columnRows(other), columns, written);
        });
      }),
    );
  }

  for (const [sql, state, code] of refusals) {
    native(`${sql}: refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        await run(client, setup);
        const refusal = await refusedBy(client, sql);
        assert.equal(refusal.code, state, sql);
        const error = (await Effect.runPromise(
          Effect.flip(replay(`${setup}${sql}`)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          [code],
          sql,
        );
        if (code === "IncompatibleChange" || code === "WrongObjectKind") {
          // The messages are PostgreSQL's, but for the `ALTER action … cannot be performed` ones.
          assert.deepEqual(messageOf(error), [refusal.message], sql);
        }
      }),
    );
  }

  /** The actions PostgreSQL's grammar takes and refuses on a materialized view, which no form reads. */
  for (const sql of [
    "ALTER MATERIALIZED VIEW v ADD COLUMN q integer",
    "ALTER MATERIALIZED VIEW v ALTER COLUMN y SET NOT NULL",
    "ALTER MATERIALIZED VIEW v SET LOGGED",
    "ALTER MATERIALIZED VIEW v ENABLE ROW LEVEL SECURITY",
  ]) {
    native(`${sql}: PostgreSQL refuses it with 42809 and the dialect does not read it`, () =>
      server.withDatabase(async (client) => {
        await run(client, setup);
        assert.equal((await rejected(client, sql)).code, "42809", sql);
        await assert.rejects(Effect.runPromise(replay(`${setup}${sql}`)), () => true, sql);
      }),
    );
  }

  /** The locks the costs report: ACCESS EXCLUSIVE or none (SHARE UPDATE EXCLUSIVE is below a cost). */
  const locks: readonly (readonly [sql: string, mode: string])[] = [
    ["ALTER MATERIALIZED VIEW v SET (fillfactor = 70)", "ShareUpdateExclusiveLock"],
    ["ALTER MATERIALIZED VIEW v SET (user_catalog_table = true)", "AccessExclusiveLock"],
    ["ALTER MATERIALIZED VIEW v CLUSTER ON vi", "ShareUpdateExclusiveLock"],
    ["ALTER MATERIALIZED VIEW v ALTER y SET STATISTICS 50", "ShareUpdateExclusiveLock"],
    ["ALTER MATERIALIZED VIEW v ALTER y SET (n_distinct = 5)", "ShareUpdateExclusiveLock"],
    ["ALTER MATERIALIZED VIEW v ALTER y SET STORAGE EXTERNAL", "AccessExclusiveLock"],
    ["ALTER MATERIALIZED VIEW v ALTER y SET COMPRESSION pglz", "AccessExclusiveLock"],
    ["ALTER MATERIALIZED VIEW v SET ACCESS METHOD heap", "AccessExclusiveLock"],
    ["ALTER MATERIALIZED VIEW v SET TABLESPACE pg_default", "AccessExclusiveLock"],
    ["ALTER MATERIALIZED VIEW v OWNER TO CURRENT_USER", "AccessExclusiveLock"],
    ["ALTER MATERIALIZED VIEW v RENAME COLUMN x TO q", "AccessExclusiveLock"],
    ["ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION pg_trgm", "AccessExclusiveLock"],
  ];
  for (const [sql, mode] of locks) {
    native(`${sql}: takes ${mode}`, () =>
      server.withDatabase(async (client) => {
        await run(client, setup);
        await client.query("BEGIN");
        await client.query(sql);
        assert.deepEqual(
          await values(
            client,
            "SELECT mode FROM pg_locks WHERE relation = 'v'::regclass AND pid = pg_backend_pid()",
          ),
          [[mode]],
          sql,
        );
        await client.query("ROLLBACK");
      }),
    );
  }

  native(
    "DROP EXTENSION drops a materialized view that depends on it, unless a view reads it",
    () =>
      server.withDatabase(async (client) => {
        await run(
          client,
          `${setup}ALTER MATERIALIZED VIEW v DEPENDS ON EXTENSION pg_trgm; DROP EXTENSION pg_trgm`,
        );
        assert.deepEqual(
          await values(client, "SELECT relname FROM pg_class WHERE relname IN ('v', 'vi', 'vp')"),
          [],
        );
      }),
  );
};
